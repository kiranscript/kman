// An action's confirmation takes the focus as it opens, so that a keyboard and a
// screen reader go on from it, and is brought into sight.
'use strict';
(() => {
  function show() {
    const confirmation = document.querySelector('.pane-body [data-confirm]');
    if (!confirmation) return;
    confirmation.focus({ preventScroll: true });
    confirmation.scrollIntoView({ block: confirmation.offsetHeight < innerHeight ? 'nearest' : 'start' });
  }
  // This hears of a swap after the dashboard's own script has focused the pane.
  document.addEventListener('htmx:afterSettle', (event) => {
    if (event.detail.target.id === 'pane') show();
  });
  document.addEventListener('DOMContentLoaded', show);
})();
