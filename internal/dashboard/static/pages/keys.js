// The key list's search and filters work on the rows the page already has, and
// ask the server for nothing. A live update that brings or changes a row is
// filtered as it arrives.
'use strict';
(() => {
  const control = (name) => document.querySelector('[data-filter-' + name + ']');

  function apply() {
    const search = control('search');
    if (!search) return;
    const words = search.value.trim().toLowerCase();
    const state = control('state').value;
    const risk = control('risk').checked;
    const rows = [...document.querySelectorAll('[data-live-list="keys"] > li')];
    let shown = 0;
    for (const row of rows) {
      const marks = row.querySelector('.key-tags');
      const name = row.querySelector('.row-title')?.textContent.toLowerCase() ?? '';
      const match = (!words || name.includes(words) || row.dataset.row.toLowerCase().includes(words)) &&
        (!state || marks?.dataset.keyState === state) &&
        (!risk || marks?.hasAttribute('data-key-risk'));
      row.toggleAttribute('data-filtered', !match);
      if (match) shown++;
    }
    const filtering = Boolean(words || state || risk);
    const count = control('count');
    const said = filtering && shown ? `${shown} of ${rows.length} ${rows.length === 1 ? 'key' : 'keys'}` : '';
    if (count.textContent !== said) count.textContent = said;
    control('none').hidden = !(filtering && rows.length && !shown);
  }

  for (const name of ['input', 'change']) {
    document.addEventListener(name, (event) => {
      if (event.target.closest?.('[data-key-filters]')) apply();
    });
  }
  document.addEventListener('click', (event) => {
    if (!event.target.closest('[data-filter-clear]')) return;
    control('search').value = '';
    control('state').value = '';
    control('risk').checked = false;
    apply();
    control('search').focus();
  });
  // A form that was not accepted gives the focus to the first field to correct,
  // unless the page says why above it, which is read first. This hears of the
  // swap after the dashboard's own script has focused the pane.
  document.addEventListener('htmx:afterSettle', (event) => {
    if (event.detail.target.id !== 'pane' || document.querySelector('.pane-body .refusal')) return;
    document.querySelector('.pane-body .key-form [aria-invalid="true"]')?.focus();
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    // Rows arrive by swaps and live updates. This runs before they are painted.
    new MutationObserver(apply).observe(document.body, { childList: true, subtree: true });
  });
})();
