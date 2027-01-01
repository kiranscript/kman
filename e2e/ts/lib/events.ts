// Server-sent events, read as they arrive: the admin API's request events, and
// the dashboard's stream.
import type { IncomingMessage } from "node:http";
import type { Schemas } from "./admin.ts";
import { eventually } from "./wait.ts";

export interface Message {
  /** Its event: name, or "" without one. */
  event: string;
  data: string;
}

export class EventStream {
  /** All it has sent so far, as sent. */
  text = "";
  /** Settles when the stream ends, whole or cut short. */
  readonly ended: Promise<void>;
  readonly #from: IncomingMessage;
  #read = 0;

  /** from is an answer whose headers are in: kman follows its events from then on. */
  constructor(from: IncomingMessage) {
    this.#from = from;
    this.ended = new Promise((resolve) => from.on("close", resolve));
    from.setEncoding("utf8").on("data", (text: string) => (this.text += text));
    from.on("error", () => {}); // cut short: ended says so
  }

  /** The next message that has arrived whole. */
  #next(): Message | undefined {
    const end = this.text.indexOf("\n\n", this.#read);
    if (end < 0) return undefined;
    const lines = this.text.slice(this.#read, end).split("\n");
    this.#read = end + 2;
    const field = (name: string) =>
      lines
        .filter((line) => line.startsWith(`${name}:`))
        .map((line) => line.slice(name.length + 1).replace(/^ /, ""))
        .join("\n");
    return { event: field("event"), data: field("data") };
  }

  /** Waits for the comment that opens the stream. */
  async opened(): Promise<void> {
    await this.message(({ event, data }) => event === "" && data === "");
  }

  /** Waits for the next message that want accepts, passing over the others. */
  message(want: (message: Message) => boolean): Promise<Message> {
    return eventually(
      () => {
        for (let next = this.#next(); next !== undefined; next = this.#next()) if (want(next)) return next;
        return undefined;
      },
      () => `the event never showed in the stream, which sent:\n${this.text}`,
      { every: 10 },
    );
  }

  /** Waits for the next request event that want accepts. The admin API gives them no name, the dashboard's stream calls them request. */
  async next(want: (event: Schemas["Event"]) => boolean = () => true): Promise<Schemas["Event"]> {
    const parse = ({ data }: Message) => JSON.parse(data) as Schemas["Event"];
    return parse(await this.message((message) => message.data !== "" && ["", "request"].includes(message.event) && want(parse(message))));
  }

  /** Leaves the stream. */
  close(): void {
    this.#from.destroy();
  }
}
