// Tables that run on: the feed and the audit log. New rows go to the top at
// once, unless that would move what the operator is on: while the pointer rests
// on the rows, a row has the focus or is opened, the page is read further down,
// or the feed is paused, they are held back and counted. The stream is read all
// the same, so that holding rows back never has the server drop any.
'use strict';
(() => {
  const kman = window.kman;
  if (!kman?.apply) return;
  const states = new WeakMap(); // a table's frame -> what is held back from it

  const frame = () => document.querySelector('#pane [data-kept]');
  const part = (el, name) => el.querySelector(`[data-stream-${name}]`);
  const parse = (html) => {
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content.firstElementChild;
  };
  const rowOf = (rows, id) => rows.find((row) => row.dataset.row === id);

  function state(el) {
    let s = states.get(el);
    // reset: the rows that will replace those shown; held: rows to go above
    // them; arrived: how many rows came while they were held back.
    if (!s) states.set(el, s = { paused: false, reset: null, held: [], arrived: 0, trimmed: false });
    return s;
  }
  const holds = (s) => s.reset !== null || s.held.length > 0;

  // readDown says that the newest rows are above what is in sight.
  function readDown(el) {
    const top = Math.max(document.getElementById('pane').getBoundingClientRect().top, 0);
    const bar = el.querySelector('.entries-bar')?.offsetHeight ?? 0;
    return part(el, 'rows').getBoundingClientRect().top < top + bar - 1;
  }
  function engaged(el) {
    const rows = part(el, 'rows');
    return rows.matches(':hover') || rows.contains(document.activeElement) ||
      rows.querySelector('details[open], :popover-open') !== null || (rows.children.length > 0 && readDown(el));
  }

  // A row's links are readied for htmx only once the operator reaches for one:
  // readying hundreds of rows as they arrive would slow a busy feed.
  const readied = new WeakSet();
  function ready(row) {
    readied.delete(row);
    kman.init?.(row);
    return row;
  }
  function reached(event) {
    const row = event.target.closest?.('[data-stream-rows] > tr, [data-stream-missed]');
    if (!row || readied.has(row)) return;
    readied.add(row);
    window.htmx?.process(row);
  }
  for (const name of ['pointerover', 'focusin']) document.addEventListener(name, reached, true);

  // swap changes what a row says and leaves the row, with its place, its focus
  // and whether it is open.
  function swap(row, incoming) {
    const focused = row.contains(document.activeElement) ? document.activeElement : null;
    const href = focused?.getAttribute('href');
    const open = row.querySelector('details')?.open;
    row.className = incoming.className;
    row.replaceChildren(...incoming.childNodes);
    if (open) row.querySelector('details')?.setAttribute('open', '');
    ready(row);
    if (focused) {
      const again = (href && row.querySelector(`a[href="${CSS.escape(href)}"]`)) || row.querySelector('a, summary');
      again?.focus({ preventScroll: true });
    }
  }

  // place puts rows, newest first, above those shown; byTime puts each before
  // the first row older than it, for rows that were read late.
  function place(el, incoming, byTime) {
    const rows = part(el, 'rows');
    if (byTime) {
      for (const row of incoming) {
        const older = [...rows.children].find((shown) => Number(shown.dataset.at) < Number(row.dataset.at));
        rows.insertBefore(row, older ?? null);
      }
    } else {
      rows.prepend(...incoming);
    }
    incoming.forEach((row) => {
      row.classList.add('is-new');
      ready(row);
    });
    const kept = Number(el.dataset.kept);
    while (rows.children.length > kept) {
      rows.lastElementChild.remove();
      state(el).trimmed = true;
    }
  }

  function replace(el, incoming) {
    const rows = part(el, 'rows');
    rows.replaceChildren(...incoming);
    incoming.forEach(ready);
    state(el).trimmed = false;
  }

  function flush(el) {
    const s = state(el);
    if (s.reset) replace(el, s.reset);
    for (const batch of s.held) place(el, batch.rows, batch.byTime);
    s.reset = null;
    s.held = [];
    s.arrived = 0;
    paint(el);
  }

  // trimHeld lets go of the oldest held rows past what the table keeps: they
  // would not be kept once shown.
  function trimHeld(el) {
    const s = state(el);
    let over = s.held.reduce((n, batch) => n + batch.rows.length, 0) - Number(el.dataset.kept);
    while (over > 0) {
      const batch = s.held[0];
      const cut = Math.min(over, batch.rows.length);
      batch.rows.length -= cut; // newest first: the end is the oldest
      over -= cut;
      s.trimmed = true;
      if (!batch.rows.length) s.held.shift();
    }
  }

  function paint(el) {
    const s = state(el);
    const rows = part(el, 'rows');
    const empty = part(el, 'empty');
    if (empty) empty.hidden = rows.children.length > 0;

    const pill = part(el, 'pill');
    if (pill) {
      pill.hidden = s.paused || !holds(s);
      part(el, 'pill-label').textContent = s.arrived ? `${s.arrived} new` : 'Update the table';
    }
    const held = part(el, 'held');
    if (held) held.textContent = s.paused ? `${s.arrived} new while paused` : '';
    const pause = part(el, 'pause');
    if (pause) {
      pause.hidden = false;
      pause.classList.toggle('is-paused', s.paused);
      part(el, 'pause-label').textContent = s.paused ? 'Resume' : 'Pause';
    }
    const words = part(el, 'state');
    if (words) {
      words.dataset.running ??= words.textContent;
      const link = document.documentElement.dataset.link;
      let said = s.trimmed ? words.dataset.trimmed : words.dataset.running;
      if (s.paused) said = 'Paused. New requests are held back.';
      if (link && link !== 'live' && link !== 'connecting') said = 'Not live: nothing new appears until the page is live again.';
      if (words.textContent !== said) words.textContent = said;
    }
    const end = part(el, 'end');
    const older = part(el, 'older');
    if (end && s.trimmed) {
      end.hidden = false;
      if (older && rows.lastElementChild) older.setAttribute('href', older.dataset.streamOlder + rows.lastElementChild.dataset.row);
    }
  }

  // The updates a table takes name its page, so that one meant for the page just
  // left changes nothing.
  const named = (target) => {
    const el = frame();
    return el && el.dataset.stream === target ? el : null;
  };

  function rows({ target, rows: sent = [], reset = false, byTime = false }) {
    const el = named(target);
    if (!el) return;
    const s = state(el);
    const incoming = sent.map((row) => parse(row.html));
    if (reset) {
      part(el, 'missed')?.replaceChildren();
      const shown = [...part(el, 'rows').children];
      const fresh = incoming.filter((row) => !rowOf(shown, row.dataset.row)).length;
      if (!fresh && !holds(s)) {
        // Nothing the page does not show: what is shown says it again.
        for (const row of incoming) swap(rowOf(shown, row.dataset.row), row);
        paint(el);
        return;
      }
      s.reset = incoming;
      s.held = [];
      s.arrived = fresh;
    } else if (incoming.length) {
      s.held.push({ rows: incoming, byTime });
      s.arrived += incoming.length;
      trimHeld(el);
    }
    if (!s.paused && !engaged(el)) flush(el);
    else paint(el);
  }

  // marked draws rows again, shown or held back.
  function marked({ target, rows: sent = [] }) {
    const el = named(target);
    if (!el) return;
    const s = state(el);
    for (const { id, html } of sent) {
      const incoming = parse(html);
      const shown = rowOf([...part(el, 'rows').children], id);
      if (shown) swap(shown, incoming.cloneNode(true));
      for (const list of [s.reset ?? [], ...s.held.map((batch) => batch.rows)]) {
        const at = list.findIndex((row) => row.dataset.row === id);
        if (at >= 0) list[at] = incoming;
      }
    }
  }

  function missed({ target, html = '' }) {
    const el = named(target);
    const holder = el && part(el, 'missed');
    if (!holder) return;
    const content = parse(html);
    holder.replaceChildren(...(content ? [content] : []));
    if (content) ready(content);
  }

  const apply = kman.apply;
  const ops = { rows, marked, missed };
  kman.apply = (update) => (ops[update.op] ?? apply)(update);

  // release shows what was held back once nothing is in its way.
  let due = 0;
  function release() {
    cancelAnimationFrame(due);
    due = requestAnimationFrame(() => {
      const el = frame();
      if (el && holds(state(el)) && !state(el).paused && !engaged(el)) flush(el);
    });
  }
  for (const name of ['pointerover', 'focusout', 'toggle', 'scroll']) document.addEventListener(name, release, true);
  document.documentElement.addEventListener('pointerleave', release);

  document.addEventListener('click', (event) => {
    const el = frame();
    if (!el) return;
    if (event.target.closest('[data-stream-pause]')) {
      const s = state(el);
      s.paused = !s.paused;
      if (!s.paused) flush(el);
      else paint(el);
    } else if (event.target.closest('[data-stream-pill]')) {
      const pane = document.getElementById('pane');
      pane.focus({ preventScroll: true });
      flush(el);
      pane.scrollTop = 0;
      if (readDown(el)) el.scrollIntoView({ block: 'start' });
    }
  });

  function started() {
    const el = frame();
    if (el) paint(el);
  }
  document.addEventListener('DOMContentLoaded', started);
  document.addEventListener('htmx:afterSettle', started);
  document.addEventListener('kman:link', started);
})();
