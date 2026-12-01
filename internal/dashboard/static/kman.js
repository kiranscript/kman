// The signed-in page's own behaviour (ADR 0016): secrets leave when their modal
// closes and when the page does; a change waits a second after the page appears;
// nothing is sent while the server cannot be trusted; service workers go; and
// the keyboard, the copy buttons, the times and the toasts.
'use strict';
(() => {
  const kman = window.kman;
  if (!kman?.link) return;
  const $ = (selector, root = document) => root.querySelector(selector);
  const all = (selector, root = document) => [...(root.matches?.(selector) ? [root] : []), ...root.querySelectorAll(selector)];

  // kman registers no service worker. One that another server of this port left
  // behind is unregistered.
  navigator.serviceWorker?.getRegistrations()
    .then((workers) => workers.forEach((w) => w.unregister()))
    .catch(() => {});

  // --- Toasts ---------------------------------------------------------------

  function toast(name) {
    const holder = $('#toasts');
    const template = $('#toast-' + name);
    if (!holder || !template) return;
    $(`[data-toast="${name}"]`, holder)?.remove();
    const added = template.content.firstElementChild.cloneNode(true);
    added.dataset.toast = name;
    holder.append(added);
    expire(added);
  }

  document.addEventListener('click', (event) => {
    event.target.closest('[data-toast-close]')?.closest('.toast').remove();
  });

  // Good and passing news leaves by itself, unless the operator is on it.
  // A warning stays until it is dismissed.
  function expire(added) {
    if (!added.matches('.tone-good, .tone-info')) return;
    setTimeout(function leave() {
      if (added.matches(':hover') || added.contains(document.activeElement)) setTimeout(leave, 2000);
      else added.remove();
    }, 6000);
  }

  // --- A change waits a moment ------------------------------------------------

  const SETTLE = 1000;
  let settledAt = 0;
  let settleTimer = 0;
  function unsettle() {
    settledAt = performance.now() + SETTLE;
    delete document.documentElement.dataset.settled;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { document.documentElement.dataset.settled = ''; }, SETTLE);
  }
  const settled = () => performance.now() >= settledAt;
  unsettle();
  addEventListener('pageshow', unsettle);
  addEventListener('focus', unsettle); // the window's own: element focus does not reach it
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') unsettle();
  });

  const BY_ATTRIBUTE = '[hx-post], [hx-put], [hx-patch], [hx-delete]';
  const changingForm = (form) => form.method === 'post' || form.matches(BY_ATTRIBUTE);
  function changes(target) {
    if (target.closest('[data-change]')) return true;
    const button = target.closest('button, input[type="submit"], input[type="image"]');
    if (button?.form && (button.type === 'submit' || button.type === 'image') && changingForm(button.form)) return true;
    const own = target.closest(BY_ATTRIBUTE);
    return own !== null && own.tagName !== 'FORM';
  }
  function hold(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    toast('settle');
  }
  document.addEventListener('click', (event) => {
    if (!settled() && changes(event.target)) hold(event);
  }, true);
  document.addEventListener('submit', (event) => {
    if (!settled() && changingForm(event.target)) hold(event);
  }, true);

  // --- Nothing is sent to a server that cannot be trusted ---------------------

  // whenAllowed runs send now if it may be sent, after a check if one is due,
  // and otherwise says why not. It reports whether the browser's own handling of
  // the event may go on.
  function whenAllowed(event, send) {
    const allowed = kman.link.allow();
    if (allowed === true) return true;
    event.preventDefault();
    event.stopImmediatePropagation();
    Promise.resolve(allowed).then((ok) => (ok ? send() : toast('blocked')));
    return false;
  }

  // Links and forms the browser would follow by itself.
  function followed(event) {
    const anchor = event.target.closest?.('a[href]');
    if (!anchor || anchor.origin !== location.origin) return;
    const here = anchor.getAttribute('href');
    if (here.startsWith('#')) {
      // Within the page: nothing is sent, and no address is added to Back.
      event.preventDefault();
      document.getElementById(here.slice(1))?.focus();
      return;
    }
    const modified = event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
    if (anchor.hasAttribute('hx-get') && !modified) return; // htmx asks, below
    whenAllowed(event, () => location.assign(anchor.href));
  }
  document.addEventListener('click', followed, true);
  document.addEventListener('auxclick', followed, true);
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (form.matches(BY_ATTRIBUTE + ', [hx-get]') || form.method === 'dialog') return;
    whenAllowed(event, () => form.submit());
  }, true);

  // Back makes htmx load the page from the server. This listens before htmx
  // does.
  let wentBack = false;
  addEventListener('popstate', (event) => {
    const allowed = kman.link.allow();
    if (allowed === true) return;
    event.stopImmediatePropagation();
    Promise.resolve(allowed).then((ok) => {
      if (ok) location.reload();
      else wentBack = true;
    });
  });
  document.addEventListener('kman:link', (event) => {
    if (wentBack && event.detail === 'live') location.reload();
  });

  document.addEventListener('htmx:confirm', (event) => {
    const { verb, issueRequest } = event.detail;
    if (verb !== 'get' && !settled()) {
      event.preventDefault();
      toast('settle');
      return;
    }
    whenAllowed(event, () => issueRequest(true));
  });

  // --- Requests and what they bring -------------------------------------------

  const swapped = (element) => element && (element.id === 'pane' || element.id === 'workspace');
  let loading = 0;
  function waiting(target) {
    clearTimeout(loading);
    loading = setTimeout(() => {
      const template = $(target.id === 'workspace' ? '#skeleton-list' : '#skeleton-pane');
      const overlay = document.createElement('div');
      overlay.className = 'loading';
      overlay.append(template.content.cloneNode(true));
      target.append(overlay);
      target.setAttribute('aria-busy', 'true');
    }, 200);
  }
  function arrivedOrFailed() {
    clearTimeout(loading);
    all('.loading').forEach((overlay) => overlay.remove());
    all('[aria-busy]').forEach((element) => element.removeAttribute('aria-busy'));
  }

  document.addEventListener('htmx:beforeSend', (event) => {
    event.detail.xhr.kmanEpoch = kman.link.epoch();
    if (swapped(event.detail.target)) waiting(event.detail.target);
  });
  document.addEventListener('htmx:beforeOnLoad', (event) => {
    const { xhr } = event.detail;
    if (xhr.status === 401 && xhr.getResponseHeader('Kman-Session') === 'ended') {
      event.preventDefault(); // nothing navigates, and nothing is swapped in
      arrivedOrFailed();
      kman.link.ended();
    } else if (xhr.kmanEpoch !== kman.link.epoch() || kman.link.quiet()) {
      event.preventDefault(); // whoever answered may no longer be trusted
      arrivedOrFailed();
      toast(event.detail.requestConfig.verb === 'get' ? 'blocked-answer' : 'unshown');
    }
  });
  document.addEventListener('htmx:beforeSwap', (event) => {
    arrivedOrFailed();
    if (event.detail.xhr.getResponseHeader('Kman-Fragment') === 'error') {
      event.detail.shouldSwap = true;
      event.detail.isError = false;
    }
  });
  document.addEventListener('htmx:responseError', (event) => {
    arrivedOrFailed();
    const { xhr } = event.detail;
    if (!xhr.getResponseHeader('Kman-Fragment') && xhr.status !== 401) toast('error');
  });
  for (const name of ['htmx:sendError', 'htmx:timeout']) {
    document.addEventListener(name, () => {
      arrivedOrFailed();
      toast('blocked');
      kman.link.lose();
    });
  }

  // --- After a swap -------------------------------------------------------------

  // select marks the row of the pane shown, and the rail's section.
  function select() {
    // A row is selected on its pane's address and on those under it, such as a
    // confirmation's.
    for (const row of all('a.row')) {
      if (location.pathname === row.pathname || location.pathname.startsWith(row.pathname + '/')) row.setAttribute('aria-current', 'page');
      else row.removeAttribute('aria-current');
    }
    const section = $('#pane [data-section]')?.dataset.section;
    for (const item of all('.rail-item')) {
      if (item.dataset.section === section) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
  }

  let path = location.pathname;
  document.addEventListener('htmx:afterSettle', (event) => {
    const target = event.detail.target;
    init(document.body);
    showSecrets();
    if (!swapped(target)) return;
    kman.forget(target.id);
    select();
    const row = target.id === 'workspace' && ($('a.row[aria-current]') || $('#workspace a.row'));
    if (!$('dialog[data-secret]:modal')) (row || $('#pane')).focus();
    if (matchMedia('(max-width: 1023.98px)').matches && target.id === 'pane') target.scrollIntoView({ block: 'nearest' });
    if (location.pathname !== path) {
      path = location.pathname;
      kman.link.moved();
    }
  });

  // --- Secrets ------------------------------------------------------------------

  function showSecrets() {
    for (const dialog of all('#modal dialog[data-secret]:not([open])')) {
      dialog.addEventListener('close', () => dialog.remove());
      dialog.showModal();
    }
  }
  const secretOpen = () => $('#modal dialog[data-secret][open]') !== null;
  document.addEventListener('cancel', (event) => {
    if (event.target.matches?.('dialog[data-secret]')) event.preventDefault();
  }, true);
  document.addEventListener('click', (event) => {
    const done = event.target.closest('[data-secret-done]');
    const dialog = done?.closest('#modal dialog');
    if (!dialog) return;
    dialog.close();
    dialog.remove();
    $('#pane')?.focus();
  });
  // Cache-Control: no-store does not keep a page out of the back/forward cache:
  // what it holds leaves with it, and a page brought back is loaded again.
  addEventListener('pagehide', () => {
    all('dialog[data-secret]').forEach((dialog) => dialog.remove());
    all('input[type="password"], [data-secret-field]').forEach((field) => { field.value = ''; });
  });
  addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  // --- Copy ---------------------------------------------------------------------

  function selectAndCopy(source) {
    const selection = getSelection();
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(source);
    selection.addRange(range);
    const copied = document.execCommand('copy');
    if (copied) selection.removeAllRanges();
    return copied;
  }
  function copy(source) {
    const fallback = () => selectAndCopy(source);
    if (!navigator.clipboard) return Promise.resolve(fallback());
    return navigator.clipboard.writeText(source.textContent).then(() => true, fallback);
  }
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-copy]');
    if (!button) return;
    copy($('[data-copy-source]', button.closest('.cli'))).then((copied) => {
      if (!copied) {
        toast('copy-failed');
        return;
      }
      const label = $('[data-copy-label]', button);
      label.textContent = 'Copied';
      setTimeout(() => { label.textContent = 'Copy'; }, 2000);
    });
  });

  // --- Times --------------------------------------------------------------------

  // The server's clock is the one times are counted from, as in time.go.
  const skew = Date.parse($('meta[name="kman-now"]').content) - Date.now() || 0;
  const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
  // Written out, since the browser's own short month names are not the server's.
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const date = (then) => { const d = new Date(then); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
  const local = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });
  function relative(now, then) {
    const ahead = then > now;
    const d = Math.abs(now - then);
    if (d < 45000) return 'just now';
    let words;
    if (d < HOUR) words = `${Math.max(1, Math.floor(d / MINUTE))} min`;
    else if (d < 48 * HOUR) words = `${Math.floor(d / HOUR)} h`;
    else if (d < 60 * DAY) words = `${Math.floor(d / DAY)} days`;
    else return date(then);
    return ahead ? `in ${words}` : `${words} ago`;
  }
  kman.relative = relative;
  function times(root) {
    const now = Date.now() + skew;
    for (const time of all('time[data-relative]', root)) {
      const then = Date.parse(time.dateTime);
      time.title = local.format(then);
      const words = relative(now, then);
      if (time.textContent !== words) time.textContent = words;
    }
  }
  setTimeout(function again() {
    times(document.body);
    setTimeout(again, 15000);
  }, 15000);

  // --- Typed names ----------------------------------------------------------------

  function typed(field) {
    const button = $('[type="submit"]', field.form);
    button.disabled = field.value !== field.dataset.confirmName;
  }
  document.addEventListener('input', (event) => {
    if (event.target.matches('[data-confirm-name]')) typed(event.target);
  });

  // init readies what has arrived on the page.
  function init(root) {
    all('[data-copy][hidden]', root).forEach((button) => { button.hidden = false; });
    all('[data-confirm-name]', root).forEach(typed);
    times(root);
  }

  // --- Hints ----------------------------------------------------------------------

  // A hint opens beside its button, and stays beside it.
  function beside(body) {
    const button = $(`[popovertarget="${body.id}"]`).getBoundingClientRect();
    const below = button.bottom + 8;
    const top = below + body.offsetHeight > innerHeight ? button.top - body.offsetHeight - 8 : below;
    body.style.top = `${Math.max(8, top)}px`;
    body.style.left = `${Math.max(8, Math.min(button.left - 24, innerWidth - body.offsetWidth - 8))}px`;
  }
  document.addEventListener('toggle', (event) => {
    if (event.target.matches?.('.hint-body') && event.newState === 'open') beside(event.target);
  }, true);
  const follow = () => all('.hint-body:popover-open').forEach(beside);
  addEventListener('resize', follow);
  addEventListener('scroll', follow, true);

  // --- Keyboard -------------------------------------------------------------------

  // Single-key shortcuts can be turned off (WCAG 2.1.4).
  const STORED = 'kman-shortcuts';
  let single = true;
  try { single = localStorage.getItem(STORED) !== 'off'; } catch { /* storage is blocked */ }
  document.addEventListener('change', (event) => {
    if (!event.target.matches('[data-shortcuts-on]')) return;
    single = event.target.checked;
    try { localStorage.setItem(STORED, single ? 'on' : 'off'); } catch { /* storage is blocked */ }
  });

  function move(by) {
    // A row a filter hides is passed over.
    const rows = all('#workspace a.row').filter((row) => row.getClientRects().length);
    if (!rows.length) return false;
    let at = rows.indexOf(document.activeElement);
    if (at < 0) {
      const selected = rows.findIndex((row) => row.hasAttribute('aria-current'));
      at = selected < 0 ? (by > 0 ? 0 : rows.length - 1) : selected;
    } else {
      at = Math.min(Math.max(at + by, 0), rows.length - 1);
    }
    rows[at].focus();
    rows[at].scrollIntoView({ block: 'nearest' });
    return true;
  }

  let goUntil = 0;
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && secretOpen()) {
      event.preventDefault(); // a secret is closed only by saying it is saved
      return;
    }
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || secretOpen()) return;
    if (event.target.closest('input, textarea, select, [contenteditable]')) return;
    const sheet = $('#shortcuts');
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const inList = event.target === document.body || event.target.closest('.list') || event.target.closest('.rail');
      if (inList && !sheet.matches(':popover-open') && move(event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault();
      return;
    }
    if (!single) return;
    if (event.key === '?') {
      event.preventDefault();
      sheet.togglePopover();
      return;
    }
    if (sheet.matches(':popover-open')) return;
    if (performance.now() < goUntil) {
      goUntil = 0;
      const item = $(`.rail-item[data-shortcut="${CSS.escape(event.key)}"]`);
      if (item) {
        event.preventDefault();
        item.click();
        return;
      }
    }
    if (event.key === 'g') goUntil = performance.now() + 1500;
    else if (event.key === 'j' || event.key === 'k') {
      if (move(event.key === 'j' ? 1 : -1)) event.preventDefault();
    } else if (event.key === '.') {
      $('[data-new-pill]:not([hidden])')?.click();
    }
  });

  kman.toast = toast;
  kman.init = init;
  kman.select = select;
  document.addEventListener('DOMContentLoaded', () => {
    init(document.body);
    const box = $('#shortcuts [data-shortcuts-on]');
    if (box) box.checked = single;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          // Toasts a response brought, which have no name here.
          if (node.nodeType === 1 && !node.dataset.toast) expire(node);
        }
      }
    }).observe($('#toasts'), { childList: true });
  });
})();
