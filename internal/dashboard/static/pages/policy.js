// A key's policy form says when the key changed since the form was filled: the
// live update beside it carries how the key stands, which is compared with what
// the form started from. The form itself is never touched.
'use strict';
(() => {
  function compare() {
    const now = document.querySelector('.pane-body [data-edit-now]');
    if (!now) return;
    const base = document.querySelector('.pane-body [data-edit-base]')?.dataset.editBase;
    const differs = base !== undefined && now.dataset.editNow !== base;
    for (const [part, shown] of [['[data-edit-differs]', differs], ['[data-edit-same]', !differs]]) {
      const element = now.querySelector(part);
      if (element.hidden === shown) element.hidden = !shown;
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    compare();
    // The pane and the updates arrive by swaps. This runs before they are painted.
    new MutationObserver(compare).observe(document.body, { childList: true, subtree: true });
  });
})();
