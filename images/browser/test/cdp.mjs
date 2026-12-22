// A dependency-free CDP client for the smoke test (Node 24's global WebSocket).
// Usage: node cdp.mjs <port> <token> load <url> | close
// The forwarder serves TLS with a certificate made at its start: smoke.sh runs this on loopback with
// NODE_TLS_REJECT_UNAUTHORIZED=0 (its curl checks verify that certificate).
// "load" prints "loaded" once a new tab has loaded the URL; "close" sends Browser.close.
const [port, token, cmd, url] = process.argv.slice(2);
if (!port || !token || !["load", "close"].includes(cmd)) {
  console.error("usage: cdp.mjs <port> <token> load <url> | close");
  process.exit(2);
}
const auth = { Authorization: `Bearer ${token}` };

const res = await fetch(`https://127.0.0.1:${port}/json/version`, { headers: auth });
if (!res.ok) throw new Error(`/json/version: ${res.status}`);
const { webSocketDebuggerUrl } = await res.json();
const wsUrl = new URL(webSocketDebuggerUrl);
wsUrl.protocol = "wss:";
wsUrl.hostname = "127.0.0.1";
wsUrl.port = port;

// Node's WebSocket (undici) accepts a headers option.
const ws = new WebSocket(wsUrl.href, { headers: auth });
let id = 0;
const pending = new Map();
const listeners = [];
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("websocket error"));
});
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  } else for (const l of listeners) l(msg);
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });

const timer = setTimeout(() => {
  console.error("timeout");
  process.exit(1);
}, 20000);

if (cmd === "close") {
  // Chromium may drop the socket before it answers.
  await send("Browser.close").catch(() => {});
  clearTimeout(timer);
  console.log("closed");
  process.exit(0);
}

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Page.enable", {}, sessionId);
const loaded = new Promise((resolve) =>
  listeners.push(
    (m) => m.sessionId === sessionId && m.method === "Page.loadEventFired" && resolve(),
  ),
);
await send("Page.navigate", { url }, sessionId);
await loaded;
clearTimeout(timer);
console.log("loaded");
process.exit(0);
