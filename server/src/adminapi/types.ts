// TypeScript wire types for the admin API, derived directly from the shared endpoint and schema definitions with no Node
// imports so the server, dashboard, and e2e suite share one source of truth.
import type { Fields, ObjectSchema, Wire } from "../admin/schema.ts";
import * as s from "../admin/schemas.ts";
import { ErrorDetail, ErrorResponse, documentPath, endpoints, prefix, type Method } from "./spec.ts";

const named = <const T extends { [K in keyof T]: ObjectSchema<Fields, K & string> }>(schemas: T): T => schemas;

export const apiSchemas = named({
  AddChannelRequest: s.AddChannelRequest,
  AddCredentialRequest: s.AddCredentialRequest,
  AddKnownSourceRequest: s.AddKnownSourceRequest,
  AddUpstreamRequest: s.AddUpstreamRequest,
  AdminToken: s.AdminToken,
  AdminTokenList: s.AdminTokenList,
  AuditEntry: s.AuditEntry,
  AuditNames: s.AuditNames,
  AuditPage: s.AuditPage,
  Auth: s.Auth,
  Canary: s.Canary,
  CanaryList: s.CanaryList,
  CanaryOrigin: s.CanaryOrigin,
  CanaryUpdate: s.CanaryUpdate,
  CandidateRef: s.CandidateRef,
  Channel: s.Channel,
  ChannelList: s.ChannelList,
  ChannelTestResult: s.ChannelTestResult,
  CompromiseCredentialRequest: s.CompromiseCredentialRequest,
  CompromisedCredential: s.CompromisedCredential,
  ContainKeyRequest: s.ContainKeyRequest,
  CreateAdminTokenRequest: s.CreateAdminTokenRequest,
  CreateCanaryRequest: s.CreateCanaryRequest,
  CreateKeyRequest: s.CreateKeyRequest,
  CreatedAdminToken: s.CreatedAdminToken,
  CreatedCanary: s.CreatedCanary,
  CreatedChannel: s.CreatedChannel,
  CreatedKey: s.CreatedKey,
  Credential: s.Credential,
  CredentialUpdate: s.CredentialUpdate,
  Error: ErrorDetail,
  ErrorResponse,
  Event: s.Event,
  EventPage: s.EventPage,
  Exposure: s.Exposure,
  ExposureFinding: s.ExposureFinding,
  GeoIP: s.GeoIP,
  Incident: s.Incident,
  IncidentDetail: s.IncidentDetail,
  IncidentDetection: s.IncidentDetection,
  IncidentEvidence: s.IncidentEvidence,
  IncidentList: s.IncidentList,
  Key: s.Key,
  KeyCaller: s.KeyCaller,
  KeyCallers: s.KeyCallers,
  KeyClient: s.KeyClient,
  KeyClients: s.KeyClients,
  KeyLastSeen: s.KeyLastSeen,
  KeyList: s.KeyList,
  KeyPlaces: s.KeyPlaces,
  KeyRotation: s.KeyRotation,
  KeyRotations: s.KeyRotations,
  KeySpend: s.KeySpend,
  KeyUpdate: s.KeyUpdate,
  KnownSource: s.KnownSource,
  KnownSourceCandidate: s.KnownSourceCandidate,
  KnownSourceList: s.KnownSourceList,
  NewCredential: s.NewCredential,
  Place: s.Place,
  PolicyPreview: s.PolicyPreview,
  PolicyPreviewRequest: s.PolicyPreviewRequest,
  Preset: s.Preset,
  PresetList: s.PresetList,
  PriceBand: s.PriceBand,
  PriceDataStatus: s.PriceDataStatus,
  PriceList: s.PriceList,
  PriceModel: s.PriceModel,
  PriceOverride: s.PriceOverride,
  PriceOverrideImport: s.PriceOverrideImport,
  PriceOverrideImportResult: s.PriceOverrideImportResult,
  PriceOverrideSet: s.PriceOverrideSet,
  PriceToolFee: s.PriceToolFee,
  PruneRequest: s.PruneRequest,
  PruneResult: s.PruneResult,
  RefusedRequests: s.RefusedRequests,
  ResolveIncidentRequest: s.ResolveIncidentRequest,
  RotateKeyRequest: s.RotateKeyRequest,
  RotatedKey: s.RotatedKey,
  Settings: s.Settings,
  SettingsUpdate: s.SettingsUpdate,
  SourceMatch: s.SourceMatch,
  SpendPeriod: s.SpendPeriod,
  ThisWasMeRequest: s.ThisWasMeRequest,
  ThisWasMeResult: s.ThisWasMeResult,
  UpdateStatus: s.UpdateStatus,
  Upstream: s.Upstream,
  UpstreamChange: s.UpstreamChange,
  UpstreamList: s.UpstreamList,
  UpstreamSyncPlan: s.UpstreamSyncPlan,
  UpstreamSyncRequest: s.UpstreamSyncRequest,
  UpstreamUpdate: s.UpstreamUpdate,
  UsagePoint: s.UsagePoint,
  UsageSeries: s.UsageSeries,
  Whoami: s.Whoami,
});

