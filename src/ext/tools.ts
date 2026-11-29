import type { ToolResult } from '../shared/protocol';
import { cdp, cdpAttach, cdpEnabled } from './cdp';
import { api, isFirefox, sleep } from './env';
import { b64, bitmapOf, captureVisible, encodeJpeg, gifSave, gifStart, gifStop, type Rect } from './image';
import { input } from './input';
import { netIdle, netLines } from './net';
import { access, ensureAllowed } from './permissions';
import { agentTabs, ready, settings } from './state';
import { addToGroup, check, ungroup, cs, foreign, forgetTab, frame, getTab, groupOf, home, normUrl, others, own, owner, point, restored, shotMap, tabLine, target, waitLoad, type Args, type Pt, type Tab } from './tab';

export async function runTool(tool: string, a: Args, sid: string): Promise<ToolResult> {
  await ready;
  if (settings.paused) throw new Error('Paused by the user in the browser panel.');
  switch (tool) {
    case 'tabs':
      return tabsTool(a, sid);
    case 'nav':
      return navTool(a, sid);
    case 'read':
      return readTool(a, sid);
    case 'act':
      return actTool(a, sid);
    case 'shot':
      return shotTool(a, sid);
    case 'js':
      return jsTool(a, sid);
    case 'logs':
      return logsTool(a, sid);
    case 'gif':
      return gifTool(a, sid);
  }
  throw new Error(`Unknown tool ${tool}`);
}

async function tabsTool(a: Args, sid: string): Promise<ToolResult> {
  switch (a.a ?? 'list') {
    case 'list': {
      await restored;
      const g = groupOf(sid);
      const win = g.win != null && (await api.windows.get(g.win).catch(() => null)) ? g.win : undefined;
      const tabs = await api.tabs.query(a.all ? {} : win != null ? { windowId: win } : { lastFocusedWindow: true });
      const mark = (t: chrome.tabs.Tab) => {
        const o = t.id != null ? owner.get(t.id) : undefined;
        return (t.id === g.tab ? '>' : '') + (t.active ? '*' : '') + (o != null && o !== sid ? ` @${o}` : '');
      };
      const line = (t: chrome.tabs.Tab) => ((access(t.url) as { blocked?: string }).blocked ? `${t.id} (blocked site)` : tabLine(t, mark(t)));
      return { text: [`group ${sid}`, ...tabs.map(line)].join('\n') };
    }
    case 'new': {
      const url = a.url ? normUrl(a.url) : undefined;
      if (url) ensureAllowed(url);
      const h = await home(sid);
      const t = h.tab ? ((url ? await api.tabs.update(h.tab.id, { url }) : h.tab) as Tab) : ((await api.tabs.create({ url, active: true, windowId: h.win })) as Tab);
      await addToGroup(t.id, sid);
      own(t.id, sid, true);
      agentTabs.add(t.id);
      if (url) await waitLoad(t.id);
      return { text: tabLine(await api.tabs.get(t.id)) };
    }
    case 'select': {
      if (a.tab == null) throw new Error('select needs tab');
      await restored;
      check(a.tab, sid, a.force);
      const t = await api.tabs.update(a.tab, { active: true });
      if (t?.windowId != null && !others(sid)) await api.windows.update(t.windowId, { focused: true });
      own(a.tab, sid, true);
      return { text: tabLine(await api.tabs.get(a.tab)) };
    }
    case 'close': {
      await restored;
      const id = a.tab ?? (await getTab(a, sid)).id;
      check(id, sid, a.force);
      await ungroup(id);
      await api.tabs.remove(id);
      forgetTab(id);
      return { text: 'ok' };
    }
    case 'resize': {
      const t = await getTab(a, sid);
      await api.windows.update(t.windowId, { state: 'normal', width: a.w, height: a.h });
      return { text: 'ok' };
    }
  }
  throw new Error('a must be list|new|select|close|resize|group');
}

