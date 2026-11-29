// The main screen's details: what leads a key, what is dim, what is never cut, and the
// words used.
import { describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { requestsText } from '../src/format.js';
import { fakeClient, incident, key, place, tick, until } from './fakes.js';
import type { Fake } from './fakes.js';
import { render } from './render.js';

const SMALL = { columns: 80, rows: 24 };
const WIDE = { columns: 140, rows: 40 };
const ORG = 'Stiftung Erneuerbare Freiheit und Digitale Rechte';

function leaked(): Fake {
  const client = fakeClient();
  client.incidents = [incident({ id: 12, key_id: 'k_checkout', key_name: 'checkout' }), incident({ id: 14, key_id: 'k_ci', key_name: 'ci-evals', state: 'acknowledged' })];
  return client;
}

async function mount(client: Fake, size: typeof SMALL, ...keys: string[]) {
  const app = render(<App client={client} url="http://127.0.0.1:8081" size={size} intervalMs={60_000} />, size.columns);
  const screen = () => app.lastFrame() ?? '';
  await until(() => screen().includes('live'), 'the first load');
  for (const k of keys) {
    app.stdin.write(k);
    await tick(120);
  }
  await tick(120);
  return { ...app, screen, lines: () => screen().split('\n') };
}

describe('the head of a key’s detail', () => {
  it('is its incident, with the command dim under it, before everything else', async () => {
    for (const size of [SMALL, WIDE]) {
      const m = await mount(leaked(), size, '2');
      const lines = m.lines();
      const at = lines.findIndex((l) => l.includes('! incident #12 · Enter to answer'));
      expect(at).toBeGreaterThan(0);
      // The first line inside the detail.
      expect(lines[at - 1]).toContain('Key: checkout');
      expect(lines[at + 1]).toContain('kman incident show 12');
      // On a narrow screen what fired is beside the command, and a row is saved.
      expect(lines[at + (size === SMALL ? 1 : 2)]).toContain('high: new country, new ASN');
      // Said once.
      expect(m.screen().match(/incident #12/g)).toHaveLength(1);
      expect(m.screen().match(/kman incident show 12/g)).toHaveLength(1);
      m.unmount();
    }
  });

  it('is answered by Enter, also when it arrived while the detail had the keyboard', async () => {
    const client = fakeClient();
    // Used from enough places that the detail has more than it shows.
    const places = (['country', 'asn', 'client'] as const).flatMap((kind) => [1, 2, 3].map((i) => place({ kind, value: `${i}${kind}` })));
    client.places.k_checkout = { key_id: 'k_checkout', places };
    const m = await mount(client, SMALL, '2');
    // Enter takes the keyboard only once the places have made the detail long.
    await until(() => m.lines().at(-1)!.includes('Enter details'), 'a detail with more than it shows');
    m.stdin.write('\r');
    await until(() => m.lines().at(-1)!.includes('Esc back to list'), 'the detail to have the keyboard');
    expect(m.lines().at(-1)).not.toContain('Enter incident');
    client.incidents = leaked().incidents;
    m.stdin.write('r');
    await until(() => m.lines().at(-1)!.includes('Enter incident'), 'the incident');
    expect(m.screen()).toContain('Enter to answer');
    m.stdin.write('\r');
    await until(() => m.screen().includes('Incident #12'), 'the incident view');
    m.unmount();
  });

  it('marks an acknowledged one as such', async () => {
    const m = await mount(leaked(), WIDE, '2', 'j');
    expect(m.screen()).toContain('▲ incident #14 · Enter to answer');
    expect(m.screen()).toContain('high, acknowledged: new country, new ASN');
    m.unmount();
  });
});

describe('the Status title', () => {
  it('says how many incidents there are in words', async () => {
    const m = await mount(leaked(), WIDE);
    expect(m.lines()[0]).toContain('[1] Status 2 incidents');
    expect(m.lines()[0]).not.toMatch(/Status [!▲·]\d/);
    m.unmount();
    const one = leaked();
    one.incidents.pop();
    const n = await mount(one, WIDE);
    expect(n.lines()[0]).toMatch(/\[1\] Status 1 incident [─━]/);
    n.unmount();
  });

  it('does not say it twice on the one line a short screen leaves Status', async () => {
    const m = await mount(leaked(), SMALL, '2');
    const strip = m.lines().find((l) => l.includes('[1] Status'))!;
    expect(strip.match(/incidents/g)).toHaveLength(1);
    expect(strip).toContain('2 incidents');
    m.unmount();
  });
});

describe('who and where, beside the incidents', () => {
  const many = (n: number) => {
    const client = fakeClient();
    client.incidents = Array.from({ length: n }, (_, i) => incident({ id: i + 1, key_id: 'k_checkout', key_name: 'checkout' }));
    return client;
  };

  it('keeps both on screen with incidents open, whichever panel is focused', async () => {
    for (const size of [WIDE, { columns: 200, rows: 40 }, { columns: 100, rows: 30 }]) {
      for (const keys of [[], ['2']]) {
        // A long address widens the column, where the screen is wide enough to give it.
        for (const url of ['http://127.0.0.1:8081', ...(size.columns >= 140 ? ['https://kman.prod.internal:8443'] : [])]) {
          for (const n of [1, 2, 10]) {
            const app = render(<App client={many(n)} url={url} size={size} intervalMs={60_000} />, size.columns);
            await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
            for (const k of keys) app.stdin.write(k);
            await tick(120);
            const screen = app.lastFrame() ?? '';
            const at = `${size.columns} ${keys} ${url} ${n}`;
            expect(screen, at).toContain(url.replace(/^https?:\/\//, ''));
            expect(screen, at).toContain('owner');
            expect(screen, at).toMatch(new RegExp(`${n} (open )?incidents?`));
            app.unmount();
          }
        }
      }
    }
    // Thirty screens, one after another.
  }, 30_000);

  it('keeps the incident count in an unfocused Status as short as it gets', async () => {
    for (const [url, n] of [
      ['https://kman.prod.internal:8443', 2],
      ['http://127.0.0.1:8081', 10],
    ] as const) {
      const client = many(n);
      client.keys.push(...Array.from({ length: 12 }, (_, i) => key({ id: `k_${i}`, name: `more-${i}` })));
      const app = render(<App client={client} url={url} size={{ columns: 140, rows: 30 }} intervalMs={60_000} />, 140);
      await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
      app.stdin.write('2');
      await tick(150);
      const status = (app.lastFrame() ?? '').split('\n').slice(0, 5).map((l) => l.split('││')[0]);
      expect(status[4], url).toContain('╰');
      expect(status.join('\n'), url).toContain(`${n} open incidents`);
      expect(status.join('\n'), url).toContain('checkout · incident');
      expect(status.join('\n'), url).toContain(url.replace('http://', ''));
      app.unmount();
    }
  });

  it('keeps the counts of keys when the owner can go to the bottom border instead', async () => {
    for (const size of [{ columns: 100, rows: 30 }, WIDE]) {
      const m = await mount(leaked(), size, '2');
      const status = m.lines().slice(0, m.lines().findIndex((l) => l.includes('[2] Keys'))).join('\n');
      expect(status, `${size.columns}`).toContain('disabled · ');
      expect(status, `${size.columns}`).toContain('owner');
      expect(status, `${size.columns}`).toContain('127.0.0.1:8081');
      expect(status, `${size.columns}`).toContain('2 incidents');
      m.unmount();
    }
  });

  it('puts an address too long for the top border on screen all the same', async () => {
    for (const [size, url] of [
      [{ columns: 100, rows: 30 }, 'https://kman.prod.internal:8443'],
      [{ columns: 140, rows: 40 }, 'https://kman-admin.prod.example.com:8443'],
      [{ columns: 100, rows: 40 }, 'https://kman-admin.production.eu-west.example.com:8443'],
    ] as const) {
      for (const keys of [[], ['2']]) {
        const app = render(<App client={many(2)} url={url} size={size} intervalMs={60_000} />, size.columns);
        await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
        for (const k of keys) app.stdin.write(k);
        await tick(150);
        const screen = app.lastFrame() ?? '';
        // The host whole where it can be, and else its two ends: the scheme goes first.
        expect(screen, `${size.columns} ${keys} ${url}`).toMatch(url.length < 35 ? /kman\.prod\.internal:8443/ : /kman-admin[^│]*:8443/);
        expect(screen).toMatch(/2 (open )?incidents/);
        for (const l of screen.split('\n')) expect([...l].length).toBeLessThanOrEqual(size.columns);
        app.unmount();
      }
    }
  });

  it('keeps the position, the owner and a long address together on a narrow column', async () => {
    const url = 'https://kman.prod.internal:8443';
    for (const size of [{ columns: 100, rows: 24 }, { columns: 100, rows: 30 }, { columns: 110, rows: 30 }]) {
      for (const keys of [[], ['2']]) {
        const client = many(2);
        client.keys.push(...Array.from({ length: 10 }, (_, i) => key({ id: `k_${i}`, name: `uncapped-${i}`, spend: undefined })));
        const app = render(<App client={client} url={url} size={size} intervalMs={60_000} />, size.columns);
        await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
        for (const k of keys) app.stdin.write(k);
        await tick(150);
        const lines = (app.lastFrame() ?? '').split('\n').map((l) => l.split('││')[0]!);
        const status = lines.slice(0, lines.findIndex((l) => /^[╰┗]/.test(l)) + 1).join('\n');
        const at = `${size.columns}x${size.rows} ${keys}`;
        expect(status, at).toMatch(keys.length ? /\d+ to review/ : /1 of \d+/);
        expect(status, at).toContain('owner');
        // Enough of the host to say which install it is.
        expect(status, at).toMatch(/kman\.prod[^│\n]*8443/);
        expect(status, at).toMatch(/2 (open )?incidents/);
        app.unmount();
      }
    }
  });

  it('cuts a very long address in the middle, so its end stays, with nothing to review', async () => {
    const client = fakeClient([key({ id: 'k_a', name: 'a', policy: { allowed_cidrs: ['10.0.0.0/8'] } })]);
    client.upstreams = [];
    const url = 'https://kman-admin.production.eu-west.example.com:8443';
    for (const keys of [[], ['2']]) {
      const m = await mount(client, WIDE, ...keys);
      m.unmount();
      const app = render(<App client={client} url={url} size={WIDE} intervalMs={60_000} />, WIDE.columns);
      await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
      for (const k of keys) app.stdin.write(k);
      await tick(150);
      expect(app.lastFrame(), String(keys)).toMatch(/owner @ kman-admin[^│\n]*…[^│\n]*com:8443/);
      app.unmount();
    }
  });

  it('gives what opens a one-line summary no room for a separator', async () => {
    const { StatusPanel } = await import('../src/views/panels.js');
    const price = { age_days: 3, stale: false } as never;
    const shows = (width: number) => {
      const app = render(
        <StatusPanel width={width} height={1} focused={false} link={{ state: 'ok', at: 0 }} url="http://127.0.0.1:8081" actor="owner" items={[]} keys={[key({ id: 'a', name: 'a' })]} upstreamCount={1} watch={{ incidents: [], findings: [] }} selected={0} price={price} />,
        width,
      );
      const frame = app.lastFrame() ?? '';
      app.unmount();
      return frame;
    };
    // The narrowest strip that shows the count of active keys has the room it takes, and
    // the one cell kept free at its end.
    const narrowest = Array.from({ length: 40 }, (_, i) => i + 12).find((w) => shows(w).includes('1 active'))!;
    const line = shows(narrowest);
    expect(line.trimEnd().endsWith('1 active')).toBe(true);
    expect(line.trimEnd().length).toBe(narrowest - 1);
  });

  it('keeps the position whole beside a long token name', async () => {
    const actor = 'github-actions-deploy-production';
    for (const size of [{ columns: 100, rows: 30 }, WIDE]) {
      const client = many(2);
      client.whoami = async () => actor;
      const app = render(<App client={client} url="http://127.0.0.1:8081" size={size} intervalMs={60_000} />, size.columns);
      await until(() => (app.lastFrame() ?? '').includes('live'), 'the first load');
      await tick(150);
      expect(app.lastFrame()).toMatch(/1 of 2 [─━][╯┛]/);
      expect(app.lastFrame()).toMatch(/githu[^│\n]*ction/);
      app.unmount();
    }
  });

  it('names the owner once', async () => {
    for (const keys of [[], ['2']]) {
      const m = await mount(many(2), { columns: 140, rows: 40 }, ...keys);
      expect(m.screen().match(/owner/g)).toHaveLength(1);
      m.unmount();
    }
  });
});

describe('a key’s spend at 80x24', () => {
  it('puts a long count under the amounts rather than cut it or squash the label', async () => {
    const client = fakeClient();
    const period = { cost_micro: 12_345_678_900, cap_micro: 50_000_000_000, requests: 1_234_567, unmetered_requests: 12 };
    client.keys[0]!.spend = { today: { period: 'd', ...period }, month: { period: 'm', ...period } };
    const m = await mount(client, SMALL, '2');
    for (let i = 0; i < 12 && !/month [^\n]*\n[^\n]*12 unmetered/.test(m.screen()); i++) {
      m.stdin.write('J');
      await tick(60);
    }
    expect(m.screen()).toMatch(/month [█░]+ \$12,346 \/ \$50,000 · \$37,654 left/);
    expect(m.screen()).toContain('1.2M requests, 12 unmetered');
    m.unmount();
  });
});

describe('an AS organisation', () => {
  const placed = () => {
    const client = fakeClient();
    client.places.k_checkout = {
      key_id: 'k_checkout',
      places: [place({ kind: 'country', value: 'DE', refused: 57 }), place({ kind: 'asn', value: '60729', label: ORG, refused: 57 }), place({ kind: 'client', value: 'curl/8' })],
    };
    return client;
  };

  it('is whole where the line has room for it, its counts under it if need be', async () => {
    for (const size of [{ columns: 130, rows: 40 }, { columns: 200, rows: 40 }, { columns: 80, rows: 40 }]) {
      const m = await mount(placed(), size, '2');
      expect(m.screen(), String(size.columns)).toContain(`AS60729 ${ORG}`);
      expect(m.screen()).toContain('57 refused');
      // Its neighbours keep their counts beside them, in a column that stays wide enough to read.
      expect(m.lines().find((l) => l.includes('DE '))).toContain('57 refused');
      expect(m.lines().find((l) => l.includes('DE '))).toMatch(/DE {10,}/);
      m.unmount();
    }
  });

  it('is cut only when even a line of its own is too short', async () => {
    const m = await mount(placed(), { columns: 100, rows: 40 }, '2');
    expect(m.screen()).toMatch(/AS60729 Stiftung[^│]*…/);
    m.unmount();
  });
});

describe('the words and the panels', () => {
  it('says requests everywhere', () => {
    expect([1, 424, 1200, 12_345, 1_200_000].map(requestsText)).toEqual(['1 request', '424 requests', '1.2k requests', '12k requests', '1.2M requests']);
  });

  it('says how old the prices are', async () => {
    const m = await mount(fakeClient(), WIDE);
    expect(m.screen()).toContain('prices 3d old');
    m.unmount();
  });
});
