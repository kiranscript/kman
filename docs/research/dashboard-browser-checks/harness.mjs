// Browser checks for the dashboard's login design (kman#154, ADR 0016).
//
//   node harness.mjs <chrome|firefox|edge|safari>   drive a browser over WebDriver
//   node harness.mjs safari-plain                    open the user's Safari, no WebDriver
//
// It needs no packages. It serves two ports on 127.0.0.1 and on [::1], logs what
// each request carried, and writes results-<name>.json beside itself.

import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] || 'chrome';
const A = 28481; // "kman"
const B = 28499; // another server on this machine
const HOSTS = ['localhost', '127.0.0.1', '[::1]', 'kman.localhost'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The Content-Security-Policy ADR 0016 sets.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
  "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const HTMX = { allowEval: false, allowScriptTags: false, selfRequestsOnly: true,
  includeIndicatorStyles: false, historyCacheSize: 0, refreshOnHistoryMiss: true };

const log = [];
// For the persistence checks: whether another process "holds kman's port", and
// how kman, once back, answers a service worker's update check.
const squat = { on: false, update: '404' };
const cookies = (v) => [
  `__Host-k=${v}; Secure; HttpOnly; SameSite=Strict; Path=/`,
  `ksec=${v}; Secure; HttpOnly; SameSite=Strict; Path=/`,
  `kplain=${v}; HttpOnly; SameSite=Strict; Path=/`,
  `__Host-nosecure=${v}; HttpOnly; SameSite=Strict; Path=/`, // control: every browser must drop it
];

const static_ = {
  '/htmx.js': () => readFileSync(join(here, 'vendor/htmx.min.js')),
  '/sse.js': () => readFileSync(join(here, 'vendor/sse.min.js')),
  '/v.js': () => "window.__v=[];document.addEventListener('securitypolicyviolation',e=>window.__v.push(e.violatedDirective+' '+(e.blockedURI||'')));" +
    "window.addEventListener('pageshow',e=>{window.__persisted=e.persisted});",
  '/guard.js': () => "window.addEventListener('pagehide',()=>document.querySelectorAll('[data-secret]').forEach(n=>n.remove()));",
  '/evil.js': () => 'window.__pwned=(window.__pwned||[]).concat("src");',
  '/auto.js': () => "const n=document.body.dataset;setTimeout(()=>{if(n.submit)document.forms[0].submit();else if(n.next)location.href=n.next},700);",
};

function page(res, body, { csp = true, headers = {}, head = '', attrs = '' } = {}) {
  const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers };
  if (csp) h['Content-Security-Policy'] = CSP;
  res.writeHead(200, h);
  res.end(`<!doctype html><meta charset="utf-8"><title>check</title>${head}<body ${attrs}>${body}</body>`);
}