async function navTool(a: Args, sid: string): Promise<ToolResult> {
  const tab = await getTab(a, sid);
  const u = String(a.url ?? '');
  let url = '';
  if (u === 'back') await api.tabs.goBack(tab.id);
  else if (u === 'forward') await api.tabs.goForward(tab.id);
  else if (u === 'reload') await api.tabs.reload(tab.id);
  else {
    if (!u) throw new Error('nav needs url');
    url = normUrl(u);
    ensureAllowed(url);
    await api.tabs.update(tab.id, { url });
  }
  agentTabs.add(tab.id);
  await waitLoad(tab.id);
  const t = (await api.tabs.get(tab.id)) as Tab;
  const acc = access(t.url);
  if (!acc.ok && acc.blocked) throw new Error(`Landed on ${acc.blocked}, which is blocked by the user.`);
  if (!acc.ok) return { text: `${t.url} (browser page; cannot be read or controlled)` };
  await frame(t);
  const stayed = url && t.url === tab.url && hrefOf(url) !== tab.url ? `Browser did not navigate to ${url}; still on this page.\n` : '';
  return { text: stayed + (a.read ? await cs(t.id, { op: 'read', diff: true, sid }) : `${t.title} | ${t.url}`) };
}

function hrefOf(url: string) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

async function readTool(a: Args, sid: string): Promise<ToolResult> {
  const tab = await target(a, sid);
  return { text: await cs(tab.id, { op: 'read', mode: a.mode, q: a.q, ref: a.ref, max: a.max, offset: a.offset, diff: !a.fresh, sid }) };
}

/** Run several actions in one call; stop at the first failure. Only the last one reports page state. */
async function stepsTool(a: Args, sid: string): Promise<ToolResult> {
  const steps = a.steps as Args[];
  if (!steps.length || steps.length > 20) throw new Error('steps needs 1-20 actions');
  const tabArg = a.tab != null ? { tab: a.tab } : {};
  const out: string[] = [];
  for (const [i, st] of steps.entries()) {
    const last = i === steps.length - 1;
    try {
      const r = await actTool({ ...tabArg, ...st, steps: undefined, read: last ? a.read ?? st.read : false }, sid);
      out.push(last ? r.text! : `${i + 1} ${r.text}`.split('\n')[0]);
    } catch (e) {
      throw new Error(`${out.join('\n')}${out.length ? '\n' : ''}step ${i + 1} (${st.a}) failed: ${(e as Error).message}`);
    }
  }
  return { text: out.join('\n') };
}

