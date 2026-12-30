import type { Download } from "../admin/backup.ts";
import type { EventStream, StreamOptions } from "../admin/events.ts";
import type { Fields, ObjectSchema, Schema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Shape = ObjectSchema<Fields>;
type Given<S> = S extends Schema<infer T> ? T : Record<never, never>;

// One operation of the API. The handler and the OpenAPI document are both made from it, so they can't drift apart.
type Operation<P, Q, B> = {
  method: Method;
  path: string; // under the prefix, with {name} parameters
  id: string; // the OpenAPI operationId
  summary: string;
  params?: P; // what the path holds
  query?: Q;
  body?: B; // the JSON object that the request holds
};
type Request<P, Q, B> = { params: Given<P>; query: Given<Q>; body: Given<B> };

type Definition<P, Q, B, R> = Operation<P, Q, B> & {
  status?: 201; // of a success; 200 when not given
  response: Schema<R>;
  run: (admin: Admin, caller: Caller, request: Request<P, Q, B>) => R | Promise<R>;
};

// One that answers with server-sent events until its client leaves.
type StreamDefinition<P, Q> = Operation<P, Q, undefined> & {
  message: Schema<unknown>; // of each event
  open: (admin: Admin, caller: Caller, request: Request<P, Q, undefined>, options: StreamOptions) => EventStream;
};

// One that takes no request and answers with a file download (a backup).
type DownloadDefinition = Operation<undefined, undefined, undefined> & {
  download: (admin: Admin, caller: Caller) => Promise<Download>;
};

type Handled = { params: object; query: object; body: object };
export type AnswerRoute = Operation<Shape, Shape, Shape> & Pick<Definition<Shape, Shape, Shape, unknown>, "status" | "response"> & { run: (admin: Admin, caller: Caller, request: Handled) => unknown };
export type StreamRoute = Operation<Shape, Shape, Shape> & { message: Schema<unknown>; open: (admin: Admin, caller: Caller, request: Handled, options: StreamOptions) => EventStream };
export type DownloadRoute = Operation<Shape, Shape, Shape> & { download: (admin: Admin, caller: Caller) => Promise<Download> };
export type Route = AnswerRoute | StreamRoute | DownloadRoute;

// Defines a route, with the types of what its command is given and answers taken from its schemas.
export const route = <R, P = undefined, Q = undefined, B = undefined>(definition: Definition<P, Q, B, R>): Route => definition as unknown as Route;

export const streamRoute = <P = undefined, Q = undefined>(definition: StreamDefinition<P, Q>): Route => definition as unknown as Route;

export const downloadRoute = (definition: DownloadDefinition): Route => definition;