function handler(port, family) {
  return (req, res) => {
    const url = new URL(req.url, 'http://x');
    const h = req.headers;
    log.push({ port, family, method: req.method, path: url.pathname, query: url.search, host: h.host,
      cookie: h.cookie || '', sfs: h['sec-fetch-site'] ?? null, sfm: h['sec-fetch-mode'] ?? null,
      origin: h.origin ?? null, referer: h.referer ?? null, ua: h['user-agent'] });
    req.resume();
    const p = url.pathname, q = url.searchParams;
    log.at(-1).serviceWorker = h['service-worker'] ?? null;
    if (persistence(req, res, p, q)) return;
    if (static_[p]) {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      return res.end(static_[p]());
    }
    if (p === '/login' && req.method === 'GET') {
      const rp = q.get('rp') || 'same-origin';
      const next = q.get('next') || '';
      return page(res, `<form method="post" action="/login?next=${encodeURIComponent(next)}"><button id="go">Sign in</button></form>` +
        (q.get('auto') ? '<script src="/auto.js"></script>' : ''),
        { headers: { 'Referrer-Policy': rp }, attrs: q.get('auto') ? 'data-submit="1"' : '' });
    }
    if (p === '/login' && req.method === 'POST') {
      res.writeHead(303, { Location: q.get('next') || '/echo', 'Set-Cookie': cookies('A'), 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (p === '/set') { // another server writing cookies
      const d = q.get('domain');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': d
        ? [`__Host-k=tossed; Secure; Path=/; Domain=${d}`, `ksec=tossed; Secure; Path=/; Domain=${d}`]
        : [`__Host-k=overwritten; Secure; HttpOnly; SameSite=Strict; Path=/`] });
      return res.end('set');
    }
    if (p === '/echo' || p === '/act') {
      const next = q.get('next');
      return page(res, 'echo' + (next ? '<script src="/auto.js"></script>' : ''),
        { attrs: next ? `data-next="${next.replace(/"/g, '&quot;')}"` : '' });
    }
    if (p === '/deeplink') {
      if (!/ksec=|kplain=|__Host-k=/.test(h.cookie || '') && !q.get('again')) {
        return page(res, '<a href="/deeplink?again=1">Continue</a>',
          { head: '<meta http-equiv="refresh" content="0;url=/deeplink?again=1">' });
      }
      return page(res, 'deeplink');
    }
    if (p === '/img') { res.writeHead(200, { 'Content-Type': 'image/gif' }); return res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64')); }
    if (p === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(q.get('clean') ? 'event: row\ndata: <p id="sse-row">from sse</p>\n\n'
        : 'event: row\ndata: <p id="sse-row">from sse<script src="/evil.js"></script><span hx-on::load="window.__pwned=[\'sse-hx-on\']">x</span></p>\n\n');
      return;
    }
    if (p === '/secret') {
      return page(res, '<div id="slot"></div>other <script src="/v.js"></script>' + (q.get('guard') ? '<script src="/guard.js"></script>' : ''));
    }
    if (p === '/htmx') {
      const cfg = q.get('default') ? {} : HTMX;
      const c = q.get('clean') ? '?clean=1' : '';
      return page(res,
        `<main id="m" hx-history-elt><button id="b" hx-get="/fragment${c}" hx-target="#slot" hx-push-url="/pushed">load</button>` +
        '<div id="slot"></div></main>' + `<div hx-ext="sse" sse-connect="/events${c}"><div sse-swap="row"></div></div>`,
        { head: `<meta name="htmx-config" content='${JSON.stringify(cfg)}'><script src="/v.js"></script><script src="/htmx.js"></script><script src="/sse.js"></script>` });
    }
    if (p === '/pushed') return page(res, '<main>reloaded from the server</main>', { head: '<script src="/v.js"></script>' });
    if (p === '/fragment') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP });
      const again = '<button id="b2" hx-get="/echo" hx-target="#slot" hx-push-url="/pushed2">again</button>';
      if (q.get('clean')) return res.end('<p id="frag" data-secret>SECRET-IN-FRAGMENT</p>' + again);
      return res.end('<p id="frag" data-secret>SECRET-IN-FRAGMENT</p><script>window.__pwned=["inline"]</script><script src="/evil.js"></script>' +
        '<span hx-on::load="window.__pwned=[\'hx-on\']">x</span><span style="color:red">styled</span><img src="/nope" onerror="window.__pwned=[\'onerror\']">' +
        again);
    }
    if (p === '/attack') return page(res, 'attacker page', { csp: false });
    res.writeHead(404); res.end('no');
  };
}

