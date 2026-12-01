// Node-inspector driver: evaluate expressions in the live Terrarium main process.
// Usage: node inspector.mjs '<expression>'
const wsUrl = process.argv[2] || null;
const expr = process.argv[3];
if (!wsUrl || !expr) { console.error('usage: node inspector.mjs <wsUrl> <expr>'); process.exit(1); }
const ws = new WebSocket(wsUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
ws.onopen = () => {
  const mid = ++id;
  pending.set(mid, (m) => {
    const r = m.result;
    if (r.exceptionDetails) console.log('EXCEPTION:', JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails).slice(0, 500));
    else console.log(typeof r.result.value === 'object' ? JSON.stringify(r.result.value) : String(r.result.value));
    process.exit(0);
  });
  ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
};
setTimeout(() => { console.log('TIMEOUT'); process.exit(2); }, 8000);