type Flat<T> = { [K in keyof T]: T[K] };
type SchemaMap = typeof apiSchemas;

export type Schemas = { [K in keyof SchemaMap]: Wire<SchemaMap[K]> };
export type BrowserSession = Wire<typeof s.BrowserSession>;
export type BrowserSessionList = Wire<typeof s.BrowserSessionList>;

export interface components {
  schemas: Schemas;
}

type Endpoints = typeof endpoints;
type AnyEndpoint = Endpoints[keyof Endpoints];
type HttpMethod = Lowercase<Method>;

type PathParamField<E> = E extends { readonly params: ObjectSchema<infer F, string> }
  ? { path: Flat<{ [K in keyof F]: Wire<F[K]> }> }
  : { path?: never };

type QueryParamField<E> = E extends { readonly query: ObjectSchema<infer F, string> }
  ? { query?: Flat<{ [K in keyof F]?: Wire<F[K]> }> }
  : { query?: never };

type RequestBodyOf<E> = E extends { readonly body: infer B }
  ? { requestBody: { content: { "application/json": Wire<B> } } }
  : { requestBody?: never };

type ErrorResponses = {
  default: { content: { "application/json": Schemas["ErrorResponse"] } };
};

type SuccessResponses<E> = E extends { readonly kind: "download" }
  ? { 200: { content: { "application/octet-stream": string } } }
  : E extends { readonly kind: "stream" }
    ? { 200: { content: { "text/event-stream": string } } }
    : E extends { readonly kind: "json"; readonly status: 201; readonly response: infer R }
      ? { 201: { content: { "application/json": Wire<R> } } }
      : E extends { readonly kind: "json"; readonly response: infer R }
        ? { 200: { content: { "application/json": Wire<R> } } }
        : never;

type OperationOf<E> = {
  parameters: Flat<PathParamField<E> & QueryParamField<E>>;
  responses: Flat<SuccessResponses<E> & ErrorResponses>;
} & RequestBodyOf<E>;

type OpenAPIOperation = {
  parameters: { path?: never; query?: never };
  requestBody?: never;
  responses: { 200: { content: { "application/json": Record<string, never> } } };
};

export type operations = { [K in keyof Endpoints]: OperationOf<Endpoints[K]> } & { openapi: OpenAPIOperation };

type OpForPathMethod<P extends string, M extends HttpMethod> = Extract<AnyEndpoint, { readonly path: P; readonly method: Uppercase<M> }>;

type PresentMethods<P extends string> = {
  [M in HttpMethod as OpForPathMethod<P, M> extends never ? never : M]: OperationOf<OpForPathMethod<P, M>>;
};
type AbsentMethods<P extends string> = {
  [M in HttpMethod as OpForPathMethod<P, M> extends never ? M : never]?: never;
};

type RoutePath = AnyEndpoint["path"];
type RoutePaths = { [P in RoutePath as `${typeof prefix}${P}`]: Flat<PresentMethods<P> & AbsentMethods<P>> };
type DocumentPath = { [P in `${typeof prefix}${typeof documentPath}`]: { get: OpenAPIOperation; post?: never; put?: never; patch?: never; delete?: never } };

export type paths = Flat<RoutePaths & DocumentPath>;