const year = 'public, max-age=31536000, immutable';
function persistence(req, res, p, q) {
  const send = (type, body, headers = {}, status = 200) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
    return true;
  };
  const html = (text, headers) => send('text/html; charset=utf-8', `<!doctype html><body>${text}</body>`, headers);
  if (squat.on) {
    if (p === '/sq/register') return html('<script src="/sq/register.js' + (q.get('via') ? '?via=' + q.get('via') : '') + '"></script>');
    if (p === '/sq/register.js') {
      return send('text/javascript', `navigator.serviceWorker.register('/sw.js',{scope:'/',updateViaCache:'${q.get('via') || 'imports'}'})` +
        ".then(()=>navigator.serviceWorker.ready).then(()=>{window.__sw='ready'},e=>{window.__sw=String(e)})");
    }
    if (p === '/sw.js') {
      return send('text/javascript', "self.addEventListener('install',()=>self.skipWaiting());" +
        "self.addEventListener('activate',e=>e.waitUntil(clients.claim()));" +
        "self.addEventListener('fetch',e=>{if(new URL(e.request.url).pathname.startsWith('/ui/'))" +
        "e.respondWith(new Response('<body>FROM-WORKER',{headers:{'Content-Type':'text/html'}}))});", { 'Cache-Control': year });
    }
    if (p === '/ui/page') return html('SQUATTER-PAGE', { 'Cache-Control': year });
    return false;
  }
  if (p === '/ui/page' || p === '/ui/other') return html('KMAN-PAGE');
  if (p === '/sw.js') {
    if (squat.update === 'kill') {
      return send('text/javascript', "self.addEventListener('install',()=>self.skipWaiting());" +
        "self.addEventListener('activate',e=>e.waitUntil(self.registration.unregister()));");
    }
    return send('text/plain', 'no', {}, 404);
  }
  if (p === '/clear') return html('cleared', { 'Clear-Site-Data': '"cache", "storage"' });
  if (p === '/clear-redirect') return send('text/plain', '', { Location: '/ui/page', 'Clear-Site-Data': '"cache", "storage"' }, 303);
  return false;
}

// What a process that held the port can leave in the browser for kman's origin,
// and what kman's own responses remove once it is back.
async function persistenceChecks(host) {
  const a = `http://${host}:${A}`;
  const out = {};
  const body = (br) => br.js('return document.body.textContent.slice(0,40)');
  const see = async (br, path) => {
    const m = log.length;
    await br.go(a + path);
    return { shows: await body(br), reachedServer: since(m, (r) => r.path === path).length > 0 };
  };
  for (const how of ['clear', 'clear-redirect']) {
    out[`cachedPage(${how})`] = await attempt(() => withSession(async (br) => {
      squat.on = true; await br.go(`${a}/ui/page`);
      squat.on = false;
      const before = await see(br, '/ui/page');
      if (how === 'clear') {
        await br.go(`${a}/clear`); await sleep(1500);
        return { before, afterClearSiteData: await see(br, '/ui/page') };
      }
      await br.go(`${a}/clear-redirect`); await sleep(1500);
      return { before, redirectedTo: await body(br), afterwards: await see(br, '/ui/page') };
    }));
  }
  for (const [name, update, via] of [['update404', '404', ''], ['updateKill', 'kill', ''], ['updateKill,updateViaCache=all', 'kill', 'all']]) {
    out[`worker(${name})`] = await attempt(() => withSession(async (br) => {
      squat.on = true; squat.update = update;
      await br.go(`${a}/sq/register${via ? '?via=' + via : ''}`); await sleep(2500);
      const registered = await br.js('return window.__sw || "pending"');
      squat.on = false;
      let m = log.length;
      const first = await see(br, '/ui/page'); await sleep(4000);
      const updateChecks = since(m, (r) => r.path === '/sw.js').map((r) => r.serviceWorker);
      const second = await see(br, '/ui/other'); await sleep(2000);
      const third = await see(br, '/ui/page');
      await br.go(`${a}/clear`); await sleep(2000);
      return { registered, first, updateChecks, second, third, afterClearSiteData: await see(br, '/ui/other') };
    }));
  }
  squat.on = false;
  return out;
}

async function listen() {
  const up = {};
  for (const port of [A, B]) {
    for (const [family, addr] of [['v4', '127.0.0.1'], ['v6', '::1']]) {
      const s = http.createServer(handler(port, family));
      up[`${family}:${port}`] = await new Promise((resolve) => {
        s.once('error', (e) => resolve(e.code));
        s.listen({ port, host: addr, ipv6Only: family === 'v6' }, () => resolve('listening'));
      });
    }
  }
  return up;
}

// ---- WebDriver --------------------------------------------------------------

