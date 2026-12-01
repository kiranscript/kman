// Connecting a provider: choosing one fills in its name and base URL, the field
// to correct or fill in has the focus, and times of day are the operator's own.
'use strict';
(() => {
  // What a choice filled in is replaced by the next one; what was typed stays.
  function fill(select) {
    const chosen = select.selectedOptions[0];
    for (const [field, from] of [['name', 'name'], ['base_url', 'url']]) {
      const input = select.form.elements[field];
      const filled = [...select.options].map((option) => option.dataset[from]);
      if (!input.value || filled.includes(input.value)) input.value = chosen.dataset[from] ?? '';
    }
    select.form.querySelector('[data-custom]').hidden = select.value !== 'custom';
  }
  document.addEventListener('change', (event) => {
    if (event.target.matches?.('select[data-provider]')) fill(event.target);
  });

  // The key's field takes the focus as its step opens: it is what to do next.
  // This hears of a swap after the dashboard's own script has focused the pane.
  document.addEventListener('htmx:afterSettle', (event) => {
    if (event.detail.target.id !== 'pane' || document.querySelector('.pane-body .refusal')) return;
    document.querySelector('.pane-body #credential-secret')?.focus();
  });

  function localTimes() {
    const today = new Date().toDateString();
    for (const time of document.querySelectorAll('time[data-clock]:not([data-clocked])')) {
      const at = new Date(time.getAttribute('datetime'));
      time.textContent = at.toDateString() === today ? at.toLocaleTimeString() : at.toLocaleString();
      time.title = at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' });
      time.dataset.clocked = '';
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    localTimes();
    // Times arrive by swaps and live updates. This runs before they are painted.
    new MutationObserver(localTimes).observe(document.body, { childList: true, subtree: true });
  });
})();
