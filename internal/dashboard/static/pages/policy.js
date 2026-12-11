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
  // A key page's fix link opens the form at one field, which takes the focus.
  function focusAsked() {
    const field = document.querySelector('.pane-body [data-focus-field]');
    if (!field) return;
    field.removeAttribute('data-focus-field');
    field.focus();
    field.scrollIntoView({ block: 'center' });
  }
  // After the pane's own focus, which kman.js gives it first.
  document.addEventListener('htmx:afterSettle', focusAsked);
  // A suggested network is added to the list. Nothing is sent.
  document.addEventListener('click', (event) => {
    const add = event.target.closest?.('[data-add-network]');
    const list = add?.closest('form')?.querySelector('[name="cidrs"]');
    if (!list) return;
    const listed = list.value.split(/[\s,]+/).filter(Boolean);
    if (!listed.includes(add.dataset.addNetwork)) list.value = [...listed, add.dataset.addNetwork].join('\n');
    add.disabled = true;
    add.firstChild.textContent = 'Added';
  });
  document.addEventListener('DOMContentLoaded', () => {
    focusAsked();
    compare();
    // The pane and the updates arrive by swaps. This runs before they are painted.
    new MutationObserver(compare).observe(document.body, { childList: true, subtree: true });
  });
})();
