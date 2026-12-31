import { forwardedShapes } from "../store/events.ts";
import { credentialById } from "../store/credentials.ts";
import { keyById } from "../store/keys.ts";
import { upstreamById } from "../store/upstreams.ts";
import { checked, found, stored } from "./errors.ts";
import { withoutQuery } from "./events.ts";
import type { KeyRef } from "./keys.ts";
import { callersWindowMs } from "./places.ts";
import { publishedUpstream } from "./published.ts";
import type { Infer } from "./schema.ts";
import { PolicyPreview, PolicyPreviewRequest, RefusedRequests } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { PolicyPreview, PolicyPreviewRequest, RefusedRequests };

const mostJudged = 100_000;
const atOnce = 1000; // so that a key whose every request was another doesn't hold up everything else here

// What a policy would refuse of the requests that the key was forwarded in the last 7 days and that its policy now doesn't.
// Who sent a request, how often and what a cap has left are not judged. It changes nothing.
export async function previewKeyPolicy(admin: Admin, caller: Caller, { id }: KeyRef, request: Infer<typeof PolicyPreviewRequest>): Promise<Infer<typeof PolicyPreview>> {
  const { now, normalizePolicy, tryPolicy } = admin.options;
  const since = now() - callersWindowMs;
  const next = checked(() => normalizePolicy(request.policy));
  const { key, upstream, shapes, partial } = admin.read(caller, (tx) => {
    const key = stored(`key ${id}`, () => keyById(tx, id));
    if (key.credentialId === "") return { key, upstream: undefined, shapes: [], partial: false }; // a canary forwards nothing
    const { upstreamId } = credentialById(tx, key.credentialId);
    return { key, upstream: found(() => publishedUpstream(upstreamById(tx, upstreamId))), ...forwardedShapes(tx, id, since, mostJudged) };
  });
  const refused = new Map<string, Infer<typeof RefusedRequests>>();
  if (tryPolicy && upstream && shapes.length > 0) {
    const [refusedNow, refusedNext] = [tryPolicy(upstream, key.policyVersion, key.policyJSON), tryPolicy(upstream, next.version, next.policy)];
    for (const [i, { operation, model, requests }] of shapes.entries()) {
      if (i % atOnce === atOnce - 1) await new Promise(setImmediate);
      const space = operation.indexOf(" ");
      const [method, path] = space < 0 ? [operation, ""] : [operation.slice(0, space), operation.slice(space + 1)];
      const code = refusedNext(method, path, model);
      if (code === "" || refusedNow(method, path, model) !== "") continue;
      const byModel = code === "model_not_allowed" || code === "unknown_model_price";
      if (!byModel && code !== "path_not_allowed" && code !== "unmetered_request") continue;
      const why = { code, operation: byModel ? "" : withoutQuery(operation), model: byModel ? model : "" };
      const group = JSON.stringify(why);
      refused.set(group, { ...why, requests: (refused.get(group)?.requests ?? 0) + requests });
    }
  }
  const groups = [...refused.values()].sort((a, b) => b.requests - a.requests || compare(a.code, b.code) || compare(a.operation, b.operation) || compare(a.model, b.model));
  return { key_id: id, since, requests: groups.reduce((sum, { requests }) => sum + requests, 0), refused: groups, partial };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
