// The page's connection to kman, as ADR 0016 has it.
//
// A visible page holds one live stream. On any error of it, the page closes it
// before the browser reconnects by itself and goes quiet: it sends nothing that
// carries the session cookie and swaps nothing in, until the server has proved,
// with this page's own key and without being sent the cookie, that it is the
// same run, and then said that the session is live. Neither check renews the
// session. The page asks for nothing else by itself, and never because an
// update arrived.
//
// The states:
//   connecting  the page has just come from the server: it may send
//   live        the stream is open: it may send
//   off         live updates are off: each request is preceded by both checks
//   hidden      no stream; checking: shown again, being checked
//   lost, unreachable, restarted, ended: it sends nothing
'use strict';
(() => {
  const ALIVE = '/ui/alive';
  const SESSION = '/ui/session';
  const STREAM = '/ui/stream';
  const identity = document.querySelector('meta[name="kman-page"]');
  if (!identity) return;
  const kman = window.kman;

  const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const decode = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const page = identity.content;
  const key = decode(identity.dataset.key);

  const notices = ['lost', 'unreachable', 'restarted', 'off', 'ended'];
  const quiet = ['lost', 'unreachable', 'restarted', 'ended'];
  let state = 'connecting';
  let source = null;
  let opened = 0; // streams this page has opened
  let timer = 0;
  let failures = 0;
  // epoch counts what has gone wrong. A response to a request sent in an
  // earlier one is not swapped in.
  let epoch = 0;
  let interrupted = false; // the operator has been told, and is told of the recovery

  const stopped = () => state === 'ended' || state === 'restarted';

  function show(next) {
    const before = state;
    state = next;
    document.documentElement.dataset.link = next;
    const word = { connecting: 'Connecting', live: 'Live', off: 'Live updates off', hidden: 'Paused', checking: 'Checking', lost: 'Reconnecting', unreachable: 'Reconnecting', restarted: 'Stopped', ended: 'Signed out' }[next];
    for (const sign of document.querySelectorAll('.app [data-link-state]')) {
      sign.dataset.linkState = next;
      sign.querySelector('[data-link-label]').textContent = word;
    }
    if (next === before) return;
    const holder = document.getElementById('link-notice');
    if (notices.includes(next)) {
      interrupted = true;
      holder.replaceChildren(document.getElementById('notice-' + next).content.cloneNode(true));
      signInCommand(holder);
      kman.init?.(holder);
    } else if (next === 'live') {
      holder.replaceChildren();
      if (interrupted) kman.toast?.('resumed');
      interrupted = false;
    }
    document.dispatchEvent(new CustomEvent('kman:link', { detail: next }));
  }

  // The command that signs in again returns to the pane shown now. The server
  // wrote it with the pane.
  function signInCommand(holder) {
    const command = document.querySelector('#pane [data-command]')?.dataset.command;
    const shown = holder.querySelector('[data-copy-source]');
    if (command && shown) shown.textContent = command;
  }

  function close() {
    source?.close(); // before the browser reconnects by itself
    source = null;
  }

  function stop(kind) {
    if (stopped()) return;
    epoch++;
    close();
    clearTimeout(timer);
    show(kind);
  }

  // check asks both questions. The first is sent without the cookie.
  function check() {
    const nonce = encode(crypto.getRandomValues(new Uint8Array(24)));
    const expected = encode(kman.hmac(key, new TextEncoder().encode(nonce)));
    const asking = () => ({ cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return fetch(ALIVE + '?page=' + page + '&nonce=' + nonce, { ...asking(), credentials: 'omit' })
      .then((answer) => answer.text())
      .then((proof) => {
        if (stopped()) return state;
        if (proof !== expected) {
          stop('restarted');
          return 'restarted';
        }
        return fetch(SESSION, { ...asking(), credentials: 'same-origin' }).then((answer) => {
          if (answer.status === 204) return 'ok';
          if (answer.status === 401 && answer.headers.get('Kman-Session') === 'ended') {
            stop('ended');
            return 'ended';
          }
          return 'unreachable';
        });
      })
      .catch(() => 'unreachable');
  }

  // open starts a stream. checked says that both checks have just passed, so
  // that a stream that fails before it is ready was refused.
  function open(checked) {
    close();
    let ready = false;
    // A stream is closed as the next is opened, and the two requests may reach
    // kman in either order: it takes the one with the higher number to be the
    // page's own.
    const stream = new EventSource(STREAM + '?page=' + page + '&nth=' + ++opened + '&path=' + encodeURIComponent(location.pathname));
    source = stream;
    stream.addEventListener('update', (event) => {
      if (source === stream) kman.apply(JSON.parse(event.data));
    });
    stream.addEventListener('ready', () => {
      if (source !== stream) return;
      ready = true;
      failures = 0;
      show('live');
    });
    stream.onerror = () => {
      if (source === stream) lose(checked && !ready);
    };
  }

  // lose is what the page does when it can no longer trust the server.
  function lose(refused) {
    if (stopped()) return;
    epoch++;
    close();
    clearTimeout(timer);
    if (document.visibilityState === 'hidden') {
      show('hidden');
    } else if (refused) {
      show('off');
      later();
    } else {
      show('lost');
      resume();
    }
  }

  function resume() {
    clearTimeout(timer);
    return check().then((result) => {
      if (stopped() || document.visibilityState === 'hidden') return;
      if (result === 'ok') {
        open(true);
      } else if (result === 'unreachable') {
        show('unreachable');
        later();
      }
    });
  }

  // later tries again, waiting longer each time.
  function later() {
    clearTimeout(timer);
    timer = setTimeout(resume, Math.min(1000 * 2 ** failures++, 30000));
  }

  kman.link = {
    state: () => state,
    epoch: () => epoch,
    quiet: () => quiet.includes(state),
    // allow says whether a request may be sent now: true, false, or a promise of
    // it when the server has to be checked first.
    allow() {
      if (state === 'live' || state === 'connecting') return true;
      if (quiet.includes(state)) return false;
      return check().then((result) => result === 'ok');
    },
    ended: () => stop('ended'),
    lose: () => {
      if (state === 'live' || state === 'connecting') lose(false);
    },
    // moved reopens the stream for the page now shown.
    moved: () => {
      if (state === 'live' || state === 'connecting') open(false);
    },
  };

  document.addEventListener('visibilitychange', () => {
    if (stopped()) return;
    if (document.visibilityState === 'hidden') {
      close();
      clearTimeout(timer);
      show('hidden');
    } else if (state === 'hidden') {
      show('checking');
      resume();
    }
  });
  addEventListener('pagehide', close);
  document.addEventListener('DOMContentLoaded', () => {
    if (document.visibilityState === 'hidden') show('hidden');
    else open(false);
  });
})();
