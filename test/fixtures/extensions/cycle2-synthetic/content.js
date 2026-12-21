// Synthetic content script (U10 injection check). It accepts only same-window messages and only read kinds, and it
// never forwards anything that could act on the page.
document.documentElement.setAttribute('data-dreidas-fixture', '1');
const READ_KINDS = ['ping', 'version', 'read_state'];
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const d = event.data;
  if (!d || d.dreidas !== 'request' || !d.env || d.env.v !== 1 || !READ_KINDS.includes(d.env.kind)) return;
  window.postMessage({ dreidas: 'reply', env: { v: 1, kind: d.env.kind, correlation_id: d.env.correlation_id, nonce: d.env.nonce, body: { injected: true } } }, window.location.origin);
});
