// An action's confirmation takes the focus as it opens, so that a keyboard and a
// screen reader go on from it, and is brought into sight. So is the word that a
// change was not made.
'use strict';
(() => {
  function show() {
    const asked = document.querySelector('.pane-body .refusal') ||
      document.querySelector('.pane-body [data-confirm], .pane-body [data-read-first]');
    if (!asked) return;
    asked.focus({ preventScroll: true });
    asked.scrollIntoView({ block: asked.offsetHeight < innerHeight ? 'nearest' : 'start' });
  }
  // This hears of a swap after the dashboard's own script has focused the pane.
  document.addEventListener('htmx:afterSettle', (event) => {
    if (event.detail.target.id === 'pane') show();
  });
  document.addEventListener('DOMContentLoaded', show);
})();