async function actTool(a: Args, sid: string): Promise<ToolResult> {
  if (Array.isArray(a.steps)) return stepsTool(a, sid);
  const tab = await target(a, sid);
  const id = tab.id;
  let note = '';
  let mark: Pt | undefined;
  const t0 = Date.now();
  await cs(id, { op: 'mark', sid }).catch(() => {});
  const opened = watchNewTabs(id, sid);

  switch (a.a) {
    case 'click':
    case 'dblclick':
    case 'rclick':
    case 'hover': {
      const p = (mark = await point(id, a));
      const how = await input.mouse(id, a.a, p, a.ref);
      if (p.cover) note = ` (covered by ${p.cover}${how === 'cdp' ? '; the click likely hit it' : ''})`;
      break;
    }
    case 'type':
      if (a.text == null) throw new Error('type needs text');
      if (a.ref) await focus(id, a.ref, true);
      await input.text(id, String(a.text));
      break;
    case 'key':
      if (a.ref) await focus(id, a.ref);
      await input.keys(id, String(a.text ?? ''));
      break;
    case 'fill':
      note = ' ' + (await cs(id, { op: 'fill', fields: a.fields }));
      break;
    case 'scroll': {
      if (a.ref) {
        note = ' ' + (await cs(id, { op: 'scroll', ref: a.ref }));
        break;
      }
      const at = a.x != null ? await point(id, a) : null;
      const s = await cs<Pt & { dx: number; dy: number }>(id, { op: 'scrollStart', at, dx: a.dx, dy: a.dy });
      await input.wheel(id, s);
      note = ' ' + (await cs(id, { op: 'scrollEnd' }));
      break;
    }
    case 'drag': {
      if (!a.to) throw new Error('drag needs to (ref or "x,y")');
      const from = await point(id, a);
      const [tx, ty] = String(a.to).split(',').map(Number);
      const to = await point(id, Number.isFinite(ty) ? { x: tx, y: ty } : { ref: a.to });
      mark = to;
      const how = await cs(id, { op: 'drag', ref: a.ref, from, to });
      if (how === 'mouse') await input.drag(id, from, to);
      break;
    }
    case 'upload':
      note = ' ' + (await cs(id, { op: 'upload', ref: a.ref, files: a.files }));
      break;
    case 'wait':
      if (a.text) note = ' ' + (await cs(id, { op: 'wait', text: String(a.text), ms: a.ms }));
      else await sleep(Math.min(Number(a.ms) || 1000, 15_000));
      break;
    default:
      throw new Error(`Unknown a="${a.a}"`);
  }

  await sleep(100);
  await netIdle(id, t0, 3000);
  await waitLoad(id, 8000, 0);
  await frame(tab, mark);
  const t = await api.tabs.get(id);
  let text = 'ok' + note.trimEnd();
  for (const n of await opened()) text += `\nopened tab ${n}`;
  if (t.url !== tab.url) text += `\n→ ${t.title} | ${t.url}`;
  const acc = access(t.url);
  if (!acc.ok && a.read) throw new Error(acc.error);
  const seen = acc.ok ? await afterAct(id, sid, !!a.read) : null;
  const effects = [...(seen?.errors ?? []), ...(seen?.notes ?? [])];
  const failed = netLines(id, { n: 3, failed: true, since: t0 });
  if (failed) effects.push('failed requests:\n' + failed);
  if (effects.length) text += '\n' + effects.join('\n');
  if (seen?.page != null) text += '\n' + seen.page;
  return { text };
}

/** Tabs opened by this tab (target=_blank, window.open) while an action runs. Call the result to stop watching. */
function watchNewTabs(opener: number, sid: string) {
  const ids: number[] = [];
  const on = (t: chrome.tabs.Tab) => {
    if (t.id != null && t.id !== opener && (t.openerTabId === opener || (isFirefox && t.openerTabId == null))) ids.push(t.id);
  };
  api.tabs.onCreated.addListener(on);
  setTimeout(() => api.tabs.onCreated.removeListener(on), 60_000); // in case the action throws
  return async () => {
    await sleep(300); // popups can land just after the action returns
    api.tabs.onCreated.removeListener(on);
    const lines: string[] = [];
    for (const tid of ids) {
      const t = await api.tabs.get(tid).catch(() => null);
      if (!t || foreign(tid, sid)) continue;
      agentTabs.add(tid);
      own(tid, sid, false);
      await addToGroup(tid, sid);
      lines.push(tabLine(t));
    }
    return lines;
  };
}

type After = { errors: string[]; notes: string[]; page?: string };

async function afterAct(id: number, sid: string, read: boolean): Promise<After | null> {
  const ask = () => cs<After>(id, { op: 'after', sid, read });
  try {
    return await ask();
  } catch {
    await waitLoad(id, 8000);
    return read ? ask() : ask().catch(() => null);
  }
}

/** Inputs take programmatic focus; rich editors need a real click to place the caret. */
async function focus(tabId: number, ref: string, text = false) {
  const r = await cs<{ click?: Pt }>(tabId, { op: 'focus', ref, text });
  if (r?.click) await input.mouse(tabId, 'click', r.click, ref);
}

