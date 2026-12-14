import type { paths } from "./generated.ts";
import type { APIErrorEnvelope } from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly isSessionEnded: boolean;
  readonly isStepUpRequired: boolean;

  constructor(opts: {
    status: number;
    code: string;
    message: string;
    retryAfterSeconds?: number;
    isSessionEnded?: boolean;
    isStepUpRequired?: boolean;
  }) {
    super(opts.message);
    this.name = "ApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.isSessionEnded = Boolean(opts.isSessionEnded);
    this.isStepUpRequired = Boolean(opts.isStepUpRequired);
  }
}

export interface AuthChallengeHandler {
  requireReauth(): Promise<boolean>;
  requireStepUp(): Promise<boolean>;
}

export interface ApiClientOptions {
  fetchFn?: typeof fetch;
  challenge?: AuthChallengeHandler;
}

export interface BlobDownload {
  blob: Blob;
  filename?: string;
}

function parseContentDispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  let raw: string | undefined;
  const utf8Match = header.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      raw = decodeURIComponent(utf8Match[1].trim());
    } catch {
      raw = utf8Match[1].trim();
    }
  } else {
    const quotedMatch = header.match(/filename="([^"\r\n]+)"/i);
    if (quotedMatch?.[1]) {
      raw = quotedMatch[1];
    } else {
      const plainMatch = header.match(/filename=([^;\r\n\s]+)/i);
      raw = plainMatch?.[1];
    }
  }
  const clean = raw?.replace(/^.*[/\\]/, "").trim();
  return clean || undefined;
}

type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

type PathsWithMethod<M extends HttpMethod> = {
  [P in keyof paths]: paths[P][M] extends never | undefined ? never : P;
}[keyof paths];

type OperationOf<P extends keyof paths, M extends HttpMethod> = NonNullable<paths[P][M]>;

type PathParams<Op> = Op extends { parameters: { path?: infer P } } ? P : undefined;
type QueryParams<Op> = Op extends { parameters: { query?: infer Q } } ? Q : undefined;

type JsonRequestBody<Op> = Op extends {
  requestBody: { content: { "application/json": infer B } };
}
  ? B
  : Op extends {
        requestBody?: { content: { "application/json": infer B } };
      }
    ? B | undefined
    : undefined;

type SuccessResponse<Op> = Op extends { responses: infer R }
  ? 200 extends keyof R
    ? R[200] extends { content: { "application/json": infer B } }
      ? B
      : R[200] extends { content: { "application/octet-stream": unknown } }
        ? Blob
        : unknown
    : 201 extends keyof R
      ? R[201] extends { content: { "application/json": infer B } }
        ? B
        : unknown
      : unknown
  : unknown;

type RequestOptions<Op> = (undefined extends PathParams<Op>
  ? { path?: PathParams<Op> }
  : { path: PathParams<Op> }) &
  (undefined extends QueryParams<Op>
    ? { query?: QueryParams<Op> }
    : { query: QueryParams<Op> }) &
  (undefined extends JsonRequestBody<Op>
    ? { body?: JsonRequestBody<Op> }
    : { body: JsonRequestBody<Op> });

export function toUIAPIPath(
  adminPath: string,
  pathParams?: Record<string, string | number>,
  queryParams?: Record<string, unknown>,
): string {
  let mapped = adminPath.replace(/^\/admin\/v1/, "/ui/api/v1");
  if (pathParams) {
    for (const [k, v] of Object.entries(pathParams)) {
      mapped = mapped.replace(`{${k}}`, encodeURIComponent(String(v)));
    }
  }
  if (queryParams) {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(queryParams)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          sp.append(k, String(item));
        }
      } else {
        sp.set(k, String(v));
      }
    }
    const qs = sp.toString();
    if (qs) {
      mapped += `?${qs}`;
    }
  }
  return mapped;
}

function isPublicAuthAttempt(url: string): boolean {
  return (
    url === "/ui/api/auth/login" ||
    url === "/ui/api/auth/demo" ||
    url === "/ui/api/auth/status" ||
    url.startsWith("/ui/api/auth/setup/")
  );
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  const retryRaw = res.headers.get("Retry-After");
  const parsedRetry = retryRaw ? Number.parseInt(retryRaw, 10) : Number.NaN;
  const retryAfterSeconds = Number.isFinite(parsedRetry) && parsedRetry > 0 ? parsedRetry : undefined;
  const sessionHeaderEnded = res.headers.get("Kman-Session") === "ended";

  let code = `http_${res.status}`;
  let message = res.statusText || `Request failed with status ${res.status}`;

  const contentType = res.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const payload = (await res.json()) as Partial<APIErrorEnvelope>;
      if (payload.error?.code) code = payload.error.code;
      if (payload.error?.message) message = payload.error.message;
    } catch {
      // Keep status fallback if JSON parsing fails.
    }
  } else {
    try {
      const text = (await res.text()).trim();
      if (text) message = text;
    } catch {
      // Keep status fallback.
    }
  }

  return new ApiError({
    status: res.status,
    code,
    message,
    retryAfterSeconds,
    isSessionEnded: res.status === 401 && (sessionHeaderEnded || code === "unauthorized"),
    isStepUpRequired: res.status === 403 && code === "step_up_required",
  });
}

