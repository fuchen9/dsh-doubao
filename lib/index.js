/**
 * dsh-doubao — host half.
 *
 * Owns a dedicated Edge instance (its own --user-data-dir, so Doubao's login
 * cookies survive restarts), drives it over CDP, streams the page into the
 * right-side panel, forwards the panel's mouse/keyboard input, and downloads
 * generated images to disk so the agent can read them.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";

export const name = "dsh-doubao";

// `tools` must be declared: cordis refuses to expose it otherwise. The HTTP
// server only exists on the web surface, so it stays optional.
export const inject = ["tools"];

// ---------------------------------------------------------------- constants

const PLUGIN = "dsh-doubao";
const CDP_PORT = Number(process.env.DSH_DOUBAO_CDP_PORT || 9333);
const PROFILE_DIR = process.env.DSH_DOUBAO_PROFILE || join(homedir(), ".dsh", "doubao-browser", "profile");
const IMAGE_DIR = process.env.DSH_DOUBAO_IMAGES || join(homedir(), ".dsh", "doubao-browser", "images");
const HOME_URL = process.env.DSH_DOUBAO_URL || "https://www.doubao.com/chat/";
const OFFSCREEN_WINDOW = process.env.DSH_DOUBAO_WINDOW !== "visible";
const TOOL_TIMEOUT_MS = 420_000;

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LOG_FILE = join(homedir(), ".dsh", "doubao-browser", "plugin.log");

function log(...args) {
  const line = `${new Date().toISOString()} ${args
    .map((a) => (a instanceof Error ? a.message : typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")}`;
  try {
    console.log(`[${PLUGIN}]`, line);
  } catch {}
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    const st = existsSync(LOG_FILE) ? statSync(LOG_FILE) : null;
    if (st && st.size > 512 * 1024) writeFileSync(LOG_FILE, "");
    appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}

// ------------------------------------------------------------------- CDP io

async function cdpJson(route, timeoutMs = 2500) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}${route}`, { signal: ctl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function cdpCreateTarget(url) {
  // /json/new is PUT-only on modern Chromium.
  try {
    const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    if (res.ok) return await res.json();
  } catch {}
  return cdpJson(`/json/new?${encodeURIComponent(url)}`, 6000);
}

class CdpConn {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", () => rej(new Error("cdp socket error")), { once: true });
      this.ws.addEventListener("close", () => {
        this.closed = true;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("cdp connection closed"));
        }
        this.pending.clear();
      });
    });
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || `cdp error ${msg.error.code}`));
        else p.resolve(msg.result || {});
        return;
      }
      if (!msg.method) return;
      const list = this.handlers.get(msg.method);
      if (!list) return;
      for (const fn of list) {
        try {
          fn(msg.params || {});
        } catch {}
      }
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  async send(method, params = {}, timeoutMs = 20_000) {
    await this.ready;
    if (this.closed) throw new Error("cdp connection closed");
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`cdp timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (v) => {
          clearTimeout(timer);
          res(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression, timeoutMs = 20_000) {
    const r = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    );
    if (r?.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "eval error";
      throw new Error(String(d).split("\n")[0]);
    }
    return r?.result?.value;
  }

  close() {
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

// ------------------------------------------------------------ browser state

const state = {
  conn: null, // CdpConn to the Doubao page
  wsUrl: null,
  connecting: null, // in-flight conn() promise, so concurrent callers share one CDP session
  launching: null,
  frame: null, // { data, vw, vh, at }
  caster: false,
  subscribers: new Set(), // SSE response objects
  images: [], // { url, path, w, h, at }
  netImages: [], // urls seen as image responses
  status: { browser: false, page: null, title: "", loggedIn: false, vw: 0, vh: 0, error: null },
  viewport: { width: Number(process.env.DSH_DOUBAO_VW || 900), height: Number(process.env.DSH_DOUBAO_VH || 760) },
};

function broadcast(event, payload) {
  const body = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of state.subscribers) {
    try {
      res.write(body);
    } catch {}
  }
}

function pushStatus(patch) {
  state.status = { ...state.status, ...patch };
  broadcast("status", state.status);
}

// Screencast only emits on repaint, so a still page can look frozen. This pump
// takes a cheap screenshot whenever the panel is watching and nothing arrived.
let framePump = null;
let lastStatusAt = 0;
function ensureFramePump() {
  if (framePump) return;
  framePump = setInterval(async () => {
    try {
      if (!state.subscribers.size) return;
      // Keep the panel header honest (page title / login state / URL).
      if (Date.now() - lastStatusAt > 5_000) {
        lastStatusAt = Date.now();
        refreshStatus().catch(() => {});
      }
      const c = state.conn;
      if (!c || c.closed) return;
      if (Date.now() - (state.frame?.at || 0) < 450) return;
      const r = await c.send(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 66, captureBeyondViewport: false, optimizeForSpeed: true },
        9000,
      );
      if (!r?.data) return;
      const frame = {
        data: r.data,
        vw: state.status.vw || state.viewport.width,
        vh: state.status.vh || state.viewport.height,
        at: Date.now(),
      };
      state.frame = frame;
      broadcast("frame", frame);
    } catch {}
  }, 650);
  if (typeof framePump.unref === "function") framePump.unref();
}

async function primeFrame() {
  const c = state.conn;
  if (!c || c.closed) return;
  try {
    const r = await c.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 66, captureBeyondViewport: false, optimizeForSpeed: true },
      9000,
    );
    if (!r?.data) return;
    const frame = {
      data: r.data,
      vw: state.status.vw || state.viewport.width,
      vh: state.status.vh || state.viewport.height,
      at: Date.now(),
    };
    state.frame = frame;
    broadcast("frame", frame);
  } catch (err) {
    log("primeFrame failed", err?.message);
  }
}

function edgePath() {
  for (const p of EDGE_CANDIDATES) if (existsSync(p)) return p;
  return null;
}

async function cdpAlive() {
  return Boolean(await cdpJson("/json/version"));
}

async function killOurEdge() {
  // Only processes started with OUR --user-data-dir; never the user's browser.
  const cmd =
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' or Name='chrome.exe'\" | " +
    `Where-Object { $_.CommandLine -like '*${PROFILE_DIR.replace(/\\/g, "\\\\").replace(/'/g, "''")}*' } | ` +
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  await new Promise((done) => {
    execFile("powershell.exe", ["-NoProfile", "-Command", cmd], () => done(), { timeout: 20_000 });
  });
}

async function launchBrowser({ killFirst = false } = {}) {
  if (await cdpAlive()) return { ok: true, reused: true };
  if (state.launching) return state.launching;
  state.launching = (async () => {
    const exe = edgePath();
    if (!exe) throw new Error("未找到 Edge/Chrome 可执行文件");
    mkdirSync(PROFILE_DIR, { recursive: true });
    if (killFirst) await killOurEdge();
    const args = [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=DeviceBoundSessions,CalculateNativeWinOcclusion",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
      `--window-size=${state.viewport.width},${state.viewport.height}`,
      OFFSCREEN_WINDOW ? "--window-position=-32000,-32000" : "--window-position=120,60",
      "--new-window",
      HOME_URL,
    ];
    const child = spawn(exe, args, { detached: true, stdio: "ignore" });
    child.unref();
    for (let i = 0; i < 80; i++) {
      if (await cdpAlive()) return { ok: true, launched: true, exe };
      await sleep(250);
    }
    throw new Error(`Edge 已启动但 CDP 端口 ${CDP_PORT} 未就绪`);
  })();
  try {
    return await state.launching;
  } finally {
    state.launching = null;
  }
}

async function findPage() {
  const targets = await cdpJson("/json/list", 4000);
  if (!Array.isArray(targets)) return null;
  const pages = targets.filter((t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string");
  return (
    pages.find((t) => /doubao\.com/.test(t.url || "")) ??
    pages.find((t) => !/^(edge|chrome|about|devtools):/i.test(t.url || "")) ??
    pages[0] ??
    null
  );
}

async function ensurePage() {
  let page = await findPage();
  if (!page) page = await cdpCreateTarget(HOME_URL);
  if (!page?.webSocketDebuggerUrl) throw new Error("拿不到页面调试地址");
  return page;
}

// Edge always adds a fresh-tab page next to the URL we ask for; drop the extras
// so the profile stays clean (and the process list does not grow every launch).
async function pruneExtraTabs() {
  const targets = await cdpJson("/json/list", 3000).catch(() => null);
  if (!Array.isArray(targets)) return;
  const pages = targets.filter((t) => t.type === "page" && typeof t.id === "string");
  const keep = pages.find((t) => /doubao\.com/.test(t.url || "")) || pages[0];
  for (const t of pages) {
    if (!keep || t.id === keep.id) continue;
    if (!/^(edge|chrome):\/\/(newtab|start)|^about:blank/i.test(t.url || "")) continue;
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${t.id}`).catch(() => {});
    log("pruned tab", String(t.url || "").slice(0, 40));
  }
}

async function closeBrowser() {
  try {
    state.conn?.close();
  } catch {}
  state.conn = null;
  state.wsUrl = null;
  state.frame = null;
  state.caster = false;
  await killOurEdge();
  pushStatus({ browser: false, page: null, title: "", loggedIn: false, vw: 0, vh: 0 });
  return { ok: true };
}

async function openPage() {
  const existing = await findPage();
  if (existing) return existing;
  await launchBrowser();
  return ensurePage();
}

async function conn({ refresh = false } = {}) {
  if (state.conn && !state.conn.closed && !refresh) return state.conn;
  // The panel, the tools and the frame pump all call conn() at startup. Without
  // this latch each of them opens its own CDP session against the same page and
  // they fight over Page.startScreencast ("Screencast is already active") and
  // over screencastFrameAck, which starves the picture.
  if (state.connecting) return state.connecting;
  state.connecting = (async () => {
    const page = await openPage();
    if (state.conn) {
      try {
        state.conn.close();
      } catch {}
    }
    state.caster = false;
    const c = new CdpConn(page.webSocketDebuggerUrl);
    await c.ready;
    state.conn = c;
    state.wsUrl = page.webSocketDebuggerUrl;
    await c.send("Runtime.enable").catch(() => {});
    await c.send("Page.enable").catch(() => {});
    await c.send("Network.enable").catch(() => {});

    // Screencast -> SSE. Frames only arrive on repaint, which is what we want.
    c.on("Page.screencastFrame", (p) => {
      if (!p?.data) return;
      const frame = { data: p.data, vw: state.status.vw || state.viewport.width, vh: state.status.vh || state.viewport.height, at: Date.now() };
      state.frame = frame;
      broadcast("frame", frame);
      c.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
    });
    c.on("Page.frameNavigated", () => {
      refreshStatus().catch(() => {});
    });
    c.on("Network.responseReceived", (p) => {
      const r = p?.response;
      if (!r || p.type !== "Image") return;
      if (!/^https?:/.test(r.url || "")) return;
      if (!/image\//.test(r.mimeType || "")) return;
      state.netImages.push({ url: r.url, at: Date.now() });
      if (state.netImages.length > 300) state.netImages.splice(0, 100);
    });
    await startScreencast();
    ensureFramePump();
    pruneExtraTabs().catch(() => {});
    log("connected", page.url || page.webSocketDebuggerUrl);
    primeFrame().catch(() => {});
    return c;
  })().finally(() => {
    state.connecting = null;
  });
  return state.connecting;
}

async function applyViewport(width, height) {
  const w = Math.max(320, Math.min(2560, Math.round(width || 900)));
  const h = Math.max(320, Math.min(2000, Math.round(height || 760)));
  state.viewport = { width: w, height: h };
  const c = await conn();
  const setEmu = () =>
    c.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  try {
    await setEmu();
  } catch (err) {
    log("viewport override failed", err?.message);
    try {
      await c.send("Emulation.clearDeviceMetricsOverride", {});
      await setEmu();
      log("viewport override retried ok");
    } catch (err2) {
      log("viewport override retry failed", err2?.message);
    }
  }
  // Confirm the page really reflowed: a stale/half-attached CDP session will
  // silently keep the previous size and every frame ends up upscaled.
  try {
    const r = await c.send("Runtime.evaluate", {
      expression: "innerWidth + 'x' + innerHeight",
      returnByValue: true,
    });
    const seen = String(r?.result?.value || "");
    if (seen && seen !== w + "x" + h) log("viewport mismatch", "wanted", w + "x" + h, "got", seen);
  } catch {}
  await startScreencast();
  pushStatus({ vw: w, vh: h });
  ensureFramePump();
  primeFrame().catch(() => {});
  return { width: w, height: h };
}

async function startScreencast() {
  const c = state.conn;
  if (!c) return;
  // CDP rejects a second Page.startScreencast on a session that is already
  // casting ("Screencast is already active"). Several callers race here (SSE
  // subscriber, viewport apply, reconnect), so latch the flag first and only
  // re-arm it when the session is genuinely gone.
  if (state.caster) return;
  try {
    await c.send("Page.startScreencast", {
      format: "jpeg",
      quality: 72,
      maxWidth: state.viewport.width,
      maxHeight: state.viewport.height,
      everyNthFrame: 1,
    });
    state.caster = true;
  } catch (err) {
    const msg = String(err?.message || err);
    if (/already active/i.test(msg)) state.caster = true;
    else log("startScreencast failed", msg);
  }
}

async function stopScreencast() {
  if (!state.conn) return;
  try {
    await state.conn.send("Page.stopScreencast");
  } catch {}
  state.caster = false;
}

async function refreshStatus() {
  const alive = await cdpAlive();
  if (!alive) {
    pushStatus({ browser: false, page: null, title: "", loggedIn: false, error: null });
    return state.status;
  }
  let page = await findPage().catch(() => null);
  let info = { url: page?.url ?? "", title: page?.title ?? "", loggedIn: false };
  try {
    const c = await conn();
    const raw = await c.evalJs(
      `(() => {
        const t = (document.title || '').trim();
        const loginBtn = [...document.querySelectorAll('button,div,span,a')]
          .some(e => /^登录$|^Log in$/.test((e.innerText || '').trim()) && e.offsetParent);
        const composer = !!document.querySelector('[contenteditable="true"], textarea');
        return JSON.stringify({ url: location.href, title: t, loginBtn, composer, vw: innerWidth, vh: innerHeight });
      })()`,
      8000,
    );
    info = { ...info, ...(typeof raw === "string" ? JSON.parse(raw) : raw) };
  } catch (err) {
    info.error = String(err?.message || err).slice(0, 200);
  }
  pushStatus({
    browser: true,
    page: info.url,
    title: info.title,
    loggedIn: info.loginBtn === false,
    ...(info.vw > 0 && info.vh > 0 ? { vw: Number(info.vw), vh: Number(info.vh) } : {}),
    error: info.error ?? null,
  });
  return state.status;
}

// -------------------------------------------------------------------- input

const KEYS = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

async function dispatchInput(input) {
  const c = await conn();
  const type = String(input?.type || "");
  if (type === "mouse") {
    const ev = String(input.event || "mouseMoved");
    const params = {
      type: ev,
      x: Math.round(Number(input.x) || 0),
      y: Math.round(Number(input.y) || 0),
      button: ev === "mouseMoved" || ev === "mouseWheel" ? "none" : input.button || "left",
      buttons: Number(input.buttons ?? (ev === "mousePressed" ? 1 : 0)),
      clickCount: ev === "mouseMoved" ? 0 : Number(input.clickCount || 1),
      modifiers: Number(input.modifiers || 0),
    };
    if (ev === "mouseWheel") {
      params.deltaX = Number(input.deltaX || 0);
      params.deltaY = Number(input.deltaY || 0);
    }
    await c.send("Input.dispatchMouseEvent", params);
    return { ok: true };
  }
  if (type === "text") {
    const text = String(input.text ?? "");
    if (!text) return { ok: true };
    await c.send("Input.insertText", { text });
    return { ok: true };
  }
  if (type === "key") {
    const spec = KEYS[input.key] || null;
    if (!spec) return { ok: false, error: `unsupported key ${input.key}` };
    const modifiers = Number(input.modifiers || 0);
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk, modifiers };
    await c.send("Input.dispatchKeyEvent", {
      type: spec.text ? "keyDown" : "rawKeyDown",
      ...base,
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
    });
    await c.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return { ok: true };
  }
  if (type === "focus") {
    await c.evalJs(
      `(() => { const el = document.querySelector('[contenteditable="true"], textarea'); if (el) el.focus(); return !!el; })()`,
    ).catch(() => {});
    return { ok: true };
  }
  return { ok: false, error: `unknown input type ${type}` };
}

// ------------------------------------------------------------------ images

function b64ToBuffer(b64) {
  return Buffer.from(b64, "base64");
}

function sniffExt(buf, mime) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return ".png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return ".jpg";
  if (buf.length >= 12 && buf.subarray(0, 4).toString() === "RIFF") return ".webp";
  if (buf.length >= 6 && buf.subarray(0, 3).toString() === "GIF") return ".gif";
  if (mime && /png/.test(mime)) return ".png";
  if (mime && /webp/.test(mime)) return ".webp";
  return ".jpg";
}

async function fetchBytesViaNetwork(c, frameId, url) {
  const r = await c.send(
    "Network.loadNetworkResource",
    { frameId, url, options: { disableCache: false, includeCredentials: true } },
    45_000,
  );
  const stream = r?.resource?.stream;
  if (!stream) throw new Error(`no stream (success=${r?.resource?.success}, status=${r?.resource?.httpStatusCode})`);
  const chunks = [];
  for (let guard = 0; guard < 400; guard++) {
    const rd = await c.send("IO.read", { handle: stream, size: 1 << 20 }, 45_000);
    // Decode each chunk on its own: base64 padding at a chunk boundary would
    // cut the stream short if the strings were concatenated first.
    if (rd?.data) chunks.push(Buffer.from(rd.data, "base64"));
    if (rd?.eof) break;
  }
  try {
    await c.send("IO.close", { handle: stream });
  } catch {}
  return Buffer.concat(chunks);
}

async function fetchBytesInPage(c, url) {
  // blob: URLs are same-origin with the page, so an in-page fetch works there.
  const raw = await c.evalJs(
    `(async () => {
      const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
      const blob = await res.blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
      return JSON.stringify({ mime: blob.type || '', b64: btoa(bin) });
    })()`,
    60_000,
  );
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  return { buf: b64ToBuffer(parsed.b64), mime: parsed.mime };
}

async function downloadImage(c, frameId, url) {
  if (/^blob:|^data:/.test(url)) {
    const { buf, mime } = await fetchBytesInPage(c, url);
    return { buf, mime };
  }
  try {
    return { buf: await fetchBytesViaNetwork(c, frameId, url), mime: "" };
  } catch (err) {
    const { buf, mime } = await fetchBytesInPage(c, url);
    return { buf, mime };
  }
}

function uniquePath(dir, stamp, index, ext) {
  const base = `doubao-${stamp}-${String(index).padStart(2, "0")}`;
  let file = join(dir, base + ext);
  let n = 1;
  while (existsSync(file)) file = join(dir, `${base}-${n++}${ext}`);
  return file;
}

// Doubao serves artwork from byteimg CDNs; UI icons live on
// lf-flow-web-cdn.doubao.com and avatars on passport.byteacctimg.com.
// AI-generated pictures are the only ones under an `rc_gen_image` path.
function isArtUrl(url) {
  const u = String(url || "");
  if (!/^https?:\/\//.test(u)) return false;
  if (/passport\.byteacctimg\.com|lf-flow-web-cdn\.doubao\.com|lf-flow-cdn/.test(u)) return false;
  return /byteimg\.com/.test(u) && /tos-cn-i-/.test(u);
}

function isGeneratedUrl(url) {
  return /rc_gen_image|cgen_wm|gen_image/.test(String(url || ""));
}

// The same picture is offered at several sizes via `~tplv-…` transforms, and the
// signed query string changes per load, so key on the object name only.
function artKey(url) {
  const u = String(url || "").split("?")[0];
  const m = u.match(/tos-cn-i-[^/]+\/(?:rc_gen_image\/)?([^/~]+)/);
  return m ? m[1] : u;
}

function imageSize(buf) {
  try {
    if (!buf || buf.length < 32) return { w: 0, h: 0 };
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
      return { w: 0, h: 0 };
    }
    if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") {
      const chunk = buf.subarray(12, 16).toString();
      if (chunk === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (chunk === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const bits = buf.readUInt32LE(21);
        return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >> 14) & 0x3fff) };
      }
    }
  } catch {}
  return { w: 0, h: 0 };
}

async function domImageList(c, minEdge) {
  const raw = await c
    .evalJs(
      `JSON.stringify([...document.querySelectorAll('img')].map(i => ({
         src: i.currentSrc || i.src || '',
         w: i.naturalWidth || 0,
         h: i.naturalHeight || 0
       })).filter(o => o.src && o.w >= ${minEdge} && o.h >= ${minEdge}))`,
      15_000,
    )
    .catch(() => "[]");
  const parsed = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
  return Array.isArray(parsed) ? parsed : [];
}

async function harvestImages({ dir, minSize = 220, limit = 12, since = 0 } = {}) {
  const c = await conn();
  const frameTree = await c.send("Page.getFrameTree").catch(() => null);
  const frameId = frameTree?.frameTree?.frame?.id;
  const minEdge = Math.max(64, Number(minSize) || 220);

  const domImgs = await domImageList(c, minEdge);

  // Rank: AI-generated picture first, then any other artwork that is big enough
  // to be a real picture (chat thumbnails are 320px, generated art is 1024+).
  const ordered = [];
  const seen = new Map();
  const push = (item) => {
    const src = String(item?.src || "");
    if (!isArtUrl(src)) return;
    const key = artKey(src);
    const known = seen.get(key);
    if (known) {
      known.w = Math.max(known.w, item.w || 0);
      known.h = Math.max(known.h, item.h || 0);
      return;
    }
    const record = { src, key, w: item.w || 0, h: item.h || 0, at: item.at || 0 };
    seen.set(key, record);
    ordered.push(record);
  };
  // Stamp DOM images with the network timestamp of the same artwork when we can
  // recognise it. DOM nodes carry no time of their own, so without this the
  // `since` filter would be bypassed and stale pictures left in the page from
  // an earlier turn would be downloaded alongside the new one.
  const keyAt = new Map();
  for (const item of state.netImages) {
    const src = String(item?.url || "");
    if (!isArtUrl(src)) continue;
    const key = artKey(src);
    keyAt.set(key, Math.max(keyAt.get(key) || 0, item.at || 0));
  }
  for (const item of domImgs) {
    const src = String(item?.src || "");
    if (!isArtUrl(src)) continue;
    const at = keyAt.get(artKey(src)) || 0;
    if (at) push({ ...item, at });
  }
  for (const item of state.netImages.slice(-200)) {
    if (since && item.at < since) continue;
    push({ src: item.url, at: item.at });
  }

  const ranked = ordered
    .filter((item) => isGeneratedUrl(item.src) || item.w >= 512 || item.h >= 512)
    .sort((a, b) => {
      const ga = isGeneratedUrl(a.src) ? 1 : 0;
      const gb = isGeneratedUrl(b.src) ? 1 : 0;
      if (ga !== gb) return gb - ga;
      return (b.at || 0) - (a.at || 0);
    });
  // Only trust what we can prove appeared after `since`. Anything we could not
  // timestamp is admitted only when nothing provably new turned up, so a fresh
  // picture is never dropped just because CDP missed its network event.
  let candidates = ranked;
  if (since) {
    const fresh = ranked.filter((item) => (item.at || 0) >= since);
    candidates = fresh.length ? fresh : ranked.filter((item) => !item.at);
  }
  const picked = candidates.slice(0, Math.max(1, Math.min(40, Number(limit) || 12)));
  const outDir = dir || IMAGE_DIR;
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const saved = [];
  const failures = [];
  let index = 0;
  for (const item of picked) {
    index++;
    try {
      const { buf, mime } = await downloadImage(c, frameId, item.src);
      if (!buf || buf.length < 4096) throw new Error(`too small (${buf?.length ?? 0} bytes)`);
      const file = uniquePath(outDir, stamp, index, sniffExt(buf, mime || item.src));
      writeFileSync(file, buf);
      const size = item.w && item.h ? { w: item.w, h: item.h } : imageSize(buf);
      const record = { url: item.src, path: file, bytes: buf.length, w: size.w, h: size.h, at: Date.now() };
      state.images.push(record);
      if (state.images.length > 200) state.images.splice(0, 50);
      saved.push(record);
      broadcast("images", { saved: [record] });
    } catch (err) {
      failures.push({ url: item.src.slice(0, 120), error: String(err?.message || err).slice(0, 160) });
    }
  }
  return { saved, failures, dir: outDir, candidates: picked.length, seen: ordered.length };
}

async function screenshot({ dir, fullPage = false } = {}) {
  const c = await conn();
  const params = { format: "png", captureBeyondViewport: Boolean(fullPage) };
  const shot = await c.send("Page.captureScreenshot", params, 45_000);
  const buf = b64ToBuffer(shot.data);
  const outDir = dir || IMAGE_DIR;
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const file = uniquePath(outDir, `shot-${stamp}`, 0, ".png");
  writeFileSync(file, buf);
  return { path: file, bytes: buf.length };
}

// ------------------------------------------------------------------ prompts

const COMPOSER_SELECTOR = '[contenteditable="true"], textarea, [role="textbox"]';

async function focusComposer() {
  const c = await conn();
  const box = await c.evalJs(
    `(() => {
      const sel = ${JSON.stringify(COMPOSER_SELECTOR)};
      const nodes = [...document.querySelectorAll(sel)].filter(e => e.offsetParent && e.getBoundingClientRect().width > 40);
      const el = nodes[nodes.length - 1];
      if (!el) return '';
      el.focus();
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.left + Math.min(60, r.width / 2)), y: Math.round(r.top + r.height / 2), tag: el.tagName });
    })()`,
  );
  const parsed = typeof box === "string" && box ? JSON.parse(box) : null;
  if (!parsed) return { ok: false };
  await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: parsed.x, y: parsed.y, button: "left", buttons: 1, clickCount: 1 });
  await c.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: parsed.x, y: parsed.y, button: "left", buttons: 0, clickCount: 1 });
  return { ok: true, ...parsed };
}

async function pressEnter() {
  const c = await conn();
  const spec = KEYS.Enter;
  const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk };
  await c.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" });
  await c.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

async function sendPrompt(prompt, { submit = true } = {}) {
  const text = String(prompt || "");
  if (!text.trim()) throw new Error("prompt 为空");
  const focus = await focusComposer();
  if (!focus.ok) throw new Error("页面上找不到输入框（可能未登录或页面未加载完成）");
  await sleep(120);
  await state.conn.send("Input.insertText", { text });
  await sleep(150);
  if (submit) {
    await pressEnter();
    // Some builds need a click on the send button instead.
    await sleep(400);
    const stillThere = await state.conn
      .evalJs(
        `(() => { const el = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)}); return el ? (el.innerText || el.value || '').trim().length : 0; })()`,
      )
      .catch(() => 0);
    if (Number(stillThere) > 0) {
      await state.conn
        .evalJs(
          `(() => {
             const btns = [...document.querySelectorAll('button, [role="button"]')].filter(b => b.offsetParent);
             const hit = btns.find(b => /send|发送/i.test((b.getAttribute('aria-label') || '') + (b.dataset.testid || '') + (b.className || '')));
             if (hit) { hit.click(); return true; } return false;
           })()`,
        )
        .catch(() => false);
    }
  }
  return { submitted: submit, since: Date.now() };
}

async function readConversationTail(maxChars = 1200) {
  const c = await conn();
  const raw = await c
    .evalJs(
      `(() => {
        const nodes = [...document.querySelectorAll('[data-testid*="message"], [class*="message"], [class*="chat"]')];
        const texts = nodes.map(n => (n.innerText || '').trim()).filter(t => t.length > 0);
        const body = (document.body.innerText || '').trim();
        return JSON.stringify({ tail: body.slice(-${Math.max(200, Number(maxChars) || 1200)}), count: texts.length });
      })()`,
      15_000,
    )
    .catch(() => null);
  const parsed = typeof raw === "string" && raw ? JSON.parse(raw) : null;
  return parsed?.tail ?? "";
}

async function waitForGeneration({ timeoutMs = 90_000, since = 0 } = {}) {
  const c = await conn();
  const waitStart = Date.now();
  const floor = since || waitStart;
  const budget = Math.max(5_000, Number(timeoutMs) || 90_000);
  let lastCount = 0;
  while (Date.now() - waitStart < budget) {
    await sleep(900);
    const seen = new Map();
    for (const item of state.netImages) {
      if (item.at < floor) continue;
      const src = String(item.url || "");
      if (!isArtUrl(src)) continue;
      seen.set(artKey(src), src);
    }
    const generated = [...seen.values()].filter(isGeneratedUrl);
    lastCount = generated.length || seen.size;
    if (generated.length > 0) {
      const rendered = await c
        .evalJs(
          `[...document.querySelectorAll('img')].filter(i => (i.naturalWidth || 0) >= 512 && /rc_gen_image|cgen_wm/.test(i.currentSrc || i.src || '')).length`,
        )
        .catch(() => 0);
      if (Number(rendered) > 0) {
        await sleep(1_500);
        return { images: generated.length, elapsedMs: Date.now() - waitStart, rendered: Number(rendered) };
      }
    }
  }
  return { images: lastCount, elapsedMs: Date.now() - waitStart, timedOut: true };
}

// ------------------------------------------------------------------ routing

function sendJson(res, status, body) {
  try {
    const data = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(data);
  } catch {}
}

async function readBody(req, limitBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) break;
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return {};
  }
}

const DSH_AUTH_COOKIE_RE = /(?:^|;\s*)dsh-auth-[^=]+=/;

function registerRoutes(server) {
  // Routes are registered once per process and dispatch through a swappable
  // handler map: a hot reload then only replaces the map instead of colliding
  // with the routes the previous instance left behind.
  const declared = [];
  const register = (method, path, handler) => {
    declared.push({ method, path, handler });
    return () => {};
  };

  const disposers = [];
  // Placeholder kept so the route declarations below keep their familiar shape.

  disposers.push(
    register("GET", "/api/doubao/state", async (_req, res) => {
      const status = await refreshStatus().catch(() => state.status);
      sendJson(res, 200, {
        ok: true,
        ...status,
        viewport: state.viewport,
        images: state.images.slice(-24),
        frame: state.frame ? { vw: state.frame.vw, vh: state.frame.vh, at: state.frame.at } : null,
      });
    }),
  );

  disposers.push(
    register("GET", "/api/doubao/stream", async (req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(":ok\n\n");
      state.subscribers.add(res);
      res.write(`event: status\ndata: ${JSON.stringify(state.status)}\n\n`);
      if (state.frame) res.write(`event: frame\ndata: ${JSON.stringify(state.frame)}\n\n`);
      const heartbeat = setInterval(() => {
        try {
          res.write(":hb\n\n");
        } catch {}
      }, 15_000);
      const cleanup = () => {
        clearInterval(heartbeat);
        state.subscribers.delete(res);
      };
      res.on("close", cleanup);
      res.on("error", cleanup);
      if (state.subscribers.size === 1) {
        ensureFramePump();
        startScreencast().catch(() => {});
        refreshStatus().catch(() => {});
        primeFrame().catch(() => {});
      }
      log("sse subscriber", state.subscribers.size);
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/launch", async (req, res) => {
      const body = await readBody(req);
      const result = await launchBrowser({ killFirst: body?.restart === true });
      await refreshStatus().catch(() => {});
      if (body?.viewport) await applyViewport(body.viewport.width, body.viewport.height).catch(() => {});
      else await applyViewport(state.viewport.width, state.viewport.height).catch(() => {});
      sendJson(res, 200, { ok: true, ...result, status: state.status });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/close", async (_req, res) => {
      const result = await closeBrowser();
      sendJson(res, 200, { ...result, status: state.status });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/input", async (req, res) => {
      const body = await readBody(req);
      if (body?.type !== "mouse" || /Pressed|Wheel/.test(String(body?.event || ""))) {
        log("input", body?.type, body?.type === "mouse" ? `${body?.event} ${body?.x},${body?.y}` : body?.key || String(body?.text || "").slice(0, 24));
      }
      const result = await dispatchInput(body);
      sendJson(res, 200, result);
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/viewport", async (req, res) => {
      const body = await readBody(req);
      const size = await applyViewport(body?.width, body?.height);
      log("viewport", size.width, size.height);
      sendJson(res, 200, { ok: true, ...size });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/navigate", async (req, res) => {
      const body = await readBody(req);
      const url = String(body?.url || HOME_URL);
      const c = await conn();
      await c.send("Page.navigate", { url }, 30_000);
      await sleep(600);
      await refreshStatus().catch(() => {});
      sendJson(res, 200, { ok: true, url, status: state.status });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/prompt", async (req, res) => {
      const body = await readBody(req);
      const result = await sendPrompt(body?.prompt, { submit: body?.submit !== false });
      broadcast("tool", { at: Date.now(), tool: "prompt" });
      sendJson(res, 200, { ok: true, ...result });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/harvest", async (req, res) => {
      const body = await readBody(req);
      const result = await harvestImages({ dir: body?.dir, minSize: body?.minSize, limit: body?.limit });
      sendJson(res, 200, { ok: true, ...result });
    }),
  );

  disposers.push(
    register("POST", "/api/doubao/screenshot", async (req, res) => {
      const body = await readBody(req);
      const result = await screenshot({ dir: body?.dir, fullPage: body?.fullPage === true });
      sendJson(res, 200, { ok: true, ...result });
    }),
  );

  // Swap the live handler map, then make sure the routes exist exactly once.
  globalThis.__dshDoubaoHandlers = new Map(declared.map((d) => [`${d.method} ${d.path}`, d.handler]));

  if (typeof globalThis.__dshDoubaoRoutes === "function") {
    log("routes reattached", declared.length);
    return globalThis.__dshDoubaoRoutes;
  }

  for (const item of declared) {
    const key = `${item.method} ${item.path}`;
    const route = {
      kind: "exact",
      path: item.path,
      auth: "required",
      handler: async (req, res, peer) => {
        const peerAdmitted = peer !== undefined && peer !== null;
        const hasCookie = DSH_AUTH_COOKIE_RE.test(String(req.headers?.cookie ?? ""));
        if (!peerAdmitted && !hasCookie) {
          sendJson(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        if (String(req.method || "GET").toUpperCase() !== item.method) {
          sendJson(res, 405, { ok: false, error: "method not allowed" });
          return;
        }
        const fn = globalThis.__dshDoubaoHandlers?.get(key);
        if (!fn) {
          sendJson(res, 503, { ok: false, error: "panel reloading" });
          return;
        }
        try {
          await fn(req, res);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    };
    try {
      disposers.push(server.register(route));
    } catch (err) {
      log("route skipped", key, String(err?.message || err).slice(0, 90));
    }
  }

  const dispose = () => {
    for (const d of disposers) {
      try {
        d?.();
      } catch {}
    }
    disposers.length = 0;
    globalThis.__dshDoubaoRoutes = null;
  };
  globalThis.__dshDoubaoRoutes = dispose;
  return dispose;
}

// -------------------------------------------------------------------- tools

function resolveDir(exec, explicit) {
  if (explicit) return resolve(String(explicit));
  // The session's own workspace first: images then land where the agent (and
  // the user's file tree) already looks.
  try {
    const candidates = [
      exec?.session?.header?.cwd,
      exec?.agent?.session?.header?.cwd,
      exec?.workingDirectory,
      exec?.cwd,
    ];
    for (const dir of candidates) {
      if (typeof dir === "string" && dir.trim()) return resolve(dir, "doubao-images");
    }
  } catch {}
  try {
    const session = exec?.agent?.session;
    const cwd = session ? exec?.agent?.ctx?.workingDirectory?.get(session) : null;
    const base = cwd || exec?.agent?.ctx?.workingDirectory?.defaultDirectory;
    if (base) return resolve(String(base), "doubao-images");
  } catch {}
  try {
    const wd = exec?.agent?.ctx?.get?.("workingDirectory");
    const dir = wd?.defaultDirectory;
    if (dir) return resolve(String(dir), "doubao-images");
  } catch {}
  return IMAGE_DIR;
}

const textRender = (lines) => [{ type: "text", text: lines.join("\n") }];

// The tools service validates real JSON Schema, so build the object schema from
// the compact `{ name: { ...spec, required } }` form used below.
function params(spec) {
  const properties = {};
  const required = [];
  for (const [key, value] of Object.entries(spec || {})) {
    const { required: isRequired, ...rest } = value || {};
    properties[key] = rest;
    if (isRequired) required.push(key);
  }
  const schema = { type: "object", additionalProperties: false, properties };
  if (required.length) schema.required = required;
  return schema;
}

function buildTools() {
  const tools = [];

  tools.push(
    defineTool({
      name: "doubao_open",
      description:
        "打开 DSH 内置豆包浏览器（独立 Edge 用户目录，登录态持久保存）。首次使用需要在右侧「豆包」面板里扫码/手机号登录一次，之后不会再要求登录。可传入 url 打开指定页面。",
      parameters: {
        url: { type: "string", description: "要打开的地址，默认 https://www.doubao.com/chat/" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            ok: { type: "boolean" },
            launched: { type: "boolean" },
            reused: { type: "boolean" },
            page: { type: "string" },
            loggedIn: { type: "boolean" },
            profile: { type: "string" },
            hint: { type: "string" },
          },
          required: ["ok"],
        },
        render: (_a, v) =>
          textRender([
            `豆包浏览器：${v?.ok ? "已就绪" : "启动失败"}${v?.reused ? "（复用已运行的实例）" : ""}`,
            `登录态：${v?.loggedIn ? "已登录" : "未登录 —— 在右侧「豆包」面板里登录一次即可长期保存"}`,
            `页面：${v?.page || "-"}`,
            `用户目录：${v?.profile || PROFILE_DIR}`,
          ]),
      },
      timeoutMs: TOOL_TIMEOUT_MS,
      presentCall: () => ({ card: "generic", title: "打开豆包内置浏览器", kind: "other", rawInput: null }),
      execute: async (args) => {
        const launched = await launchBrowser().catch((err) => ({ ok: false, error: String(err?.message || err) }));
        const c = await conn();
        const url = String(args?.url || "").trim();
        if (url) await c.send("Page.navigate", { url }, 30_000).catch(() => {});
        await applyViewport(state.viewport.width, state.viewport.height).catch(() => {});
        await sleep(500);
        const status = await refreshStatus().catch(() => state.status);
        return {
          ok: Boolean(launched.ok !== false),
          launched: launched.launched === true,
          reused: launched.reused === true,
          page: status.page || "",
          loggedIn: status.loggedIn === true,
          profile: PROFILE_DIR,
          hint: status.loggedIn ? "" : "未登录：请在右侧栏「豆包」页签里完成一次登录，之后会被记住。",
        };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "doubao_status",
      description: "查看豆包内置浏览器的状态：Edge 是否在跑、CDP 是否连通、当前页面地址与标题、是否已登录。",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            ok: { type: "boolean" },
            browser: { type: "boolean" },
            page: { type: "string" },
            title: { type: "string" },
            loggedIn: { type: "boolean" },
            viewport: { type: "string" },
            imagesSaved: { type: "number" },
          },
          required: ["ok"],
        },
        render: (_a, v) =>
          textRender([
            `浏览器：${v?.browser ? "运行中" : "未启动"}　页面：${v?.title || "-"}　登录：${v?.loggedIn ? "是" : "否"}`,
            `URL：${v?.page || "-"}`,
            `模拟视口：${v?.viewport || "-"}　已落盘图片：${v?.imagesSaved ?? 0}`,
          ]),
      },
      timeoutMs: 60_000,
      presentCall: () => ({ card: "generic", title: "豆包浏览器状态", kind: "other", rawInput: null }),
      execute: async () => {
        const status = await refreshStatus().catch(() => state.status);
        return {
          ok: true,
          browser: status.browser === true,
          page: status.page || "",
          title: status.title || "",
          loggedIn: status.loggedIn === true,
          viewport: `${state.viewport.width}x${state.viewport.height}`,
          imagesSaved: state.images.length,
        };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "doubao_ask",
      description:
        "在豆包内置浏览器里发一条消息（例如「帮我画一张…」触发豆包生图），等待生成完成后自动把新出现的图片下载到工作区，返回图片的绝对路径，供 DSH 直接读取。",
      parameters: {
        prompt: { type: "string", description: "要发送的内容；生图请写清画面描述" },
        waitMs: { type: "number", description: "等待生成的毫秒数，默认 300000（豆包出图常需 3–6 分钟，别设太小）" },
        saveDir: { type: "string", description: "可选，图片保存目录；默认是当前会话工作区下的 doubao-images" },
        maxImages: { type: "number", description: "最多保存几张，默认 6" },
        textOnly: { type: "boolean", description: "true = 纯文本对话，不等图片" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            ok: { type: "boolean" },
            submitted: { type: "boolean" },
            elapsedMs: { type: "number" },
            images: { type: "array" },
            dir: { type: "string" },
            replyTail: { type: "string" },
            note: { type: "string" },
          },
          required: ["ok", "images"],
        },
        render: (_a, v) => {
          const lines = [`豆包已发送${v?.submitted ? "" : "（仅填入未发送）"}，用时 ${Math.round((v?.elapsedMs || 0) / 1000)}s`];
          const imgs = Array.isArray(v?.images) ? v.images : [];
          if (imgs.length) {
            lines.push(`已保存 ${imgs.length} 张图到 ${v?.dir || ""}：`);
            for (const img of imgs) lines.push(`  ${img.path}`);
          } else {
            lines.push("没有检测到新图片。");
          }
          if (v?.note) lines.push(v.note);
          return textRender(lines);
        },
      },
      timeoutMs: TOOL_TIMEOUT_MS,
      presentCall: (args) => ({ card: "generic", title: `豆包：${String(args?.prompt || "").slice(0, 40)}`, kind: "other", rawInput: null }),
      execute: async (args, exec) => {
        await conn();
        const before = state.images.length;
        const sent = await sendPrompt(args?.prompt, { submit: true });
        broadcast("tool", { at: Date.now(), tool: "ask" });
        const textOnly = args?.textOnly === true;
        const waited = await waitForGeneration({
          timeoutMs: Number(args?.waitMs || 300_000),
          since: sent.since,
        });
        let saved = [];
        let failures = 0;
        let dir = "";
        // Let the artwork finish streaming in, then harvest.
        await sleep(800);
        const harvested = await harvestImages({
          dir: resolveDir(exec, args?.saveDir),
          limit: Number(args?.maxImages || 6),
          since: sent.since,
        }).catch(() => ({ saved: [], failures: [], dir: "" }));
        saved = harvested.saved || [];
        failures = (harvested.failures || []).length;
        dir = harvested.dir || resolveDir(exec, args?.saveDir);
        const replyTail = await readConversationTail(800).catch(() => "");
        return {
          ok: true,
          submitted: true,
          elapsedMs: waited.elapsedMs,
          images: saved.map((s) => ({ path: s.path, url: s.url, bytes: s.bytes })),
          dir,
          replyTail,
          note:
            saved.length === 0
              ? waited.timedOut
                ? "等待超时：可能还在生成，或需要在面板里手动点击生成按钮。"
                : failures
                  ? `有 ${failures} 个图片下载失败（可能被防盗链拦截），可在面板里右键另存。`
                  : "页面没有出现新的图片元素。"
              : "",
          _before: before,
        };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "doubao_images",
      description:
        "把豆包页面里当前所有较大的图片（含刚生成的画作）下载到磁盘，返回绝对路径列表。可以不发消息、只抓取已有图片。",
      parameters: {
        saveDir: { type: "string", description: "可选，保存目录；默认当前会话工作区下的 doubao-images" },
        limit: { type: "number", description: "最多下载几张，默认 8" },
        minSize: { type: "number", description: "最小边长（像素），默认 220" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: {
            ok: { type: "boolean" },
            dir: { type: "string" },
            images: { type: "array" },
            failures: { type: "number" },
          },
          required: ["ok", "images"],
        },
        render: (_a, v) => {
          const imgs = Array.isArray(v?.images) ? v.images : [];
          const lines = [`已下载 ${imgs.length} 张图片到 ${v?.dir || ""}`];
          for (const img of imgs) lines.push(`  ${img.path}  (${img.w}x${img.h}, ${Math.round((img.bytes || 0) / 1024)}KB)`);
          if (v?.failures) lines.push(`另有 ${v.failures} 张下载失败`);
          return textRender(lines);
        },
      },
      timeoutMs: TOOL_TIMEOUT_MS,
      presentCall: () => ({ card: "generic", title: "抓取豆包图片", kind: "other", rawInput: null }),
      execute: async (args, exec) => {
        const dir = resolveDir(exec, args?.saveDir);
        const result = await harvestImages({ dir, limit: Number(args?.limit || 8), minSize: Number(args?.minSize || 220) });
        return {
          ok: true,
          dir: result.dir,
          images: result.saved.map((s) => ({ path: s.path, url: s.url, bytes: s.bytes, w: s.w, h: s.h })),
          failures: (result.failures || []).length,
        };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "doubao_screenshot",
      description: "对豆包内置浏览器的当前画面截一张 PNG（不是整页，除非 fullPage=true），保存到磁盘并返回绝对路径。",
      parameters: {
        fullPage: { type: "boolean", description: "true = 整页截图" },
        saveDir: { type: "string", description: "可选，保存目录" },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: { ok: { type: "boolean" }, path: { type: "string" }, bytes: { type: "number" } },
          required: ["ok"],
        },
        render: (_a, v) => textRender([`截图已保存：${v?.path || "-"}`, `${Math.round((v?.bytes || 0) / 1024)}KB`]),
      },
      timeoutMs: TOOL_TIMEOUT_MS,
      presentCall: () => ({ card: "generic", title: "豆包截图", kind: "other", rawInput: null }),
      execute: async (args, exec) => {
        const shot = await screenshot({ dir: resolveDir(exec, args?.saveDir), fullPage: args?.fullPage === true });
        return { ok: true, path: shot.path, bytes: shot.bytes };
      },
    }),
  );

  tools.push(
    defineTool({
      name: "doubao_close",
      description: "关闭豆包内置浏览器进程（登录态仍保存在用户目录里，下次打开不用重登）。",
      parameters: {},
      output: {
        schema: {
          type: "object",
          additionalProperties: true,
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
        render: () => textRender(["豆包浏览器已关闭（登录态已保留）"]),
      },
      timeoutMs: 60_000,
      presentCall: () => ({ card: "generic", title: "关闭豆包浏览器", kind: "other", rawInput: null }),
      execute: async () => {
        await stopScreencast().catch(() => {});
        try {
          state.conn?.close();
        } catch {}
        state.conn = null;
        await killOurEdge();
        await refreshStatus().catch(() => {});
        return { ok: true };
      },
    }),
  );

  return tools;
}

// --------------------------------------------------------------------- apply

// Exposed for local smoke tests (`node _scratch/test.mjs`); harmless at runtime.
export const __test = {
  conn,
  refreshStatus,
  focusComposer,
  sendPrompt,
  waitForGeneration,
  harvestImages,
  screenshot,
  downloadImage,
  fetchBytesViaNetwork,
  fetchBytesInPage,
  state,
};

export function apply(ctx) {
  try {
    for (const tool of buildTools()) {
      // `defineTool` from the standalone stub does not convert the compact
      // parameter spec, so normalise it into real JSON Schema here.
      if (tool.parameters && tool.parameters.type !== "object") {
        tool.parameters = params(tool.parameters);
      }
      const dispose = ctx.tools.register(tool);
      if (typeof ctx.effect === "function") ctx.effect(() => dispose);
    }
    log("tools registered");
  } catch (err) {
    log("tool registration failed", err?.message || err);
  }

  // The panel talks to /api/doubao/* on the host's HTTP server. That server is
  // a cordis service that may not be live yet when this plugin is applied (it
  // is created late on the desktop/web surface), so a plain `ctx.get` at apply
  // time silently returns undefined and every panel request 404s. Wait for the
  // service instead — the same pattern ego-browser and vision-router use.
  const mountRoutes = (server, how) => {
    if (!server || typeof server.register !== "function") {
      log("webServer unavailable — panel routes disabled", `(${how})`);
      return false;
    }
    try {
      const disposeRoutes = registerRoutes(server);
      if (typeof ctx.effect === "function") ctx.effect(() => disposeRoutes);
      log("routes registered", `(${how})`);
      return true;
    } catch (err) {
      log("route registration failed", `(${how})`, err?.message || err);
      return false;
    }
  };

  let mounted = false;
  const tryMount = () => {
    if (mounted) return mounted;
    let server;
    try {
      server = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
    } catch {
      server = undefined;
    }
    if (server && typeof server.register === "function") {
      mounted = mountRoutes(server, "sync");
    }
    return mounted;
  };

  if (!tryMount() && typeof ctx.inject === "function") {
    try {
      ctx.inject(["webServer"], (wctx) => {
        if (mounted) return;
        let injected;
        try {
          injected = wctx?.webServer ?? (typeof wctx?.get === "function" ? wctx.get("webServer") : undefined) ?? wctx;
        } catch {
          injected = wctx;
        }
        mounted = mountRoutes(injected, "inject");
      });
      log("waiting for webServer to mount panel routes");
    } catch (err) {
      log("webServer inject failed", err?.message || err);
    }
  }

  try {
    if (typeof ctx.effect === "function") {
      ctx.effect(() => () => {
        try {
          state.conn?.close();
        } catch {}
        state.conn = null;
        for (const res of state.subscribers) {
          try {
            res.end();
          } catch {}
        }
        state.subscribers.clear();
      });
    }
  } catch {}
}
