// Live updates, applied calmly: an update never steals focus, never moves the
// row under the pointer, never re-renders a form being typed in and never
// shifts the layout. What would move something waits behind a button.
'use strict';
(() => {
  const kman = window.kman;
  if (!kman) return;
  const newest = new Map(); // list id -> the rows the server holds now
  const held = new Map(); // region id -> the content held back from it

  const parse = (html) => {
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content;
  };
  const named = (attribute, value) => document.querySelector(`[${attribute}="${CSS.escape(value)}"]`);
  const arrived = (element) => {
    window.htmx?.process(element);
    kman.init?.(element);
  };

  function count({ target, count: n }) {
    const badge = named('data-count', target);
    if (!badge) return;
    badge.querySelector('[data-count-value]').textContent = n > 99 ? '99+' : n > 0 ? String(n) : '';
    badge.toggleAttribute('data-zero', !(n > 0));
  }

  // A row opens a pane. An item without one is a heading or a note between rows.
  const opens = (item) => item.querySelector('a.row');

  // refresh changes what a row says and leaves the row itself, with its focus
  // and its place.
  function refresh(item, incoming) {
    const row = opens(item);
    if (!row) {
      item.replaceChildren(...incoming.childNodes);
      item.classList.remove('is-gone');
      arrived(item);
      return;
    }
    const next = opens(incoming);
    row.replaceChildren(...next.childNodes);
    row.classList.toggle('is-unread', next.classList.contains('is-unread'));
    item.classList.remove('is-gone');
    arrived(row);
  }
  const marked = (item) => {
    opens(item)?.classList.add('is-new');
    return item;
  };

  // belowFold says that nothing from item on is in sight.
  const belowFold = (item) => {
    const frame = item.closest('[data-list-scroll]');
    return item.getBoundingClientRect().top >= Math.min(frame.getBoundingClientRect().bottom, innerHeight) - 1;
  };

  // A press is finished by its release, and the browser sends no click for a
  // press on something that has gone. While a button is down, then, a list is
  // left as it is, and the latest update to it is shown once the button is up.
  let pressed = false;
  const awaiting = new Map(); // list id -> the update to show then
  function release() {
    pressed = false;
    for (const [, update] of awaiting) list(update);
    awaiting.clear();
  }
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest?.('[data-live-list]')) pressed = true;
  }, true);
  // The click comes after the release, in the same task.
  for (const name of ['pointerup', 'pointercancel']) document.addEventListener(name, () => setTimeout(release), true);
  addEventListener('blur', release);

  function list(update) {
    const { target, rows = [] } = update;
    const ul = named('data-live-list', target);
    if (!ul) return;
    if (pressed) {
      awaiting.set(target, update);
      return;
    }
    const incoming = rows.map(({ id, html }) => ({ id, item: parse(html).firstElementChild }));
    newest.set(target, incoming);
    // With no row shown, nothing can move from under the pointer.
    if (ul.children.length && !opens(ul)) {
      ul.replaceChildren(...incoming.map((row) => marked(row.item.cloneNode(true))));
      arrived(ul);
      settle(ul, target);
      return;
    }
    const shown = new Map([...ul.children].map((item) => [item.dataset.row, item]));
    const wanted = new Set(incoming.map((row) => row.id));
    for (const [id, item] of shown) {
      if (wanted.has(id)) continue;
      if (belowFold(item)) {
        item.remove();
        shown.delete(id);
      } else {
        item.classList.add('is-gone');
      }
    }
    const empty = ul.children.length === 0;
    incoming.forEach((row, i) => {
      const item = shown.get(row.id);
      if (item) {
        refresh(item, row.item.cloneNode(true));
        return;
      }
      const next = incoming.slice(i + 1).map((r) => shown.get(r.id)).find(Boolean);
      // A row that goes after every row shown, or among rows out of sight,
      // moves nothing in sight.
      if (empty || !next || belowFold(next)) {
        const fresh = marked(row.item.cloneNode(true));
        ul.insertBefore(fresh, next ?? null);
        shown.set(row.id, fresh);
        arrived(fresh);
      }
    });
    settle(ul, target);
  }

  // settle shows or hides the pill and the empty state of a list.
  function settle(ul, target) {
    const incoming = newest.get(target) ?? [];
    const ids = [...ul.children].map((item) => item.dataset.row);
    const here = new Set(ids);
    const missing = incoming.filter((row) => !here.has(row.id));
    const waiting = missing.filter((row) => opens(row.item)).length;
    const order = incoming.map((row) => row.id).filter((id) => here.has(id));
    const wanted = new Set(order);
    const moved = ids.filter((id) => wanted.has(id)).some((id, i) => id !== order[i]);
    const gone = ids.length - order.length;
    const pill = named('data-new-pill', target);
    if (pill) {
      pill.hidden = !(missing.length || moved || gone);
      pill.querySelector('[data-new-pill-label]').textContent = waiting ? `${waiting} new` : 'Update the list';
    }
    const none = ul.parentElement.querySelector('[data-list-empty]');
    if (none) none.hidden = ids.length > 0;
  }

  // reveal shows a list as the server holds it, because the operator asked.
  function reveal(target) {
    const ul = named('data-live-list', target);
    const incoming = newest.get(target);
    if (!ul || !incoming) return;
    const focused = document.activeElement?.closest('[data-row]')?.dataset.row;
    const shown = new Map([...ul.children].map((item) => [item.dataset.row, item]));
    let first = null;
    ul.replaceChildren(...incoming.map((row) => {
      let item = shown.get(row.id);
      if (!item) {
        item = marked(row.item.cloneNode(true));
        if (opens(item)) first ??= item;
      } else if (!opens(item)) {
        refresh(item, row.item.cloneNode(true));
      }
      return item;
    }));
    arrived(ul);
    ul.closest('[data-list-scroll]').scrollTop = 0;
    const at = (focused && ul.querySelector(`[data-row="${CSS.escape(focused)}"]`)) || first;
    (at ? opens(at) : opens(ul))?.focus({ preventScroll: true });
    settle(ul, target);
    kman.select?.();
  }

  // dirty says that something has been typed or chosen under element.
  const dirty = (element) => [...element.querySelectorAll('input, textarea, select')].some((field) => {
    if (field.type === 'checkbox' || field.type === 'radio') return field.checked !== field.defaultChecked;
    if (field.tagName === 'SELECT') return [...field.options].some((o) => o.selected !== o.defaultSelected) && field.dataset.touched === '';
    return field.value !== field.defaultValue;
  });
  // engaged says that the operator is on element.
  // A region that only says how something stands changes under the pointer, while
  // it holds nothing that a click could miss.
  const pointedAt = (element) => element.matches(':hover') &&
    !(element.hasAttribute('data-follows') && !element.querySelector('a, button, input, select, textarea, summary'));
  const engaged = (element) => element.contains(document.activeElement) || pointedAt(element) ||
    element.querySelector('dialog[open], :popover-open') !== null;

  function replace(element, { html, revision }) {
    element.replaceChildren(parse(html));
    element.dataset.revision = revision ?? '';
    arrived(element);
  }

  function region({ target, html = '', revision }) {
    const element = named('data-live-region', target);
    if (!element) return;
    if (revision && element.dataset.revision === revision) {
      held.delete(target); // it is shown already
    } else if (dirty(element) || engaged(element)) {
      held.set(target, { html, revision });
    } else {
      held.delete(target);
      replace(element, { html, revision });
    }
    changed();
  }

  function changed() {
    const button = document.querySelector('[data-pane-changed]');
    if (button) button.hidden = held.size === 0;
  }

  // showHeld applies what was held back, except to a form that holds typing.
  function showHeld() {
    for (const [target, content] of held) {
      const element = named('data-live-region', target);
      if (element && dirty(element)) continue;
      held.delete(target);
      if (element) replace(element, content);
    }
    changed();
    document.getElementById('pane')?.focus({ preventScroll: true });
  }

  kman.apply = (update) => ({ count, list, region })[update.op]?.(update);
  kman.forget = (target) => {
    if (target === 'workspace') newest.clear();
    held.clear();
    changed();
  };
  document.addEventListener('change', (event) => {
    if (event.target.tagName === 'SELECT') event.target.dataset.touched = '';
  });
  document.addEventListener('click', (event) => {
    const pill = event.target.closest('[data-new-pill]');
    if (pill) reveal(pill.dataset.newPill);
    if (event.target.closest('[data-pane-changed]')) showHeld();
  });
})();