async function shotTool(a: Args, sid: string): Promise<ToolResult> {
  const tab = await target(a, sid);
  const id = tab.id;
  if (!tab.active) {
    await api.tabs.update(id, { active: true });
    await sleep(250);
  }
  const vp = await cs<{ w: number; h: number; sx: number; sy: number; sw: number; sh: number; rect?: Rect }>(id, {
    op: 'viewport',
    ref: a.ref,
  });

  let bmp: ImageBitmap;
  // Origin of the bitmap in document CSS px, and its width in CSS px.
  let base: { x: number; y: number; w: number };
  const maxW = Math.min(Number(a.w) || (a.ref || a.region ? 768 : 512), 2000);
  const MAX_PX = 1.6e6;
  let tile = '';
  if (a.full) {
    const W = vp.sw;
    const outW = Math.min(maxW, W);
    const tileH = Math.floor(Math.min(MAX_PX / outW, 1568) * (W / outW));
    const y0 = Math.max(0, Math.min(Math.round(Number(a.offset) || 0), Math.max(0, vp.sh - 1)));
    const H = Math.min(vp.sh - y0, tileH);
    const y1 = y0 + H;
    tile = ` page y ${y0}-${y1} of ${vp.sh}` + (y1 < vp.sh ? `; next: shot full=true offset=${y1}` : '');
    let url: string;
    if (isFirefox) {
      url = await (api.tabs as any).captureTab(id, { format: 'jpeg', quality: 80, rect: { x: 0, y: y0, width: W, height: H }, scale: 1 });
    } else if (cdpEnabled()) {
      const r = await cdp<{ data: string }>(id, 'Page.captureScreenshot', {
        format: 'jpeg',
        quality: 80,
        captureBeyondViewport: true,
        clip: { x: 0, y: y0, width: W, height: H, scale: 1 },
      });
      url = 'data:image/jpeg;base64,' + r.data;
    } else throw new Error('Full-page shots need the debugger option enabled in the panel.');
    bmp = await bitmapOf(url);
    base = { x: 0, y: y0, w: W };
  } else {
    const viaCdp = () => {
      let t: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        cdp<{ data: string }>(id, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 }).then((r) => 'data:image/jpeg;base64,' + r.data),
        new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error('Window is minimized or hidden; restore it to take a shot.')), 8000))),
      ]).finally(() => clearTimeout(t));
    };
    const canCdp = !isFirefox && cdpEnabled();
    const min = (await api.windows.get(tab.windowId).catch(() => null))?.state === 'minimized';
    const capture = () =>
      captureVisible(tab.windowId).catch((e) => {
        if (!canCdp) throw e;
        return viaCdp();
      });
    let url: string;
    if (min) {
      await api.windows.update(tab.windowId, { state: 'normal', focused: false });
      await sleep(400);
      url = await capture().finally(() => api.windows.update(tab.windowId, { state: 'minimized' }).catch(() => {}));
    } else url = await capture();
    bmp = await bitmapOf(url);
    base = { x: vp.sx, y: vp.sy, w: vp.w };
  }
  await cs(id, { op: 'glow' }).catch(() => {});

  const k = bmp.width / base.w; // bitmap px per CSS px
  // Crop in CSS px relative to the bitmap origin.
  let crop: Rect = { x: 0, y: 0, w: bmp.width / k, h: bmp.height / k };
  if (vp.rect) {
    const pad = 8;
    const r = vp.rect;
    const ox = a.full ? vp.sx : 0;
    const oy = a.full ? vp.sy - base.y : 0;
    crop = { x: r.x + ox - pad, y: r.y + oy - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
  } else if (Array.isArray(a.region) && a.region.length === 4) {
    const [rx, ry, rw, rh] = a.region.map(Number);
    const m = shotMap.get(id) ?? { ox: base.x, oy: base.y, k: 1 };
    crop = { x: m.ox + rx * m.k - base.x, y: m.oy + ry * m.k - base.y, w: rw * m.k, h: rh * m.k };
  }
  crop.x = Math.max(0, crop.x);
  crop.y = Math.max(0, crop.y);
  crop.w = Math.min(crop.w, bmp.width / k - crop.x);
  crop.h = Math.min(crop.h, bmp.height / k - crop.y);
  if (crop.w < 1 || crop.h < 1) throw new Error('Region is outside the captured area');

  let outW = Math.max(1, Math.round(Math.min(maxW, crop.w * k)));
  let outH = Math.max(1, Math.round((outW * crop.h) / crop.w));
  if (outW * outH > MAX_PX) {
    const f = Math.sqrt(MAX_PX / (outW * outH));
    outW = Math.round(outW * f);
    outH = Math.round(outH * f);
  }
  const data = await encodeJpeg(bmp, { x: crop.x * k, y: crop.y * k, w: crop.w * k, h: crop.h * k }, outW, outH).finally(() => bmp.close());
  shotMap.set(id, { ox: base.x + crop.x, oy: base.y + crop.y, k: crop.w / outW });
  return { image: { data, mime: 'image/jpeg' }, text: `${outW}x${outH}${tile}` };
}