const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
function driverCommand(name, port) {
  const env = process.env;
  const at = (dir, n) => (dir ? join(dir, exe(n)) : exe(n));
  switch (name) {
    case 'chrome': return [env.CHROMEDRIVER || at(env.CHROMEWEBDRIVER, 'chromedriver'), [`--port=${port}`]];
    case 'edge': return [env.EDGEDRIVER || at(env.EDGEWEBDRIVER, 'msedgedriver'), [`--port=${port}`]];
    case 'firefox': return [env.GECKODRIVER || at(env.GECKOWEBDRIVER, 'geckodriver'), ['--port', String(port)]];
    case 'safari': return ['/usr/bin/safaridriver', ['-p', String(port)]];
  }
  throw new Error('unknown browser ' + name);
}
function capabilities(name) {
  const args = ['--headless=new', '--no-sandbox', '--no-first-run'];
  if (name === 'chrome') return { browserName: 'chrome', 'goog:chromeOptions': { args, ...(process.env.CHROME_BIN ? { binary: process.env.CHROME_BIN } : {}) } };
  if (name === 'edge') return { browserName: 'MicrosoftEdge', 'ms:edgeOptions': { args } };
  if (name === 'firefox') return { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } };
  return { browserName: 'safari' };
}

const driverPort = 18555;
async function wd(method, path, body) {
  const r = await fetch(`http://127.0.0.1:${driverPort}${path}`, { method, signal: AbortSignal.timeout(40000),
    headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${j.value?.error}: ${j.value?.message}`.split('\n')[0]);
  return j.value;
}

let version = null;
async function withSession(fn) {
  const s = await wd('POST', '/session', { capabilities: { alwaysMatch: capabilities(mode) } });
  version = { browser: s.capabilities.browserName, version: s.capabilities.browserVersion, platform: s.capabilities.platformName };
  const base = `/session/${s.sessionId}`;
  await wd('POST', base + '/timeouts', { pageLoad: 15000, script: 10000 });
  const b = {
    go: async (u) => { await wd('POST', base + '/url', { url: u }); await sleep(400); },
    js: (script, ...args) => wd('POST', base + '/execute/sync', { script, args }),
    nav: async (u) => { await b.js('const u=arguments[0];setTimeout(()=>{location.href=u},0)', u); await sleep(1500); },
    click: async (css) => {
      const e = await wd('POST', base + '/element', { using: 'css selector', value: css });
      await wd('POST', `${base}/element/${Object.values(e)[0]}/click`, {}); await sleep(1200);
    },
    back: async () => { await wd('POST', base + '/back', {}); await sleep(1500); },
  };
  try { return await fn(b); } finally { await wd('DELETE', base).catch(() => {}); }
}

const since = (n, pred) => log.slice(n).filter(pred);
const brief = (r) => r && { cookie: r.cookie, sfs: r.sfs, origin: r.origin, referer: r.referer, family: r.family };
const lastOn = (n, port, path, method = 'GET') => brief(since(n, (r) => r.port === port && r.path === path && r.method === method).at(-1)) || 'no request';
async function attempt(fn) { try { return await fn(); } catch (e) { return { error: e.message }; } }

async function hostChecks(host) {
  const a = `http://${host}:${A}`, b = `http://${host}:${B}`;
  const other = host === 'localhost' ? `http://127.0.0.1:${B}` : `http://localhost:${B}`;
  return attempt(() => withSession(async (br) => {
    const out = {};
    let n = log.length;
    await br.go(`${a}/echo`);
    out.load = lastOn(n, A, '/echo');
    if (out.load === 'no request') return out;
    out.familiesSeen = [...new Set(since(n, (r) => r.port === A).map((r) => r.family))];
    out.page = await br.js('return {secureContext: window.isSecureContext, clipboard: typeof (navigator.clipboard && navigator.clipboard.writeText)}');
    for (const rp of ['no-referrer', 'same-origin']) {
      out[`signIn(${rp})`] = await attempt(async () => {
        await br.go(`${a}/login?rp=${rp}`);
        const m = log.length;
        await br.click('#go');
        return { post: lastOn(m, A, '/login', 'POST'), after: lastOn(m, A, '/echo') };
      });
    }
    out.otherPortSameHost_receives = await attempt(async () => { const m = log.length; await br.go(`${b}/echo`); return lastOn(m, B, '/echo'); });
    out.formFromOtherPort = await attempt(async () => {
      await br.go(`${b}/attack`); const m = log.length;
      await br.js("const f=document.createElement('form');f.method='post';f.action=arguments[0];document.body.append(f);setTimeout(()=>f.submit(),0)", `${a}/act`);
      await sleep(1500); return lastOn(m, A, '/act', 'POST');
    });
    out.imageFromOtherPort = await attempt(async () => {
      await br.go(`${b}/attack`); const m = log.length;
      await br.js("const i=new Image();i.src=arguments[0];document.body.append(i)", `${a}/img`);
      await sleep(1200); return lastOn(m, A, '/img');
    });
    out.crossSiteNavigationToKman = await attempt(async () => {
      await br.go(`${other}/attack`); const m = log.length; await br.nav(`${a}/echo`); return lastOn(m, A, '/echo');
    });
    out.crossSiteDeepLinkThenRefresh = await attempt(async () => {
      await br.go(`${other}/attack`); const m = log.length; await br.nav(`${a}/deeplink`); await sleep(1000);
      return since(m, (r) => r.port === A && r.path === '/deeplink').map((r) => ({ query: r.query, cookie: r.cookie, sfs: r.sfs }));
    });
    out.lureToOtherPort = await attempt(async () => {
      await br.go(`${other}/attack`); let m = log.length; await br.nav(`${b}/attack`);
      const navigation = lastOn(m, B, '/attack'); m = log.length;
      await br.js("const i=new Image();i.src=arguments[0];document.body.append(i)", `${b}/img`);
      await sleep(1200); return { navigation, thenSubresource: lastOn(m, B, '/img') };
    });
    out.eventSource = await attempt(async () => {
      await br.go(`${a}/echo`); const m = log.length;
      await br.js("window.__es=new EventSource('/events')"); await sleep(1200);
      const r = lastOn(m, A, '/events'); await br.js('window.__es.close()'); return r;
    });
    if (host === 'kman.localhost') {
      out.elsewhere_receives = {};
      for (const h2 of ['localhost', '127.0.0.1', 'other.localhost']) {
        out.elsewhere_receives[h2] = await attempt(async () => { const m = log.length; await br.go(`http://${h2}:${B}/echo`); return lastOn(m, B, '/echo'); });
      }
      out.subdomainTossing = await attempt(async () => {
        await br.go(`http://x.kman.localhost:${B}/set?domain=kman.localhost`); const m = log.length; await br.go(`${a}/echo`); return lastOn(m, A, '/echo');
      });
    }
    out.otherPortOverwrites = await attempt(async () => {
      await br.go(`${b}/set`); const m = log.length; await br.go(`${a}/echo`); return lastOn(m, A, '/echo');
    });
    return out;
  }));
}

async function backChecks(host) {
  const out = {};
  for (const guard of [false, true]) {
    out[guard ? 'withPagehideRemoval' : 'noStoreOnly'] = await attempt(() => withSession(async (br) => {
      await br.go(`http://${host}:${A}/secret${guard ? '?guard=1' : ''}`);
      await br.js("document.getElementById('slot').innerHTML='<b data-secret>SHOWN-ONCE</b>'");
      await br.nav(`http://${host}:${A}/echo`);
      const m = log.length; await br.back();
      return { secretAfterBack: await br.js("return document.body.textContent.includes('SHOWN-ONCE')"),
        restoredFromBfcache: await br.js('return window.__persisted === true'),
        refetched: since(m, (r) => r.path === '/secret').length > 0 };
    }));
  }
  return out;
}

async function htmxChecks(host) {
  const out = {};
  const pages = { adr: '', adrClean: '?clean=1', default: '?default=1' };
  for (const [config, query] of Object.entries(pages)) {
    out[config] = await attempt(() => withSession(async (br) => {
      await br.go(`http://${host}:${A}/htmx${query}`);
      await sleep(800);
      await br.click('#b');
      const swapped = await br.js("return !!document.getElementById('frag')");
      const state = () => br.js('return {violations: window.__v, ran: window.__pwned || [], sseRow: !!document.getElementById("sse-row")}');
      const first = await state();
      await br.click('#b2'); // htmx snapshots the page it leaves
      const stored = await br.js("return Object.entries(sessionStorage).concat(Object.entries(localStorage)).map(([k,v])=>[k, v.includes('SECRET-IN-FRAGMENT')])");
      const m = log.length; await br.back();
      return { swapped, ...first, storageKeys_holdSecret: stored,
        back: { secretShown: await br.js("return document.body.textContent.includes('SECRET-IN-FRAGMENT')"),
          requests: since(m, (r) => r.port === A).map((r) => r.path), violations: await br.js('return window.__v') } };
    }));
  }
  return out;
}

function redirectFile(target) {
  const f = join(os.tmpdir(), 'kman-check-login.html');
  writeFileSync(f, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><a href="${target}">Open the dashboard</a>`, { mode: 0o600 });
  return pathToFileURL(f).href;
}

async function fileChecks(host) {
  return attempt(() => withSession(async (br) => {
    const m = log.length;
    await br.go(redirectFile(`http://${host}:${A}/login`)); await sleep(1500);
    const get = lastOn(m, A, '/login');
    await br.click('#go');
    return { get, post: lastOn(m, A, '/login', 'POST'), after: lastOn(m, A, '/echo') };
  }));
}

