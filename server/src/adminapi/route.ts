import type { Fields, ObjectSchema, Schema } from "../admin/schema.ts";
import type { Admin, Caller } from "../admin/service.ts";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Shape = ObjectSchema<Fields>;
type Given<S> = S extends Schema<infer T> ? T : Record<never, never>;

// One operation of the API. The handler and the OpenAPI document are both made from it, so they can't drift apart.
type Definition<P, Q, B, R> = {
  method: Method;
  path: string; // under the prefix, with {name} parameters
  id: string; // the OpenAPI operationId
  summary: string;
  status?: 201; // of a success; 200 when not given
  params?: P; // what the path holds
  query?: Q;
  body?: B; // the JSON object that the request holds
  response: Schema<R>;
  run: (admin: Admin, caller: Caller, request: { params: Given<P>; query: Given<Q>; body: Given<B> }) => R | Promise<R>;
};

export type Route = Omit<Definition<Shape, Shape, Shape, unknown>, "run"> & {
  run: (admin: Admin, caller: Caller, request: { params: object; query: object; body: object }) => unknown;
};

// Defines a route, with the types of what its command is given and answers taken from its schemas.
export const route = <R, P = undefined, Q = undefined, B = undefined>(definition: Definition<P, Q, B, R>): Route => definition as unknown as Route;
