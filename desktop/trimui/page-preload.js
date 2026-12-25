// Extra preload for the app page on the TrimUI build.
const { contextBridge, ipcRenderer } = require('electron');

// confirm()/alert() would open a GTK window, which cannot exist without a
// display server. The shell draws them instead; both stay synchronous.
contextBridge.executeInMainWorld({
  func: (ask) => {
    window.confirm = (message) => ask('confirm', String(message ?? ''));
    window.alert = (message) => { ask('alert', String(message ?? '')); };
  },
  args: [(kind, message) => ipcRenderer.sendSync('trimui:ask', kind, message)],
});

// A native <select> list is a popup window, which offscreen rendering paints as
// an empty box. The shell shows the options and the choice is applied here.
function openSelect(event) {
  const select = event.target instanceof Element ? event.target.closest('select') : null;
  if (!select || select.disabled) return;
  if (event.type === 'mousedown' && event.button !== 0) return;
  if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  event.stopPropagation();
  select.focus();
  const options = [...select.options].filter((o) => !o.disabled && !o.hidden);
  const labels = options.map((o) => o.label || o.text);
  void ipcRenderer.invoke('trimui:choose', labels, options.indexOf(select.selectedOptions[0])).then((index) => {
    const option = options[index];
    if (!option || option.selected || !select.isConnected) return;
    select.value = option.value;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
window.addEventListener('mousedown', openSelect, true);
window.addEventListener('keydown', openSelect, true);

const TEXT = /^(text|search|number|email|url|tel|password|)$/;
const editable = (el) =>
  !!el && !el.disabled && !el.readOnly &&
  (el.tagName === 'TEXTAREA' || el.isContentEditable ||
    (el.tagName === 'INPUT' && TEXT.test(el.getAttribute('type') || '')));

// Clicking a text field brings up the on-screen keyboard, away from the field.
window.addEventListener('click', (event) => {
  const el = document.activeElement;
  if (!event.isTrusted || !editable(el) || !el.contains(event.target)) return;
  const rect = el.getBoundingClientRect();
  ipcRenderer.send('trimui:edit', (rect.top + rect.height / 2) / window.innerHeight);
}, true);
