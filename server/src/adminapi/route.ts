import type { Download } from "../admin/backup.ts";
import type { EventStream, StreamOptions } from "../admin/events.ts";
import type { Infer, Mode, Schema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";
import type { AnswerEndpoint, DownloadEndpoint, Method, Shape, StreamEndpoint } from "./spec.ts";

type Given<S> = S extends Schema<infer T, Mode, unknown, boolean> ? T : Record<never, never>;
type ParamOf<E> = E extends { readonly params: infer P } ? Given<P> : Record<never, never>;
type QueryOf<E> = E extends { readonly query: infer Q } ? Given<Q> : Record<never, never>;
type BodyOf<E> = E extends { readonly body: infer B } ? Given<B> : Record<never, never>;
type ResponseOf<E> = E extends { readonly response: infer R } ? Given<R> : never;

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
  status?: 200 | 201; // of a success; 200 when not given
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
export type AnswerRoute = AnswerEndpoint & { run: (admin: Admin, caller: Caller, request: Handled) => unknown };
export type StreamRoute = StreamEndpoint & { open: (admin: Admin, caller: Caller, request: Handled, options: StreamOptions) => EventStream };
export type DownloadRoute = DownloadEndpoint & { download: (admin: Admin, caller: Caller) => Promise<Download> };
export type Route = AnswerRoute | StreamRoute | DownloadRoute;

// Binds a handler to an endpoint defined in spec.ts, checking its request and response types against the shared schemas.
export const handle = <E extends AnswerEndpoint>(
  spec: E,
  run: (admin: Admin, caller: Caller, request: { params: ParamOf<E>; query: QueryOf<E>; body: BodyOf<E> }) => ResponseOf<E> | Promise<ResponseOf<E>>,
): AnswerRoute => ({ ...spec, run: run as unknown as AnswerRoute["run"] });

export const handleStream = <E extends StreamEndpoint>(
  spec: E,
  open: (admin: Admin, caller: Caller, request: { params: ParamOf<E>; query: QueryOf<E>; body: BodyOf<E> }, options: StreamOptions) => EventStream,
): StreamRoute => ({ ...spec, open: open as unknown as StreamRoute["open"] });

export const handleDownload = <E extends DownloadEndpoint>(spec: E, download: (admin: Admin, caller: Caller) => Promise<Download>): DownloadRoute => ({ ...spec, download });

// Defines a standalone route (used by handler tests).
export const route = <R, P = undefined, Q = undefined, B = undefined>(definition: Definition<P, Q, B, R>): Route =>
  ({ kind: "json", ...definition }) as unknown as Route;

export const streamRoute = <P = undefined, Q = undefined>(definition: StreamDefinition<P, Q>): Route =>
  ({ kind: "stream", ...definition }) as unknown as Route;

export const downloadRoute = (definition: DownloadDefinition): Route => ({ kind: "download", ...definition });

export type { Shape, Infer };