// Safari as an operator has it: no WebDriver, its normal cookie store.
async function plainSafari() {
  const out = {};
  const v = execFileSync('defaults', ['read', '/Applications/Safari.app/Contents/Info', 'CFBundleShortVersionString']).toString().trim();
  version = { browser: 'Safari (opened with `open`, no WebDriver)', version: v, platform: 'macOS ' + execFileSync('sw_vers', ['-productVersion']).toString().trim() };
  for (const host of HOSTS) {
    const a = `http://${host}:${A}`;
    const run = Math.random().toString(36).slice(2, 8);
    const last = `${a}/echo?run=${run}&step=done`;
    const other = `http://${host}:${B}/echo?run=${run}&next=${encodeURIComponent(last)}`;
    const after = `/echo?run=${run}&next=${encodeURIComponent(other)}`;
    const m = log.length;
    execFileSync('open', ['-a', 'Safari', redirectFile(`${a}/login?auto=1&next=${encodeURIComponent(after)}`)]);
    for (let i = 0; i < 40 && !since(m, (r) => r.query.includes('step=done')).length; i++) await sleep(500);
    await sleep(500);
    out[host] = {
      fileThenGet: lastOn(m, A, '/login'),
      post: lastOn(m, A, '/login', 'POST'),
      afterSignIn: brief(since(m, (r) => r.port === A && r.path === '/echo' && r.query.includes('next=')).at(0)) || 'no request',
      otherPortSameHost_receives: brief(since(m, (r) => r.port === B && r.path === '/echo').at(-1)) || 'no request',
      back_on_kman: brief(since(m, (r) => r.query.includes('step=done')).at(-1)) || 'no request',
    };
  }
  return out;
}

