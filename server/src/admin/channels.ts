// The alert channels: where alerts go. A channel's address is sealed and never shown again, for that of a Slack channel is
// itself a secret.
import crypto from "node:crypto";
import * as rows from "../store/alerts.ts";
import { newId } from "../store/ids.ts";
import { isLoopback, parseAddress } from "../token/address.ts";
import { writeJSON } from "../token/json.ts";
import { quote } from "../token/text.ts";
import { parseWebAddress } from "../token/url.ts";
import { checkName, invalid, stored } from "./errors.ts";
import { channelByRef, type Ref } from "./refs.ts";
import { encode, type Infer } from "./schema.ts";
import { AddChannelRequest, Channel, ChannelList, ChannelTestResult, CreatedChannel } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { AddChannelRequest, Channel, ChannelList, ChannelTestResult, CreatedChannel };
type Shown = Infer<typeof Channel>;

const maxURL = 2048; // bytes
const farewellMs = 5000; // for the last word to a channel, so that one which does not answer can still be removed

// Seals the address and adds the channel, with a signing secret when it is a webhook.
export async function addChannel(admin: Admin, caller: Caller, request: Infer<typeof AddChannelRequest>): Promise<Infer<typeof CreatedChannel>> {
  const { name, kind, min_severity: minSeverity, lifecycle_alerts: lifecycleAlerts = true } = request;
  checkName("channel", name);
  if (kind !== "slack" && kind !== "webhook") throw invalid(`channel kind ${quote(kind)}: use slack or webhook`);
  if (minSeverity !== "" && !(rows.severities as readonly string[]).includes(minSeverity)) throw invalid(`min_severity ${quote(minSeverity)}: use ${rows.severities.join(", ")}`);
  const url = request.url.reveal();
  const host = hostOf(url);
  const { vault, random = crypto.randomBytes } = admin.options;
  const signingSecret = kind === "webhook" ? `kmwhsec_${Buffer.from(random(32)).toString("hex")}` : "";
  const id = newId("ch_");
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const config = Buffer.from(writeJSON({ url, signing_secret: signingSecret || undefined } satisfies Record<keyof rows.ChannelConfig, unknown>));
    effects.newChannel = { id, config };
    const { ciphertext, nonce, dataKeyId } = vault.seal(id, config);
    const row = stored(`channel ${name}`, () =>
      rows.createChannel(tx, { id, name, kind, ciphertext, nonce, dataKeyId, host, minSeverity: minSeverity || "medium", lifecycleAlerts, createdAt: now }),
    );
    const channel = shown(row);
    audit({ action: "alert_channel.create", kind: "alert_channel", id, after: encode(Channel, channel) });
    return { channel, signing_secret: signingSecret };
  });
}

// Checks an address and returns its host. No message quotes the address.
function hostOf(url: string): string {
  if (url === "") throw invalid("no address given");
  if (Buffer.byteLength(url) > maxURL) throw invalid(`the address is over ${maxURL} bytes`);
  const address = parseWebAddress(url);
  if (!address) throw invalid("the address is not a URL with a scheme and a host, such as https://hooks.example.com/...");
  if (address.login) throw invalid("the address holds a login: put what authenticates in the path or a query, which Slack and most webhooks do");
  if (address.scheme === "http" && !isThisMachine(address.name)) throw invalid("plain http is allowed only to this machine: use https");
  if (address.scheme !== "http" && address.scheme !== "https") throw invalid("the address must be https");
  return address.host;
}

function isThisMachine(name: string): boolean {
  const address = name.includes("%") ? undefined : parseAddress(name);
  return address ? isLoopback(address) : name.toLowerCase() === "localhost";
}

// Every channel, by name, with what its outbox holds.
export const listChannels = (admin: Admin, caller: Caller): Infer<typeof ChannelList> =>
  admin.read(caller, (tx) => {
    const counts = rows.outboxCounts(tx);
    return { channels: rows.listChannels(tx).map((row) => shown(row, counts.get(row.id))) };
  });

// Removes a channel, wipes its address and gives up the alerts that wait for it. The channel is told first, as far as it
// answers, so that nobody can silence kman without a word of it leaving (ADR 0018).
export async function removeChannel(admin: Admin, caller: Caller, { ref }: Ref): Promise<Shown> {
  const { id } = admin.read(caller, (tx) => channelByRef(tx, ref));
  await admin.options.alerts?.removing(id, caller.actor, caller.clientIP, farewellMs);
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const row = channelByRef(tx, ref);
    stored(`channel ${ref}`, () => rows.deleteChannel(tx, row.id, now));
    effects.removedChannel = row.id;
    const channel = shown(row);
    audit({ action: "alert_channel.delete", kind: "alert_channel", id: row.id, before: encode(Channel, channel) });
    return channel;
  });
}

// Sends a channel a test alert now. It changes nothing, so it is not in the audit log.
export async function testChannel(admin: Admin, caller: Caller, { ref }: Ref): Promise<Infer<typeof ChannelTestResult>> {
  const { id, name } = admin.read(caller, (tx) => channelByRef(tx, ref));
  const { alerts } = admin.options;
  if (!alerts) throw new Error("admin: no alert service");
  const error = await alerts.test(id);
  return { channel: name, ok: error === "", error };
}

const shown = (row: rows.AlertChannel, { pending, failed, delivered, lastError }: rows.OutboxCount = { pending: 0, failed: 0, delivered: 0, lastError: "" }): Shown => ({
  id: row.id, name: row.name, kind: row.kind, host: row.host, min_severity: row.minSeverity, lifecycle_alerts: row.lifecycleAlerts, created_at: row.createdAt,
  pending, failed, delivered, last_error: lastError,
});
