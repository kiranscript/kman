// The requests panel in the app: the table, its keys, and how it holds its place as
// requests arrive.
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.js';
import { App } from '../src/App.js';
import { columns } from '../src/views/requests.js';
import { fakeClient, incident, key, leak, NOW, request, tick, until } from './fakes.js';
import type { Fake } from './fakes.js';
import { render } from './render.js';

const SMALL = { columns: 80, rows: 24 };
const WIDE = { columns: 200, rows: 40 };
const ENTER = '\r';
const ESC = '\u001b';
const bad = { key_id: 'k_prod', key_name: 'prod-api', country: 'NL', asn: 60729, asn_label: 'Stiftung Erneuerbare Freiheit', client: 'curl/8', kind: 'refused' as const, status: 403, refusal_code: 'address_not_allowed' };

/** prod-api leaked, a canary used, a probe and some ordinary traffic. */
function traffic(): Fake {
  const client = fakeClient();
  client.keys.push(key({ id: 'k_prod', name: 'prod-api' }));
  client.incidents = [incident({ id: 12, key_id: 'k_prod', key_name: 'prod-api', rules: ['new_country', 'new_asn', 'new_client'] }), incident({ id: 13, key_id: 'k_wiki', key_name: 'wiki-canary', rules: ['canary'], severity: 'critical' })];
  client.recorded = { 12: leak() };
  client.canaryIds = ['k_wiki'];
  client.requests = [
    request({ id: 1, key_id: 'k_wiki', key_name: 'wiki-canary', kind: 'refused', status: 401, refusal_code: 'invalid_key', client: 'python-requests/2', country: 'RO', asn: 9009 }, 50_000),
    request({ id: 2 }, 40_000),
    request({ id: 3, kind: 'refused', status: 401, refusal_code: 'invalid_key', unidentified_key: true, key_id: undefined, key_name: undefined, country: undefined, asn: undefined, asn_label: undefined, client: 'curl/8' }, 30_000),
    request({ id: 4, ...bad }, 20_000),
  ];
  return client;
}

function mount(client = traffic(), size = SMALL, intervalMs = 60_000, noticeMs?: number) {
  const app = render(<App client={client} url="http://127.0.0.1:8081" size={size} intervalMs={intervalMs} actionGuardMs={0} noticeMs={noticeMs} />, size.columns);
  const screen = () => app.lastFrame() ?? '';
  const settle = async () => {
    await tick(40);
    for (let same = 0, last = screen(); same < 2; ) {
      await tick(25);
      const now = screen();
      same = now === last ? same + 1 : 0;
      last = now;
    }
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      app.stdin.write(k);
      await settle();
    }
  };
  const lines = () => screen().split('\n');
  /** The table's rows, without the lines under the selected one. */
  const table = () => lines().filter((l) => /^│.{3}(\d\d-\d\d )?\d\d:\d\d/.test(l));
  return { ...app, press, settle, screen, lines, table, client };
}

type Mounted = ReturnType<typeof mount>;

async function onRequests(m: Mounted) {
  await until(() => m.screen().includes('live'), 'the first load');
  await m.press('5');
  await until(() => m.screen().includes('prod-api') && m.screen().includes('Requests · all keys'), 'the table');
  await until(() => !m.screen().includes('flags may be missing'), 'the incident detail');
  await m.settle();
}

/** The line under the selected row, which names its operation. */
const selectedAt = (m: Mounted) => m.lines().findIndex((l) => /^│ {4}(POST|GET|no operation)/.test(l)) - 1;
const selectedRow = (m: Mounted) => m.lines()[selectedAt(m)] ?? '';

