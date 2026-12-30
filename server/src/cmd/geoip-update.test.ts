import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import zlib from "node:zlib";
import { tempDir } from "../../testing/files.ts";
import { databaseOf } from "../../testing/golden.ts";
import { GeoIP, readDatabases } from "../policy/geoip.ts";
import { defaultGeoIPSource, downloadGeoIP } from "./geoip-update.ts";

async function fakeMirror(t: TestContext, files: Map<string, Buffer>, extra?: http.RequestListener) {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "";
    asked.push(reqPath);
    if (extra && reqPath.startsWith("/redir")) return extra(req, res);
    const body = files.get(reqPath);
    if (!body) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200).end(body);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/free`, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

function serveBoth(files: Map<string, Buffer>, month: string): { country: Buffer; asn: Buffer } {
  const country = Buffer.from(databaseOf("a country"));
  const asn = Buffer.from(databaseOf("an ASN and its organisation"));
  files.set(`/free/dbip-country-lite-${month}.mmdb.gz`, zlib.gzipSync(country));
  files.set(`/free/dbip-asn-lite-${month}.mmdb.gz`, zlib.gzipSync(asn));
  return { country, asn };
}

const nov2026 = Date.UTC(2026, 10, 4, 12);

test("defaultGeoIPSource points to DB-IP HTTPS", () => {
  assert.ok(defaultGeoIPSource.startsWith("https://download.db-ip.com/"));
});

test("downloadGeoIP unpacks gzip, handles raw files, falls back to previous month on 404, and sets POSIX mode", async (t) => {
  const files = new Map<string, Buffer>();
  const { country, asn } = serveBoth(files, "2026-11");
  const mirror = await fakeMirror(t, files);
  const dir = tempDir(t);
  const [cpath, apath] = [path.join(dir, "geo", "c.mmdb"), path.join(dir, "geo", "a.mmdb")];

  await downloadGeoIP({ source: `${mirror.url}/`, countryDest: cpath, asnDest: apath, now: nov2026 });
  assert.deepEqual(fs.readFileSync(cpath), country);
  assert.deepEqual(fs.readFileSync(apath), asn);
  new GeoIP(readDatabases(cpath, apath));
  if (process.platform !== "win32") assert.equal(fs.statSync(cpath).mode & 0o022, 0);

  // Uncompressed mirror response.
  files.set("/free/dbip-country-lite-2026-11.mmdb.gz", country);
  await downloadGeoIP({ source: mirror.url, countryDest: cpath, asnDest: apath, now: nov2026 });
  assert.deepEqual(fs.readFileSync(cpath), country);

  // Previous-month fallback on 404 (also across year boundary: Jan -> Dec).
  const prevFiles = new Map<string, Buffer>();
  const prev = serveBoth(prevFiles, "2026-12");
  const prevMirror = await fakeMirror(t, prevFiles);
  await downloadGeoIP({ source: prevMirror.url, countryDest: cpath, asnDest: apath, now: Date.UTC(2027, 0, 2, 1) });
  assert.deepEqual(fs.readFileSync(cpath), prev.country);
  assert.deepEqual(prevMirror.asked, [
    "/free/dbip-country-lite-2027-01.mmdb.gz",
    "/free/dbip-country-lite-2026-12.mmdb.gz",
    "/free/dbip-asn-lite-2027-01.mmdb.gz",
    "/free/dbip-asn-lite-2026-12.mmdb.gz",
  ]);
});

test("downloadGeoIP keeps old files and removes temps on failures, oversized payloads, and aborts", async (t) => {
  const cases: [name: string, tamper: (files: Map<string, Buffer>) => void][] = [
    ["missing ASN", (f) => f.delete("/free/dbip-asn-lite-2026-11.mmdb.gz")],
    ["gzipped HTML", (f) => f.set("/free/dbip-asn-lite-2026-11.mmdb.gz", zlib.gzipSync(Buffer.from("<html>rate limited</html>")))],
    ["plain HTML", (f) => f.set("/free/dbip-asn-lite-2026-11.mmdb.gz", Buffer.from("<html>rate limited</html>"))],
    ["truncated gzip", (f) => {
      const gz = f.get("/free/dbip-asn-lite-2026-11.mmdb.gz")!;
      f.set("/free/dbip-asn-lite-2026-11.mmdb.gz", gz.subarray(0, Math.floor(gz.length / 2)));
    }],
  ];
  for (const [name, tamper] of cases) {
    const files = new Map<string, Buffer>();
    serveBoth(files, "2026-11");
    tamper(files);
    const mirror = await fakeMirror(t, files);
    const dir = tempDir(t);
    const [cpath, apath] = [path.join(dir, "c.mmdb"), path.join(dir, "a.mmdb")];
    fs.writeFileSync(cpath, "old country", { mode: 0o600 });
    fs.writeFileSync(apath, "old asn", { mode: 0o600 });
    await assert.rejects(downloadGeoIP({ source: mirror.url, countryDest: cpath, asnDest: apath, now: nov2026 }), name);
    assert.equal(fs.readFileSync(cpath, "utf8"), "old country", name);
    assert.equal(fs.readFileSync(apath, "utf8"), "old asn", name);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), [], name);
  }

  // Size cap on unpacked bytes.
  const files = new Map<string, Buffer>();
  serveBoth(files, "2026-11");
  const mirror = await fakeMirror(t, files);
  const dir = tempDir(t);
  await assert.rejects(
    downloadGeoIP({ source: mirror.url, countryDest: path.join(dir, "c.mmdb"), asnDest: path.join(dir, "a.mmdb"), now: nov2026, maxSize: 16 }),
    /MiB/,
  );
  assert.deepEqual(fs.readdirSync(dir), []);

  // Pre-aborted signal makes zero requests.
  const ac = new AbortController();
  ac.abort(new Error("cancelled"));
  await assert.rejects(
    downloadGeoIP({ source: mirror.url, countryDest: path.join(dir, "c.mmdb"), asnDest: path.join(dir, "a.mmdb"), now: nov2026, signal: ac.signal }),
    /cancelled/,
  );
  assert.equal(mirror.asked.length, 1); // only the country download ran before hitting the size cap

  // Follows redirects.
  const redirMirror = await fakeMirror(t, files, (_req, res) => {
    const dest = _req.url!.replace("/redir", "/free");
    res.writeHead(302, { Location: dest }).end();
  });
  await downloadGeoIP({
    source: `${redirMirror.base}/redir`,
    countryDest: path.join(dir, "rc.mmdb"),
    asnDest: path.join(dir, "ra.mmdb"),
    now: nov2026,
  });
  assert.ok(fs.existsSync(path.join(dir, "rc.mmdb")));
});

test("downloadGeoIP times out mid-body stalls, cleans temp files, and keeps existing databases", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.write(Buffer.from([0x1f, 0x8b, 0x08]));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const source = `http://127.0.0.1:${(server.address() as AddressInfo).port}/free`;
  const dir = tempDir(t);
  const [cpath, apath] = [path.join(dir, "c.mmdb"), path.join(dir, "a.mmdb")];
  fs.writeFileSync(cpath, "old country", { mode: 0o600 });
  fs.writeFileSync(apath, "old asn", { mode: 0o600 });
  await assert.rejects(
    downloadGeoIP({ source, countryDest: cpath, asnDest: apath, now: nov2026, timeoutMs: 150 }),
    /no answer within/,
  );
  assert.equal(fs.readFileSync(cpath, "utf8"), "old country");
  assert.equal(fs.readFileSync(apath, "utf8"), "old asn");
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
});
