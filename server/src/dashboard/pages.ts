// The dashboard's pages: the files of the React build. It has one page, index.html, which shows what its address asks for.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import path from "node:path";
import { answer } from "../token/http.ts";
import { clearSite } from "./headers.ts";
import { hostOf, isHostOf, isLoopbackName, originURL, type Origin } from "./origin.ts";

// A file of the React build by its path there, or undefined.
export type File = (name: string) => Uint8Array | undefined;

const html = "text/html; charset=utf-8";
const types: Record<string, string> = {
  ".html": html,
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

// Serves a path under /ui, on a response that has the headers all of them carry.
export function servePage(req: IncomingMessage, res: ServerResponse, at: string, origin: Origin, file: File): void {
  const refuse = (status: number, message: string, more: OutgoingHttpHeaders = {}) => answer(req, res, status, `${message}\n`, { ...more, "Content-Type": "text/plain; charset=utf-8" });
  const here = isHostOf(origin, hostOf(req));
  if (!here && !isLoopbackName(hostOf(req))) return refuse(421, "Misdirected Request");
  if (req.method !== "GET" && req.method !== "HEAD") return refuse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  if (!here) return answer(req, res, 200, notice(`${originURL(origin)}/ui/`), { "Content-Type": html });
  const foreign = ["same-site", "cross-site"].includes(String(req.headers["sec-fetch-site"]));
  if (foreign && !isNavigation(req)) return refuse(403, "Cross-origin request refused");

  const more = !foreign && /^\/ui\/(login$|login\/|setup\/)/.test(at) ? clearSite : {};
  const send = (name: string, body: Uint8Array, cache: OutgoingHttpHeaders = {}) =>
    answer(req, res, 200, body, { ...more, ...cache, "Content-Type": types[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream" });
  const asked = at.slice("/ui/".length);
  const name = path.posix.normalize(asked).replace(/\/$/, "");
  const missing = () => refuse(404, "404 page not found", more);
  if (/\\|\.\./.test(asked) || path.posix.basename(name).startsWith(".") && name !== ".") return missing();
  if (name === "assets" || name.startsWith("assets/")) {
    // A build names each by what is in it, so one that is not there belongs to another build. It must not get the page.
    const body = file(name);
    return body ? send(name, body, { "Cache-Control": "public, max-age=31536000, immutable" }) : missing();
  }
  const body = name === "index.html" ? undefined : file(name);
  if (body) return send(name, body);
  const index = file("index.html");
  if (index) return send("index.html", index);
  answer(req, res, 503, notBuilt, { ...more, "Content-Type": html });
}

// Whether a browser goes to the page itself, rather than loads it into another.
const isNavigation = ({ headers }: IncomingMessage) => headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";

const page = (title: string, main: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${title} · kman</title>
</head>
<body>
<main>
${main}
</main>
</body>
</html>
`;

const notBuilt = page(
  "Dashboard assets not built",
  `<h1>Dashboard assets are not built</h1>
<p>This kman binary was compiled without built React dashboard assets. Build them with <code>npm --prefix web run build</code> and rebuild kman.</p>`,
);

// For a browser that came by another name of this machine, where it would share its cookies with other servers. The URL
// needs no escaping: a host holds letters, digits, dots, dashes, colons and brackets.
const notice = (url: string) =>
  page(
    "Open dashboard origin",
    `<h1>Open kman at its dashboard origin</h1>
<p>For cookie and origin isolation, open the dashboard at <a href="${url}">${url}</a>.</p>`,
  );