export function createApiClient(options: ApiClientOptions = {}) {
  const fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  const challenge = options.challenge;
  let inFlightReauth: Promise<boolean> | null = null;
  let inFlightStepUp: Promise<boolean> | null = null;

  const coalesceReauth = () => {
    if (!challenge) return Promise.resolve(false);
    if (!inFlightReauth) {
      inFlightReauth = challenge.requireReauth().finally(() => {
        inFlightReauth = null;
      });
    }
    return inFlightReauth;
  };

  const coalesceStepUp = () => {
    if (!challenge) return Promise.resolve(false);
    if (!inFlightStepUp) {
      inFlightStepUp = challenge.requireStepUp().finally(() => {
        inFlightStepUp = null;
      });
    }
    return inFlightStepUp;
  };

  async function requestInternal(
    url: string,
    init: RequestInit,
    attempt: number,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetchFn(url, {
      ...init,
      headers,
      credentials: "same-origin",
    });

    if (res.ok) {
      return res;
    }

    const sessionEndedHeader = res.headers.get("Kman-Session") === "ended";
    const err = await parseErrorResponse(res);

    if (attempt < 2 && challenge) {
      const shouldReauth =
        res.status === 401 &&
        !isPublicAuthAttempt(url) &&
        (url !== "/ui/api/auth/step-up" || sessionEndedHeader);
      if (shouldReauth) {
        const recovered = await coalesceReauth();
        if (recovered) {
          return requestInternal(url, init, attempt + 1);
        }
        throw err;
      }

      if (err.isStepUpRequired) {
        const elevated = await coalesceStepUp();
        if (elevated) {
          return requestInternal(url, init, attempt + 1);
        }
        throw err;
      }
    }

    throw err;
  }

  async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await requestInternal(url, init, 0);
    if (res.status === 204) {
      return undefined as T;
    }
    const contentType = res.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/octet-stream")) {
      return (await res.blob()) as T;
    }
    if (contentType.includes("application/json")) {
      return (await res.json()) as T;
    }
    return (await res.text()) as T;
  }

  async function fetchBlob(url: string, init: RequestInit = {}): Promise<BlobDownload> {
    const res = await requestInternal(url, init, 0);
    return {
      blob: await res.blob(),
      filename: parseContentDispositionFilename(res.headers.get("Content-Disposition")),
    };
  }

  async function callV1<P extends keyof paths, M extends HttpMethod>(
    method: M,
    adminPath: P,
    req?: RequestOptions<OperationOf<P, M>>,
  ): Promise<SuccessResponse<OperationOf<P, M>>> {
    const r = (req ?? {}) as {
      path?: Record<string, string | number>;
      query?: Record<string, unknown>;
      body?: unknown;
    };
    const url = toUIAPIPath(String(adminPath), r.path, r.query);
    return fetchJson<SuccessResponse<OperationOf<P, M>>>(url, {
      method: method.toUpperCase(),
      body: r.body !== undefined ? JSON.stringify(r.body) : undefined,
    });
  }

  const v1 = {
    get<P extends PathsWithMethod<"get">>(
      path: P,
      ...args: undefined extends PathParams<OperationOf<P, "get">>
        ? undefined extends QueryParams<OperationOf<P, "get">>
          ? [req?: RequestOptions<OperationOf<P, "get">>]
          : [req: RequestOptions<OperationOf<P, "get">>]
        : [req: RequestOptions<OperationOf<P, "get">>]
    ) {
      return callV1("get", path, args[0]);
    },
    post<P extends PathsWithMethod<"post">>(
      path: P,
      ...args: undefined extends PathParams<OperationOf<P, "post">>
        ? undefined extends JsonRequestBody<OperationOf<P, "post">>
          ? [req?: RequestOptions<OperationOf<P, "post">>]
          : [req: RequestOptions<OperationOf<P, "post">>]
        : [req: RequestOptions<OperationOf<P, "post">>]
    ) {
      return callV1("post", path, args[0]);
    },
    patch<P extends PathsWithMethod<"patch">>(
      path: P,
      req: RequestOptions<OperationOf<P, "patch">>,
    ) {
      return callV1("patch", path, req);
    },
    put<P extends PathsWithMethod<"put">>(
      path: P,
      req: RequestOptions<OperationOf<P, "put">>,
    ) {
      return callV1("put", path, req);
    },
    del<P extends PathsWithMethod<"delete">>(
      path: P,
      ...args: undefined extends PathParams<OperationOf<P, "delete">>
        ? [req?: RequestOptions<OperationOf<P, "delete">>]
        : [req: RequestOptions<OperationOf<P, "delete">>]
    ) {
      return callV1("delete", path, args[0]);
    },
  };

  return { fetchJson, fetchBlob, v1 };
}

export type ApiClient = ReturnType<typeof createApiClient>;
