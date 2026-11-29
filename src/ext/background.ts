import { HOST_NAME, type Msg } from '../shared/protocol';
import { detachAll } from './cdp';
import { api, browserName, clip } from './env';
import './net';
import { agentTabs, conn, logActivity, ready, saveSettings, settings, snapshot, broadcast, type Settings } from './state';
import { forgetTab, forgetWindow, release, restored } from './tab';
import { runTool } from './tools';

// ---------- connection to the bridge: native messaging first, WebSocket as fallback

let port: chrome.runtime.Port | null = null;
let ws: WebSocket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let backoff = 1000;

function setConn(patch: Partial<typeof conn>) {
  Object.assign(conn, patch);
  broadcast();
}

function send(m: Msg) {
  if (port) port.postMessage(m);
  else if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function connect() {
  if (port || ws) return;
  clearTimeout(retryTimer);
  if (settings.transport === 'ws') connectWs();
  else connectNative();
}

function reconnect() {
  port?.disconnect();
  ws?.close();
  port = null;
  ws = null;
  backoff = 1000;
  setConn({ via: '', up: false, err: '' });
  connect();
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, 10_000);
}

function connectNative() {
  let p: chrome.runtime.Port;
  try {
    p = api.runtime.connectNative(HOST_NAME);
  } catch (e) {
    return nativeFailed(String(e));
  }
  port = p;
  setConn({ via: 'native', up: false, err: '' });
  const chunks = new Map<number, string[]>();
  p.onMessage.addListener((m: Msg) => {
    if (m.t === 'link') {
      if (m.up) backoff = 1000;
      setConn({ up: m.up, err: m.up ? '' : 'hub reconnecting' });
    } else if (m.t === 'chunk') {
      const parts = chunks.get(m.id) ?? [];
      chunks.set(m.id, parts);
      parts.push(m.data);
      if (parts.length < m.n) return;
      chunks.delete(m.id);
      try {
        onMessage(JSON.parse(parts.join('')));
      } catch {
        send({ t: 'res', id: m.id, ok: false, error: 'Message from the bridge arrived corrupted; retry the call.' });
      }
    } else onMessage(m);
  });
  p.onDisconnect.addListener(() => {
    const err = (p as any).error?.message ?? api.runtime.lastError?.message ?? 'native host exited';
    port = null;
    nativeFailed(err);
  });
  p.postMessage({ t: 'hello', name: browserName });
}

function nativeFailed(err: string) {
  setConn({ via: '', up: false, err });
  if (settings.transport === 'auto' && settings.token) connectWs();
  else scheduleRetry();
}

function connectWs() {
  if (!settings.token) {
    setConn({ via: '', up: false, err: 'WebSocket transport needs the token (aeye token)' });
    return scheduleRetry();
  }
  const q = new URLSearchParams({ token: settings.token, role: 'browser', name: browserName });
  const s = new WebSocket(`ws://127.0.0.1:${settings.port}/?${q}`);
  ws = s;
  s.onopen = () => {
    backoff = 1000;
    setConn({ via: 'ws', up: true, err: '' });
  };
  s.onmessage = (e) => {
    try {
      onMessage(JSON.parse(String(e.data)));
    } catch {
      /* ignore */
    }
  };
  s.onclose = () => {
    if (ws !== s) return;
    ws = null;
    setConn({ via: '', up: false, err: conn.err || 'no hub; start an agent with the MCP server' });
    scheduleRetry();
  };
  s.onerror = () => setConn({ err: 'no hub on port ' + settings.port });
}

function onMessage(m: Msg) {
  if (m.t === 'ping') return send({ t: 'pong' });
  if (m.t === 'release') return void restored.then(() => release(m.sid));
  if (m.t === 'call') void queued(m.sid ?? 'default', () => handleCall(m));
}

const lanes = new Map<string, Promise<void>>();
const LANE_TIMEOUT = 150_000;

function queued(sid: string, run: () => Promise<void>) {
  const step = () => {
    let t: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([run(), new Promise<void>((r) => (t = setTimeout(r, LANE_TIMEOUT)))]).finally(() => clearTimeout(t));
  };
  const next = (lanes.get(sid) ?? Promise.resolve()).then(step, step);
  lanes.set(sid, next);
  return next.finally(() => {
    if (lanes.get(sid) === next) lanes.delete(sid);
  });
}

async function handleCall(m: Extract<Msg, { t: 'call' }>) {
  const t0 = Date.now();
  const info = clip(
    Object.entries(m.args ?? {})
      .filter(([k]) => k !== 'files')
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' '),
    80,
  );
  try {
    const result = await runTool(m.tool, m.args ?? {}, m.sid ?? 'default');
    send({ t: 'res', id: m.id, ok: true, result });
    logActivity({ t: t0, tool: m.tool, info, ok: true, ms: Date.now() - t0 });
  } catch (e) {
    const error = (e as Error)?.message ?? String(e);
    send({ t: 'res', id: m.id, ok: false, error });
    logActivity({ t: t0, tool: m.tool, info: info + ' → ' + error, ok: false, ms: Date.now() - t0 });
  }
}

// ---------- messages from panel and content scripts

function cleanPatch(p: Record<string, unknown>): Partial<Settings> {
  const ok: Partial<Settings> = {};
  if (p.transport === 'auto' || p.transport === 'native' || p.transport === 'ws') ok.transport = p.transport;
  if (Number.isInteger(p.port) && (p.port as number) > 0 && (p.port as number) < 65536) ok.port = p.port as number;
  if (typeof p.token === 'string') ok.token = p.token;
  if (Array.isArray(p.blocked)) ok.blocked = p.blocked.filter((x): x is string => typeof x === 'string');
  if (typeof p.paused === 'boolean') ok.paused = p.paused;
  if (typeof p.debugger === 'boolean') ok.debugger = p.debugger;
  return ok;
}

api.runtime.onMessage.addListener((m: any, sender, reply) => {
  if (m?.t !== 'isAgent' && !sender.url?.startsWith(api.runtime.getURL(''))) return false;
  switch (m?.t) {
    case 'getState':
      ready.then(() => reply(snapshot()));
      return true;
    case 'setSettings':
      ready.then(async () => {
        const patch = cleanPatch(m.patch ?? {});
        const relink = ['transport', 'port', 'token'].some((k) => k in patch);
        await saveSettings(patch);
        if (patch.paused || patch.debugger === false) await detachAll();
        if (relink) reconnect();
        reply(snapshot());
      });
      return true;
    case 'reconnect':
      reconnect();
      return false;
    case 'isAgent':
      reply(sender.tab?.id != null && agentTabs.has(sender.tab.id));
      return false;
  }
  return false;
});

api.tabs.onRemoved.addListener((id) => {
  agentTabs.delete(id);
  void restored.then(() => forgetTab(id));
});
api.windows.onRemoved.addListener((id) => void restored.then(() => forgetWindow(id)));

// Wake periodically so a sleeping service worker reconnects.
api.alarms.create('aeye-keepalive', { periodInMinutes: 0.5 });
api.alarms.onAlarm.addListener(() => ready.then(connect));
api.runtime.onStartup.addListener(() => ready.then(connect));
api.runtime.onInstalled.addListener(() => ready.then(connect));
ready.then(connect);
