// What a request asks for: the path and the query of its target, which are all that goes on to the upstream.
export type Target = {
  path: string; // as sent, escaped
  query: string; // with its question mark, or empty
};

// A target may name a host, as one sent to a proxy does. kman goes only to the key's upstream, so that is dropped. A
// target with no path, such as "*", gives one that does not start with a slash.
export function targetOf(url: string): Target {
  const local = url.startsWith("/") ? url : url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?]*/i, "");
  const query = local.indexOf("?");
  return query < 0 ? { path: local, query: "" } : { path: local.slice(0, query), query: local.slice(query) };
}

// A path in the clear, or as it is when it can't be decoded.
export function decodedPath(path: string): string {
  if (!path.includes("%")) return path;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

// A path with what may not stand in one escaped, such as a # that would end it for the upstream.
export function escapePath(path: string): string {
  return path.replace(/[^A-Za-z0-9\-._~!$&'()*+,/:;=@[\]%]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}