async function jsTool(a: Args, sid: string): Promise<ToolResult> {
  if (a.kind && !a.code) return logsTool(a, sid);
  const tab = await target(a, sid);
  const code = String(a.code ?? '');
  if (!code) throw new Error('js needs code or kind');
  const fmt = (v: unknown) => {
    const s = typeof v === 'string' ? v : v === undefined ? 'undefined' : JSON.stringify(v) ?? String(v);
    return s.length > 2000 ? s.slice(0, 2000) + `…(${s.length} chars)` : s;
  };

  // Runtime.evaluate is immune to page CSP and supports top-level await.
  if (cdpEnabled() && (await cdpAttach(tab.id).then(() => true, () => false))) {
    const r: any = await cdp(tab.id, 'Runtime.evaluate', {
      expression: code,
      awaitPromise: true,
      returnByValue: true,
      replMode: true,
      userGesture: true,
      timeout: 15_000,
    });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text);
    const res = r.result ?? {};
    return { text: fmt('value' in res ? res.value : res.description ?? res.type) };
  }

  const [res] = await api.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    args: [code],
    func: async (src: string) => {
      const ser = (v: unknown) => {
        if (v instanceof Element) return `<${v.tagName.toLowerCase()}>`;
        try {
          return JSON.parse(JSON.stringify(v) ?? 'null') ?? (v === undefined ? undefined : String(v));
        } catch {
          return String(v);
        }
      };
      try {
        let v: unknown;
        try {
          v = (0, eval)(src);
        } catch (e) {
          if (!(e instanceof SyntaxError) || !/await/.test(src)) throw e;
          v = (0, eval)(`(async()=>{${src}\n})()`);
        }
        return { ok: true, v: ser(await v) };
      } catch (e) {
        const m = String(e);
        return { ok: false, v: /EvalError|unsafe-eval|Content Security/i.test(m) ? 'Page CSP blocks eval: ' + m : m };
      }
    },
  } as any);
  const out = res?.result as { ok: boolean; v: unknown } | undefined;
  if (!out) throw new Error('Script did not run');
  if (!out.ok) throw new Error(String(out.v));
  return { text: fmt(out.v) };
}

async function logsTool(a: Args, sid: string): Promise<ToolResult> {
  const tab = await target(a, sid);
  const kind = a.kind ?? 'console';
  const n = Math.min(Number(a.n) || (kind === 'network' ? 15 : 30), 300);
  if (kind === 'network') return { text: netLines(tab.id, { q: a.q, n, all: a.all, clear: a.clear }) || 'none' };
  const lines: string = await cs(tab.id, { op: 'logs', kind, q: a.q, n, clear: a.clear });
  if (kind !== 'errors') return { text: lines || 'none' };
  const failed = netLines(tab.id, { q: a.q, n, failed: true });
  return { text: [lines, failed && 'failed requests:\n' + failed].filter(Boolean).join('\n') || 'none' };
}

async function gifTool(a: Args, sid: string): Promise<ToolResult> {
  const tab = await target(a, sid);
  switch (a.a) {
    case 'start':
      gifStart(tab.id);
      await frame(tab);
      return { text: 'recording' };
    case 'stop':
      return { text: `stopped, ${gifStop(tab.id)} frames` };
    case 'save': {
      const { bytes, n } = gifSave(tab.id);
      return { file: { data: b64(bytes), ext: 'gif' }, text: `${n} frames` };
    }
  }
  throw new Error('a must be start|stop|save');
}