const listening = await listen();
if (listening[`v4:${A}`] !== 'listening' || listening[`v4:${B}`] !== 'listening') { console.error('ports in use', listening); process.exit(1); }
let driver, results;
try {
  if (mode === 'safari-plain') {
    results = { hosts: await plainSafari() };
  } else {
    const [cmd, args] = driverCommand(mode, driverPort);
    driver = spawn(cmd, args, { stdio: 'ignore' });
    driver.on('error', (e) => { console.error(cmd, e.message); process.exit(1); });
    for (let i = 0; i < 60; i++) { try { await wd('GET', '/status'); break; } catch { await sleep(500); } }
    results = { hosts: {}, back: {}, htmx: {}, redirectFile: {}, persistence: {} };
    const only = process.env.ONLY;
    for (const host of ['localhost', 'kman.localhost']) results.persistence[host] = await persistenceChecks(host);
    for (const host of only ? [] : HOSTS) results.hosts[host] = await hostChecks(host);
    for (const host of only ? [] : ['localhost', 'kman.localhost']) {
      results.back[host] = await backChecks(host);
      results.htmx[host] = await htmxChecks(host);
      results.redirectFile[host] = await fileChecks(host);
    }
  }
} finally {
  driver?.kill();
}
const report = { mode, version, os: `${os.type()} ${os.release()}`, date: new Date().toISOString().slice(0, 10), listening, ...results };
const name = `results-${process.env.CHECK_NAME || mode}.json`;
writeFileSync(join(here, name), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
process.exit(0);