describe('the requests table', () => {
  it('lists every key’s requests newest first, flagged, at 80x24', async () => {
    const m = mount();
    await onRequests(m);
    expect(m.lines().length).toBeLessThanOrEqual(24);
    for (const l of m.lines()) expect([...l].length).toBeLessThanOrEqual(80);
    expect(m.screen()).toMatch(/TIME +KEY +FROM +CLIENT +RESULT/);
    const rows = m.table();
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatch(/^│ ! .* prod-api +NL AS60729 curl\/8 +403 #12 address_not/);
    expect(rows[1]).toMatch(/^│ ▲ .* \(no key\) +— +curl\/8 +401 invalid_key/);
    expect(rows[2]).toMatch(/^│ {3}.* checkout +US AS16509 openai-node\/4 +200/);
    expect(rows[3]).toMatch(/^│ ! .* wiki-canary RO AS9009 +python-requests\/2 +401 #13 canary/);
    // Under the selected row: the whole operation, the model and why.
    expect(m.screen()).toContain('POST /v1/chat/completions · gpt-5.4 · Stiftung Erneuerbare Freiheit');
    expect(m.screen()).toContain('! like incident #12: new country, new ASN, new client');
    expect(m.screen()).toContain('(maybe yours)');
    expect(m.screen()).toContain('f all/flagged/refused · Enter open · g newest');
    expect(m.screen()).toContain('live ·');
    m.unmount();
  });

  it('adds the organisation, the operation and the model as the screen widens', async () => {
    const m = mount(traffic(), WIDE);
    await onRequests(m);
    expect(m.screen()).toMatch(/TIME +KEY +FROM +ORGANISATION +OPERATION +MODEL +CLIENT +RESULT/);
    expect(m.screen()).toContain('Unflagged:');
    for (const l of m.lines()) expect([...l].length).toBeLessThanOrEqual(200);
    m.unmount();
  });

  it('gives a model its whole width before a long path takes the rest', () => {
    const model = 'gpt-4o-mini-2024-07-18';
    const rows = [{ e: request({ id: 1, model, operation: `/probe/${'x'.repeat(300)}` }) }];
    const cols = columns(rows, 140, NOW, false);
    expect(cols.find((c) => c.column === 'model')!.width).toBe(model.length);
  });

  it('hangs a long note on flags in Help under its text, past its mark', async () => {
    const m = mount();
    await tick(150);
    await m.press('5', '?');
    const lines = m.screen().split('\n');
    const from = lines.findIndex((l) => l.includes('a canary key, or like'));
    const to = lines.findIndex((l) => l.includes('detections past'));
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    for (const l of lines.slice(from, to + 1)) expect(l, l).toMatch(/^ *[│┃] (?:[!▲] |  )\S/);
    m.unmount();
  });

  it('drops the model first, then the operation, then the organisation', () => {
    const rows = [{ e: request({ id: 1 }) }];
    const at = (width: number) => columns(rows, width, NOW, false).map((c) => c.column);
    const order = ['org', 'operation', 'model'];
    let kept = 3;
    for (let width = 200; width >= 60; width--) {
      const have = order.filter((c) => at(width).includes(c as never));
      // Always the first so many of the three, and never more as it narrows.
      expect(have, String(width)).toEqual(order.slice(0, have.length));
      expect(have.length).toBeLessThanOrEqual(kept);
      kept = have.length;
      expect(at(width)).toEqual(expect.arrayContaining(['time', 'key', 'from', 'client', 'result']));
      const used = columns(rows, width, NOW, false).reduce((n, c) => n + c.width + 1, 2);
      expect(used - 1, String(width)).toBeLessThanOrEqual(width);
    }
    expect(kept).toBe(0);
    expect(columns(rows, 80, NOW, true).map((c) => c.column)).not.toContain('key');
  });

  it('has an address column only while addresses are given out, and fits it at 80x24', async () => {
    for (const exposed of [true, false]) {
      const client = traffic();
      client.exposeClients = exposed;
      client.requests = client.requests.map((e) => ({ ...e, client_address: '2001:db8:1234:5678:9abc:def0:1234:5678' }));
      const m = mount(client);
      await onRequests(m);
      expect(m.screen().includes('ADDRESS'), String(exposed)).toBe(exposed);
      if (exposed) expect(m.table()[0]).toMatch(/2001:d.*…/);
      expect(m.table()[0]).toContain('403');
      for (const l of m.lines()) expect([...l].length).toBeLessThanOrEqual(80);
      m.unmount();
    }
  });

  it('keeps the selection on the same request as others arrive, and says how many are new', async () => {
    const m = mount(traffic(), SMALL, 100);
    await onRequests(m);
    await m.press('j', 'j');
    expect(selectedRow(m)).toContain('checkout');
    m.client.requests.push(request({ id: 5, ...bad }, 1000), request({ id: 6, ...bad }, 500));
    await until(() => m.screen().includes('2 new'), 'the new rows');
    await m.settle();
    expect(selectedRow(m)).toContain('checkout');
    expect(m.table()).toHaveLength(6);
    await m.press('g');
    expect(m.screen()).not.toContain('new ·');
    expect(selectedAt(m)).toBe(m.lines().findIndex((l) => l === m.table()[0]));
    // At the newest too it stays with its request: g goes to what has come since.
    m.client.requests.push(request({ id: 7 }, 100));
    await until(() => m.screen().includes('1 new'), 'one more');
    await m.settle();
    expect(selectedRow(m)).toContain('prod-api');
    m.unmount();
  });

  it('starts at the newest again on returning, unless it was left further down', async () => {
    const m = mount(traffic(), SMALL, 100);
    await onRequests(m);
    await m.press('2');
    m.client.requests.push(request({ id: 5, key_id: 'k_ci', key_name: 'ci-evals' }, 100));
    await tick(250);
    await m.press('5');
    expect(selectedRow(m)).toContain('ci-evals');
    await m.press('j', '2', '5');
    expect(selectedRow(m)).toContain('prod-api');
    m.unmount();
  });

  it('starts at the newest flagged row on returning, whatever arrived unflagged', async () => {
    const client = traffic();
    // The newest fetched, and not in the flagged table.
    client.requests.push(request({ id: 5 }, 10_000));
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await m.press('f', '2');
    client.requests.push(request({ id: 6, ...bad, operation: 'POST /v1/embeddings' }, 100));
    await tick(250);
    await m.press('5');
    expect(m.lines()[selectedAt(m) + 1]).toContain('/v1/embeddings');
    expect(m.screen()).not.toMatch(/\d new ·|· \d+ new/);
    m.unmount();
  });

  it('cycles all, flagged and refused with f, asking kman for the refused', async () => {
    const client = traffic();
    const asked = vi.spyOn(client, 'events');
    const m = mount(client);
    await onRequests(m);
    await m.press('f');
    expect(m.screen()).toContain('all keys · flagged');
    expect(m.table()).toHaveLength(3);
    await m.press('f');
    expect(m.screen()).toContain('all keys · refused');
    expect(asked.mock.calls.some(([q]) => q?.kind === 'refused')).toBe(true);
    expect(m.table()).toHaveLength(3);
    await m.press('f');
    expect(m.table()).toHaveLength(4);
    m.unmount();
  });

  it('loads older requests when moved past the end', async () => {
    const client = traffic();
    client.requests = Array.from({ length: 450 }, (_, i) => request({ id: i + 1 }, (450 - i) * 1000));
    const asked = vi.spyOn(client, 'events');
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.screen().includes('200 loaded'), 'a page');
    await m.press('G');
    expect(m.screen()).toContain('loads older');
    await m.press('j');
    await until(() => m.screen().includes('400 loaded'), 'the next page');
    expect(asked.mock.calls.some(([q]) => q?.before === 251)).toBe(true);
    await m.press('G', 'j');
    await until(() => m.screen().includes('450 loaded'), 'the last page');
    await m.settle();
    expect(m.screen()).not.toContain('loads older');
    m.unmount();
  });

  it('reads back across more than a page of new requests, leaving no gap', async () => {
    const client = traffic();
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    client.requests.push(...Array.from({ length: 500 }, (_, i) => request({ id: 5 + i }, 500 - i)));
    await until(() => m.screen().includes('504 loaded'), 'all of them', 4000);
    expect(m.screen()).toContain('500 new');
    m.unmount();
  });

  it('drops a slow answer from before the filter went away and came back', async () => {
    const client = traffic();
    const events = client.events.bind(client);
    let release = () => {};
    let held = false;
    client.events = async (query) => {
      const page = await events(query);
      // The first fetch of everything after the table is up is slow, and says what was so then.
      if (!held && !query?.kind && client.requests.length === 4 && slow) {
        held = true;
        await new Promise<void>((r) => (release = r));
      }
      return page;
    };
    let slow = false;
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    slow = true;
    await until(() => held, 'the slow poll');
    client.requests.push(request({ id: 5, ...bad }, 1000));
    await m.press('f', 'f', 'f');
    await until(() => m.table().length === 5, 'the newest');
    client.events = async () => new Promise(() => {});
    release();
    await tick(200);
    expect(m.table()).toHaveLength(5);
    m.unmount();
  });

  it('counts nothing as new for a move made before the selection settled', async () => {
    const client = traffic();
    client.incident = async () => {
      throw new ApiError('internal', 'database is locked', 500);
    };
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5', 'f');
    await until(() => m.table().length > 1, 'the flagged rows');
    await m.settle();
    await m.press('j');
    expect(m.screen()).toContain('all keys · flagged');
    expect(m.screen()).not.toMatch(/\d new/);
    m.unmount();
  });

  it('fetches an incident again when addresses are turned on, and drops them when off', async () => {
    const client = traffic();
    client.exposeClients = false;
    client.incidents = [client.incidents[0]!];
    const network = { detections: [{ id: 1, time: new Date(NOW).toISOString(), rule: 'new_network', severity: 'low' as const, evidence: { address_withheld: true } }] };
    client.recorded = { 12: network };
    client.requests = [request({ id: 1, ...bad, kind: 'forwarded', status: 200, refusal_code: undefined, client_address: '203.0.113.7' }, 1000)];
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.table().length === 1, 'the row');
    expect(m.table()[0]).toMatch(/^│ {3}/);
    client.exposeClients = true;
    Object.assign(network.detections[0]!.evidence, { network: '203.0.113.0/24', address_withheld: false });
    await until(() => /^│ ! /.test(m.table()[0] ?? ''), 'the flag');
    expect(m.screen()).toContain('203.0.113.7');
    // Off again, and no more events answer to say so: the row held loses its address.
    client.events = () => new Promise(() => {});
    client.exposeClients = false;
    await until(() => !m.screen().includes('203.0.113.7'), 'it gone');
    expect(m.table()).toHaveLength(1);
    m.unmount();
  });

  it('reads the rows again when addresses are turned on, keeping the selected one', async () => {
    const client = traffic();
    client.exposeClients = false;
    client.incidents = [];
    client.requests = Array.from({ length: 1450 }, (_, i) => request({ id: i + 1, client_address: '203.0.113.7' }, (1450 - i) * 1000));
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.screen().includes('200 loaded'), 'a page');
    for (const count of [400, 600, 800, 1000, 1200, 1400]) {
      await m.press('G', 'j');
      await until(() => m.screen().includes(`${count} loaded`), `${count}`);
    }
    await m.press('G');
    expect(m.screen()).not.toContain('ADDRESS');
    const asked = vi.spyOn(client, 'events');
    client.exposeClients = true;
    // The newest rows may show addresses a poll before the rest are read again.
    await until(() => selectedRow(m).includes('203.0.113.7'), 'the selected row’s address', 10_000);
    await m.settle();
    // The selected row, seven pages down, has its address and is still the selected one,
    // and every row held is still held.
    expect(selectedRow(m)).toContain('203.0.113.7');
    expect(m.screen()).toContain('1400 loaded');
    expect(asked.mock.calls.some(([q]) => q?.before === 251)).toBe(true);
    m.unmount();
  }, 30_000);

  it('sizes the columns of every row held in well under a poll', () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      e: request({ id: 10_000 - i, asn_label: `Société ${i % 40} — réseau`, client: i % 3 ? 'curl/8' : undefined }, i * 60_000),
    }));
    const start = performance.now();
    const cols = columns(rows, 200, NOW, false);
    expect(performance.now() - start).toBeLessThan(200);
    // The oldest are from days ago, so the time column takes a date.
    expect(cols[0]).toEqual({ column: 'time', width: 11 });
  });

  it('asks for a short page once it holds rows', async () => {
    const client = traffic();
    const asked = vi.spyOn(client, 'events');
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await tick(350);
    const polls = asked.mock.calls.map(([q]) => q!).filter((q) => !q.key);
    expect(polls[0]!.limit).toBe(200);
    expect(polls.at(-1)!.limit).toBe(25);
    m.unmount();
  });

  it('puts the table under the panels where an address column would leave no room', async () => {
    for (const exposed of [true, false]) {
      const client = traffic();
      client.exposeClients = exposed;
      client.requests = client.requests.map((e) => ({ ...e, client_address: '203.0.113.7' }));
      const m = mount(client, WIDE);
      await onRequests(m);
      expect(m.screen(), String(exposed)).toMatch(/OPERATION +MODEL/);
      // Beside the panels the table's title shares its line with Status.
      const title = m.lines().find((l) => l.includes('Requests · all keys'))!;
      expect(title.indexOf('Requests · all keys') > 20, String(exposed)).toBe(!exposed);
      m.unmount();
    }
  });

  it('keeps its columns where they are while scrolling', async () => {
    const client = traffic();
    client.requests = Array.from({ length: 60 }, (_, i) => request({ id: i + 1, key_name: i < 5 ? 'a-much-longer-name' : 'ci' }, (60 - i) * 1000));
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.screen().includes('RESULT'), 'the table');
    await m.settle();
    const head = () => m.lines().find((l) => l.includes('RESULT'));
    const before = head();
    await m.press('G');
    expect(head()).toBe(before);
    m.unmount();
  });

  it('keeps the selected request across a burst of more than a thousand', async () => {
    const client = traffic();
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await m.press('j', 'j');
    expect(selectedRow(m)).toContain('checkout');
    client.requests.push(...Array.from({ length: 1500 }, (_, i) => request({ id: 5 + i, ...bad }, 1500 - i)));
    await until(() => m.screen().includes('1500 new'), 'all of them', 6000);
    await m.settle();
    expect(selectedRow(m)).toContain('checkout');
    m.unmount();
  }, 30_000);

  it('stays on its request in the flagged table while an incident cannot be read', async () => {
    const client = traffic();
    client.incident = async () => {
      throw new ApiError('internal', 'database is locked', 500);
    };
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5', 'f');
    await until(() => m.table().length > 0, 'the flagged rows');
    await m.settle();
    expect(m.screen()).toContain('all keys · flagged');
    const was = selectedRow(m);
    client.requests.push(request({ id: 5, ...bad, operation: 'POST /v1/embeddings' }, 100));
    await until(() => m.screen().includes('1 new'), 'the arrival counted');
    await m.settle();
    expect(selectedRow(m)).toBe(was);
    m.unmount();
  });

  it('counts a row flagged only once the incident is read as already there', async () => {
    const client = traffic();
    // Forwarded, so only the incident's detail can flag it.
    client.requests.push(request({ id: 5, ...bad, kind: 'forwarded', status: 200, refusal_code: undefined, operation: 'POST /v1/embeddings' }, 10_000));
    const incident = client.incident.bind(client);
    let readable = false;
    client.incident = async (id) => {
      if (!readable) throw new ApiError('internal', 'database is locked', 500);
      return incident(id);
    };
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5', 'f');
    await until(() => m.table().length > 0, 'the flagged rows');
    await m.settle();
    const before = m.table().length;
    // The line under the selected row names its operation.
    const operation = () => m.lines()[selectedAt(m) + 1];
    const was = operation();
    expect(was).toContain('/v1/chat/completions');
    readable = true;
    await until(() => m.table().length > before, 'the late flags', 4000);
    await m.settle();
    expect(m.screen()).not.toMatch(/\d new ·|· \d+ new/);
    expect(operation()).toBe(was);
    m.unmount();
  });

  it('counts all that was fetched as seen after g, shown or not', async () => {
    const client = traffic();
    const incident = client.incident.bind(client);
    let readable = false;
    client.incident = async (id) => {
      if (!readable) throw new ApiError('internal', 'database is locked', 500);
      return incident(id);
    };
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5', 'f');
    await until(() => m.table().length > 0, 'the flagged rows');
    await m.settle();
    const before = m.table().length;
    // Forwarded, so not in the flagged table until the incident's detail flags it.
    client.requests.push(request({ id: 5, ...bad, kind: 'forwarded', status: 200, refusal_code: undefined }, 100));
    const asked = vi.spyOn(client, 'events');
    // The poll that brings it, and one after.
    await until(() => asked.mock.calls.filter(([q]) => !q?.key && !q?.before).length >= 2, 'the polls', 4000);
    await m.settle();
    await m.press('g');
    readable = true;
    await until(() => m.table().length > before, 'the late flag', 4000);
    await m.settle();
    expect(m.screen()).not.toMatch(/\d new ·|· \d+ new/);
    m.unmount();
  });

  it('takes the lost place notice away with the table it was about', async () => {
    for (const leave of ['f', '2']) {
      const client = traffic();
      const m = mount(client, SMALL, 100, 60_000);
      await onRequests(m);
      await m.press('j', 'j');
      client.requests.push(...Array.from({ length: 11_500 }, (_, i) => request({ id: 5 + i, ...bad }, 11_500 - i)));
      await until(() => m.screen().includes('Too many new requests'), 'the notice', 15_000);
      await m.press(leave);
      expect(m.screen()).not.toContain('Too many new requests');
      m.unmount();
    }
  }, 60_000);

  it('goes to the newest and says so when too many arrive to keep the place', async () => {
    const client = traffic();
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await m.press('j', 'j');
    client.requests.push(...Array.from({ length: 11_500 }, (_, i) => request({ id: 5 + i, ...bad }, 11_500 - i)));
    await until(() => m.screen().includes('Too many new requests to keep your place'), 'the notice', 15_000);
    await m.settle();
    expect(m.screen()).not.toMatch(/\d new ·/);
    expect(selectedAt(m)).toBe(m.lines().findIndex((l) => l === m.table()[0]));
    m.unmount();
  }, 30_000);

  it('says the place was lost only once a failure has been read and the table is back', async () => {
    const client = traffic();
    client.acknowledgeIncident = async () => {
      throw new ApiError('internal', 'disk full', 500);
    };
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await m.press(ENTER);
    await until(() => m.screen().includes('Incident #12'), 'the incident');
    await m.press('a');
    await until(() => m.screen().includes('disk full'), 'the failure');
    const asked = vi.spyOn(client, 'events');
    client.requests.push(...Array.from({ length: 11_500 }, (_, i) => request({ id: 5 + i, ...bad }, 11_500 - i)));
    // The poll that reads back across them, and one after it.
    await until(() => asked.mock.calls.filter(([q]) => !q?.key && !q?.before).length >= 2, 'the polls', 15_000);
    await m.settle();
    expect(m.screen()).toContain('disk full');
    expect(m.screen()).not.toContain('Too many new requests');
    await m.press(ESC);
    await until(() => m.screen().includes('Too many new requests to keep your place'), 'the notice');
    m.unmount();
  }, 30_000);

  it('says nothing of a lost place over a table started since', async () => {
    const client = traffic();
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    await m.press('j', 'j', '2');
    const asked = vi.spyOn(client, 'events');
    client.requests.push(...Array.from({ length: 11_500 }, (_, i) => request({ id: 5 + i, ...bad }, 11_500 - i)));
    await until(() => asked.mock.calls.filter(([q]) => !q?.key && !q?.before).length >= 2, 'the polls', 15_000);
    await m.settle();
    await m.press('v');
    await until(() => m.screen().includes('Requests · ') && m.table().length > 0, 'another table');
    await m.settle();
    await tick(300);
    expect(m.screen()).not.toContain('Too many new requests');
    m.unmount();
  }, 30_000);

  it('does not say a loss again on going back before another table has answered', async () => {
    const client = traffic();
    const events = client.events.bind(client);
    // Long enough to still be showing when looked for, short enough to wait out.
    const m = mount(client, SMALL, 100, 1500);
    await onRequests(m);
    await m.press('j', 'j');
    client.requests.push(...Array.from({ length: 11_500 }, (_, i) => request({ id: 5 + i, ...bad }, 11_500 - i)));
    await until(() => m.screen().includes('Too many new requests'), 'the notice', 15_000);
    await until(() => !m.screen().includes('Too many new requests'), 'it gone');
    // The key's table never answers; Esc goes back before it could.
    client.events = async (query) => (query?.key ? new Promise(() => {}) : events(query));
    await m.press('2', 'v', ESC);
    expect(m.screen()).toContain('Requests · all keys');
    expect(m.screen()).not.toContain('Too many new requests');
    m.unmount();
  }, 30_000);

  it.each(['界', '⌚', '✅', '⭐'])('wraps an operation of wide characters (%s) by the cells it takes', async (wide) => {
    const client = traffic();
    client.requests = [request({ id: 1, operation: `GET /v1/${wide.repeat(60)}tail`, model: 'gpt-5.4' })];
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.table().length === 1, 'the row');
    await m.settle();
    const joined = m.screen().replace(/[│┃]/g, '').replace(/\s+/g, '');
    expect(joined).toContain(`${wide.repeat(60)}tail·gpt-5.4`);
    m.unmount();
  });

  it('shows no country or AS for a request with no key kman knows, though kman sends them', async () => {
    const client = traffic();
    client.requests = [request({ id: 1, kind: 'refused', status: 401, refusal_code: 'invalid_key', unidentified_key: true, key_id: undefined, key_name: undefined, country: 'RU', asn: 12389, asn_label: 'Rostelecom', client: 'curl/8' })];
    const m = mount(client, WIDE);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.screen().includes('(no key)'), 'the row');
    await m.settle();
    expect(m.screen()).toMatch(/\(no key\) +— /);
    for (const hidden of ['RU', 'AS12389', 'Rostelecom']) expect(m.screen()).not.toContain(hidden);
    m.unmount();
  });

  it('leaves the panel out of an older kman whose first answer comes after another table was asked for', async () => {
    const client = traffic();
    let answer = () => {};
    const slow = new Promise<void>((r) => (answer = r));
    client.events = async (query) => {
      if (!query?.key) await slow;
      throw new ApiError('not_found', 'no such route', 404);
    };
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('2', 'v');
    expect(m.screen()).toContain('Requests · checkout');
    answer();
    await until(() => !m.screen().includes('Requests'), 'the panel gone');
    await m.press('v');
    expect(m.screen()).not.toContain('Requests');
    m.unmount();
  });

  it('opens a key’s requests with v while its detail has the keyboard', async () => {
    const m = mount();
    await until(() => m.screen().includes('live'), 'the first load');
    // checkout is first by name, and its detail is longer than the screen.
    await m.press('2', ENTER);
    expect(m.screen()).toContain('Esc back');
    await m.press('v');
    await until(() => m.screen().includes('Requests · checkout'), 'its requests');
    m.unmount();
  });

  it('shows the model after a path too long for a few lines', async () => {
    const client = traffic();
    client.requests = [request({ id: 1, operation: `POST /v1/${'segment/'.repeat(30)}end`, model: 'ft:gpt-5.4:org:custom-deployment' })];
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.table().length === 1, 'the row');
    await m.settle();
    const joined = m.screen().replace(/[│┃]/g, '').replace(/\s+/g, '');
    expect(joined).toContain('segment/end');
    expect(joined).toContain('custom-deployment');
    expect(joined).toContain('notflagged');
    expect(m.lines().length).toBeLessThanOrEqual(24);
    m.unmount();
  });

  it('takes a key’s last requests from an answer slower than a poll', async () => {
    const client = traffic();
    const events = client.events.bind(client);
    let reads = 0;
    client.events = async (query) => {
      if (query?.key) {
        reads++;
        await tick(350);
      }
      return events(query);
    };
    const m = mount(client, { columns: 140, rows: 40 }, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('2');
    await until(() => m.screen().includes('openai-node/4'), 'them', 3000);
    // One read at a time.
    expect(reads).toBeLessThan(8);
    m.unmount();
  });

  it('shows the whole of a long model under the selected row', async () => {
    const client = traffic();
    client.requests = [request({ id: 1, model: `ft:gpt-5.4-2026-01-01:an-organisation-with-a-long-name:${'x'.repeat(30)}:custom-deployment` })];
    const m = mount(client);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.table().length === 1, 'the row');
    await m.settle();
    expect(m.screen().replace(/[│┃]\s*\n[│┃]\s*/g, '').replace(/\s+/g, '')).toContain('custom-deployment');
    expect(m.screen()).toContain('Amazon.com');
    expect(m.lines().length).toBeLessThanOrEqual(24);
    m.unmount();
  });

  it('says how many are loaded without an "of" when none is flagged', async () => {
    const client = traffic();
    client.incidents = [];
    client.canaryIds = [];
    client.requests = [request({ id: 1 })];
    for (const size of [SMALL, { columns: 140, rows: 40 }]) {
      const m = mount(client, size);
      await until(() => m.screen().includes('1 loaded'), 'it');
      expect(m.screen()).not.toContain('of 1 loaded');
      m.unmount();
    }
  });

  it('keeps a space after a column that is cut in a key’s last requests', async () => {
    const client = traffic();
    client.requests = [request({ id: 1, client: 'anthropic-typescript/123456', kind: 'refused', status: 403, refusal_code: 'address_not_allowed' })];
    for (const size of [{ columns: 100, rows: 40 }, { columns: 80, rows: 40 }]) {
      const m = mount(client, size);
      await until(() => m.screen().includes('live'), 'the first load');
      await m.press('2');
      await until(() => m.screen().includes('LAST REQUESTS'), 'them');
      await m.settle();
      expect(m.screen()).toMatch(/… 403|123456 403/);
      m.unmount();
    }
  });

  it('asks for no events until a poll has succeeded', async () => {
    for (const fail of [undefined, new ApiError('unreachable', 'connection refused')]) {
      const client = traffic();
      if (fail) client.fail = fail;
      else client.listKeys = () => new Promise(() => {});
      const asked = vi.spyOn(client, 'events');
      const m = mount(client, SMALL, 100);
      await tick(300);
      expect(asked, String(fail?.message)).not.toHaveBeenCalled();
      m.unmount();
    }
  });

  it('offers v on a canary’s row in Status, and names it while its requests load', async () => {
    const client = traffic();
    client.incidents = [client.incidents[1]!];
    const events = client.events.bind(client);
    client.events = async (query) => (query?.key ? new Promise(() => {}) : events(query));
    const m = mount(client, { columns: 140, rows: 40 });
    await until(() => m.screen().includes('live'), 'the first load');
    await m.settle();
    expect(m.screen()).toContain('v requests');
    await m.press('v');
    expect(m.screen()).toContain('Requests · wiki-canary');
    m.unmount();
  });

  it('opens the incident from a flagged row, and the key from another', async () => {
    const m = mount();
    await onRequests(m);
    await m.press(ENTER);
    expect(m.screen()).toContain('Incident #12 · prod-api');
    await m.press(ESC);
    expect(m.screen()).toContain('Requests · all keys');
    await m.press('j', ENTER);
    expect(m.screen()).toContain('It presented no key kman knows');
    await m.press('j', ENTER);
    expect(m.screen()).toContain('Key: checkout');
    await m.press('5', 'G', ENTER);
    expect(m.screen()).toContain('Incident #13 · wiki-canary');
    m.unmount();
  });

  it('opens filtered to a key with v, without the key column, and Esc shows all again', async () => {
    const m = mount();
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('2', 'j', 'j', 'v');
    await until(() => m.screen().includes('Requests · prod-api') && m.screen().includes('403'), 'the table');
    await m.settle();
    expect(m.screen()).not.toMatch(/TIME +KEY/);
    expect(m.table()).toHaveLength(1);
    expect(m.screen()).toContain('Esc all keys');
    await m.press(ESC);
    await until(() => m.screen().includes('Requests · all keys') && m.table().length === 4, 'all of them');
    m.unmount();
  });

  it('shows a key’s last five requests in its detail', async () => {
    const client = traffic();
    client.requests = Array.from({ length: 8 }, (_, i) => request({ id: i + 1, status: 200 + i }, (8 - i) * 1000));
    const m = mount(client, { columns: 140, rows: 40 });
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('2');
    await until(() => m.screen().includes('LAST REQUESTS'), 'them');
    await m.settle();
    for (const status of [203, 204, 205, 206, 207]) expect(m.screen()).toMatch(new RegExp(`openai-node/4 +${status}`));
    expect(m.screen()).not.toMatch(/openai-node\/4 +202/);
    m.unmount();
  });

  it('leaves the panel out on a kman without events', async () => {
    const client = traffic();
    client.events = async () => {
      throw new ApiError('internal', 'the admin API answered 404', 404);
    };
    const m = mount(client, { columns: 140, rows: 40 });
    await until(() => m.screen().includes('live') && !m.screen().includes('[5] Requests'), 'no panel');
    await m.settle();
    expect(m.screen()).toContain('1-4 panels');
    await m.press('5');
    expect(m.screen()).not.toContain('Requests ·');
    await m.press('2', 'v');
    expect(m.screen()).not.toContain('Requests');
    expect(m.screen()).not.toContain('LAST REQUESTS');
    await m.press('?');
    expect(m.screen()).toContain('1-4  h l');
    expect(m.screen()).not.toContain('requests');
    m.unmount();
  });

  it('keeps the last rows, marked old, when they stop loading', async () => {
    const client = traffic();
    const m = mount(client, SMALL, 100);
    await onRequests(m);
    const events = client.events.bind(client);
    client.events = async () => {
      throw new ApiError('internal', 'database is locked', 500);
    };
    await until(() => m.screen().includes('Not updated: database is locked'), 'the failure');
    await m.settle();
    expect(m.table()).toHaveLength(4);
    expect(m.screen()).toContain('old ·');
    client.events = events;
    await until(() => m.screen().includes('live ·'), 'it again');
    client.fail = new ApiError('unreachable', 'cannot reach it: connection refused');
    await until(() => m.screen().includes('old ·'), 'offline');
    expect(m.table()).toHaveLength(4);
    m.unmount();
  });

  it('says flags may be missing while an incident’s detail does not load, and asks again only when it changes', async () => {
    const client = traffic();
    const detail = client.incident.bind(client);
    client.incident = async () => {
      throw new ApiError('internal', 'database is locked', 500);
    };
    const m = mount(client, SMALL, 100);
    await until(() => m.screen().includes('live'), 'the first load');
    await m.press('5');
    await until(() => m.screen().includes('flags may be missing'), 'the warning');
    const asked: number[] = [];
    client.incident = async (id) => (asked.push(id), detail(id));
    await until(() => !m.screen().includes('flags may be missing'), 'the detail');
    await tick(350);
    // A canary needs none, and an unchanged incident is not fetched again.
    expect(asked).toEqual([12]);
    client.incidents[0]!.detection_count = 9;
    await until(() => asked.length === 2, 'it again');
    m.unmount();
  });

  it('lists the keys and what the flags cannot tell in the help, within 80x24', async () => {
    const m = mount();
    await onRequests(m);
    await m.press('?');
    expect(m.lines().length).toBeLessThanOrEqual(24);
    expect(m.screen()).toContain('╭─ Keybindings');
    expect(m.screen()).toContain('all, flagged, refused');
    expect(m.screen()).toContain('past the 100 listed');
    expect(m.screen()).toContain('MARKS');
    m.unmount();
  });

  it('keeps the marks without colour', async () => {
    vi.stubEnv('NO_COLOR', '1');
    vi.resetModules();
    try {
      const { App: Plain } = await import('../src/App.js');
      const client = traffic();
      const app = render(<Plain client={client} url="http://127.0.0.1:8081" size={SMALL} intervalMs={60_000} />, 80);
      await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
      app.stdin.write('5');
      await until(() => (app.lastFrame() ?? '').includes('#12'), 'the table');
      expect(app.lastFrame()).toMatch(/! .*prod-api/);
      expect(app.lastFrame()).toMatch(/▲ .*\(no key\)/);
      app.unmount();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
