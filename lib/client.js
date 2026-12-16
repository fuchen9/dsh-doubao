/**
 * dsh-doubao — client half.
 *
 * Adds a right-sidebar pane ("豆包") that renders the host's screencast frames
 * as an <img> and forwards mouse / wheel / keyboard input back to the CDP page.
 * Everything is best-effort: if the sidebar services are missing the module
 * simply registers nothing.
 */
window.__ModuleLoader__.load({
  id: "dsh-doubao",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;

    const TAB_ID = "dsh-doubao:pane";
    const TAB_KIND = "doubao:pane";
    const API = "/api/doubao";
    const STYLE_ID = "dsh-doubao-style";

    const CSS = `
.dsh-doubao-root { display:flex; flex-direction:column; height:100%; min-height:0; overflow:hidden;
  color: var(--dsw-alias-label-primary, #0f1115); background: var(--dsw-alias-bg-layer-1, #fff); }
.dsh-doubao-bar { display:flex; align-items:center; gap:8px; padding:0 8px; height:38px; flex:0 0 auto;
  background: var(--dsw-alias-bg-layer-1, #fff);
  border-bottom:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.08)); font-size:12px; }
.dsh-doubao-brand { display:flex; align-items:center; gap:7px; min-width:0; flex:0 0 auto; }
.dsh-doubao-pagetitle { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  font-size:11px; color: var(--dsw-alias-label-tertiary, #8b929c); }
.dsh-doubao-pill { display:inline-flex; align-items:center; gap:5px; height:20px; padding:0 8px;
  border-radius:999px; font-size:11px; line-height:1; white-space:nowrap; max-width:100%;
  background: var(--dsw-alias-bg-layer-2, #f2f4f7); color: var(--dsw-alias-label-secondary, #60656d); }
.dsh-doubao-pill .txt { overflow:hidden; text-overflow:ellipsis; }
.dsh-doubao-pill .dot { width:6px; height:6px; border-radius:50%; background:currentColor; flex:0 0 auto; }
.dsh-doubao-pill.ok { background: rgba(34,197,94,.13); color:#15803d; }
.dsh-doubao-pill.warn { background: rgba(245,158,11,.15); color:#b45309; }
.dsh-doubao-actions { display:flex; align-items:center; gap:2px; flex:0 0 auto; }
.dsh-doubao-ico { appearance:none; border:0; background:transparent; color: var(--dsw-alias-label-secondary, #60656d);
  width:26px; height:26px; border-radius:7px; display:inline-flex; align-items:center; justify-content:center;
  cursor:pointer; padding:0; transition:background .12s ease, color .12s ease; }
.dsh-doubao-ico:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.08));
  color: var(--dsw-alias-label-primary, #0f1115); }
.dsh-doubao-ico:disabled { opacity:.4; cursor:default; }
.dsh-doubao-ico.danger:hover:not(:disabled) { background: rgba(220,38,38,.10); color:#dc2626; }
.dsh-doubao-btn { appearance:none; border:1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12));
  background: transparent; color: inherit; border-radius:7px; padding:0 10px; height:26px; font-size:12px;
  cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:5px; }
.dsh-doubao-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06)); }
.dsh-doubao-btn:disabled { opacity:.55; cursor:default; }
.dsh-doubao-btn.primary { background: var(--dsw-alias-state-business-primary, #4176e6); color:#fff;
  border-color: transparent; }
.dsh-doubao-btn.primary:hover:not(:disabled) { filter: brightness(1.06); }
.dsh-doubao-stage { position:relative; flex:1 1 auto; min-height:0; min-width:0; margin:8px;
  border-radius:10px; overflow:hidden; outline:none;
  background: var(--dsw-alias-bg-layer-2, #eef1f5);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2, rgba(0,0,0,.08)); }
.dsh-doubao-img { width:100%; height:100%; object-fit:contain; display:block; pointer-events:none;
  image-rendering:auto; user-select:none; }
.dsh-doubao-empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  flex-direction:column; gap:8px; text-align:center; padding:24px; color: var(--dsw-alias-label-secondary, #60656d); }
.dsh-doubao-empty .big { font-size:13px; font-weight:600; color: var(--dsw-alias-label-primary, #2b3340); }
.dsh-doubao-empty .sub { font-size:11.5px; line-height:1.65; max-width:30em; }
.dsh-doubao-empty .clogo { width:34px; height:34px; border-radius:10px; display:flex; align-items:center;
  justify-content:center; background: var(--dsw-alias-bg-layer-1, #fff);
  box-shadow: 0 1px 3px rgba(16,24,40,.10), inset 0 0 0 1px var(--dsw-alias-border-l2, rgba(0,0,0,.06));
  color: var(--dsw-alias-brand-primary, #4176e6); }
.dsh-doubao-spin { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  background: rgba(255,255,255,.55); backdrop-filter: blur(1px); z-index:2; }
.dsh-doubao-spin .ring { width:22px; height:22px; border-radius:50%; border:2px solid rgba(65,118,230,.25);
  border-top-color: var(--dsw-alias-state-business-primary, #4176e6); animation: dshDoubaoSpin .8s linear infinite; }
@keyframes dshDoubaoSpin { to { transform: rotate(360deg); } }
.dsh-doubao-kbd { position:absolute; left:0; bottom:0; width:1px; height:1px; opacity:0; border:0;
  padding:0; margin:0; resize:none; overflow:hidden; }
.dsh-doubao-note { flex:0 0 auto; margin:0 8px 8px; padding:6px 9px; font-size:11px; line-height:1.55;
  border-radius:8px; background: var(--dsw-alias-state-warn-tertiary, #fef5e7);
  color: var(--dsw-alias-state-warn-label, #dd8629); }
.dsh-doubao-note.ok { background: rgba(34,197,94,.12); color:#15803d; }
.dsh-doubao-err { color:#b42318; background:#fef3f2; }
.dsh-doubao-foot { flex:0 0 auto; padding:0 10px 7px; font-size:10.5px; line-height:1.4;
  color: var(--dsw-alias-label-tertiary, #8b929c); display:flex; align-items:center; gap:6px; }
.dsh-doubao-foot .sep { opacity:.5; }
`;

    const SPECIAL_KEYS = new Set([
      "Enter",
      "Tab",
      "Backspace",
      "Delete",
      "Escape",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ]);

    function post(path, body) {
      return fetch(API + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body || {}),
      }).then((r) => r.json().catch(() => ({})));
    }

    function get(path) {
      return fetch(API + path, { credentials: "same-origin", cache: "no-store" })
        .then((r) => r.json())
        .catch(() => null);
    }

    function useSseFrame() {
      const [frame, setFrame] = React.useState(null);
      const [status, setStatus] = React.useState(null);
      const [tool, setTool] = React.useState(0);
      React.useEffect(() => {
        let es = null;
        let closed = false;
        const connect = () => {
          if (closed) return;
          try {
            es = new EventSource(API + "/stream");
          } catch {
            return;
          }
          es.addEventListener("frame", (ev) => {
            try {
              const m = JSON.parse(ev.data);
              if (m && m.data) {
                setFrame((prev) => {
                  if (prev && prev.at === m.at) return prev;
                  return { src: "data:image/jpeg;base64," + m.data, vw: m.vw || 900, vh: m.vh || 760, at: m.at };
                });
              }
            } catch {}
          });
          es.addEventListener("status", (ev) => {
            try {
              setStatus(JSON.parse(ev.data));
            } catch {}
          });
          es.addEventListener("tool", () => setTool((n) => n + 1));
          es.addEventListener("error", () => {
            try {
              es.close();
            } catch {}
            es = null;
            if (!closed) setTimeout(connect, 3000);
          });
        };
        connect();
        return () => {
          closed = true;
          try {
            es && es.close();
          } catch {}
        };
      }, []);
      return { frame, status, setStatus, tool };
    }

    function DoubaoPane(props) {
      const { frame, status, setStatus, tool } = useSseFrame();
      const [error, setError] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState("");
      const stageRef = React.useRef(null);
      const imgRef = React.useRef(null);
      const keyRef = React.useRef(null);
      const lastSize = React.useRef("");
      const dragging = React.useRef(false);
      const composing = React.useRef(false);

      const vw = (frame && frame.vw) || 900;
      const vh = (frame && frame.vh) || 760;

      const stageRect = () => {
        const el = stageRef.current;
        if (!el) return null;
        return el.getBoundingClientRect();
      };

      const toPage = (clientX, clientY) => {
        // Prefer the picture that is actually on screen: its natural size and
        // the letterboxed box inside the <img> give an exact mapping even when
        // the host's reported viewport lags behind.
        const img = imgRef.current;
        if (img && img.naturalWidth > 0 && img.getBoundingClientRect().width > 0) {
          const r = img.getBoundingClientRect();
          const natW = img.naturalWidth;
          const natH = img.naturalHeight;
          const s = Math.min(r.width / natW, r.height / natH);
          const drawW = natW * s;
          const drawH = natH * s;
          const left = r.left + (r.width - drawW) / 2;
          const top = r.top + (r.height - drawH) / 2;
          const x = (clientX - left) / s;
          const y = (clientY - top) / s;
          if (x < 0 || y < 0 || x > natW || y > natH) return null;
          return { x: Math.round(x), y: Math.round(y) };
        }
        const rect = stageRect();
        if (!rect || rect.width < 8 || rect.height < 8) return null;
        const scale = Math.min(rect.width / vw, rect.height / vh);
        if (!isFinite(scale) || scale <= 0) return null;
        const offX = (rect.width - vw * scale) / 2;
        const offY = (rect.height - vh * scale) / 2;
        const x = (clientX - rect.left - offX) / scale;
        const y = (clientY - rect.top - offY) / scale;
        if (x < 0 || y < 0 || x > vw || y > vh) return null;
        return { x: Math.round(x), y: Math.round(y) };
      };

      // Keep the emulated viewport matched to the pane size so text stays crisp.
      React.useEffect(() => {
        const el = stageRef.current;
        if (!el || typeof ResizeObserver === "undefined") return;
        let timer = 0;
        const sync = () => {
          const rect = el.getBoundingClientRect();
          // A hidden or collapsed pane measures ~0: posting that would drag the
          // emulated viewport down to the 360x320 floor and every later frame
          // would arrive blurry and upscaled.
          if (!el.isConnected || el.offsetParent === null) return;
          if (rect.width < 240 || rect.height < 240) return;
          const w = Math.max(360, Math.round(rect.width));
          const hgt = Math.max(320, Math.round(rect.height));
          const key = w + "x" + hgt;
          if (key === lastSize.current) return;
          lastSize.current = key;
          post("/viewport", { width: w, height: hgt }).catch(() => {});
        };
        const ro = new ResizeObserver(() => {
          clearTimeout(timer);
          timer = setTimeout(sync, 260);
        });
        ro.observe(el);
        timer = setTimeout(sync, 400);
        return () => {
          clearTimeout(timer);
          ro.disconnect();
        };
      }, []);

      // If the host is still casting an old viewport size, ask it to match the pane
      // again so the picture fills the stage instead of leaving grey bands.
      const lastVpPost = React.useRef(0);
      React.useEffect(() => {
        if (!frame) return;
        const stage = stageRef.current;
        const img = imgRef.current;
        if (!stage) return;
        const rect = stage.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) return;
        const natW = img && img.naturalWidth > 0 ? img.naturalWidth : frame.vw || 900;
        const natH = img && img.naturalHeight > 0 ? img.naturalHeight : frame.vh || 760;
        const want = rect.width / rect.height;
        const have = natW / natH;
        if (!isFinite(have) || have <= 0) return;
        if (Math.abs(want - have) / have < 0.015) return;
        const now = Date.now();
        if (now - lastVpPost.current < 900) return;
        lastVpPost.current = now;
        post("/viewport", { width: Math.round(rect.width), height: Math.round(rect.height) }).catch(() => {});
      }, [frame]);

      const launch = React.useCallback(() => {
        setBusy(true);
        setError("");
        const rect = stageRef.current ? stageRef.current.getBoundingClientRect() : null;
        const width = rect ? Math.max(360, Math.round(rect.width)) : 900;
        const height = rect ? Math.max(320, Math.round(rect.height)) : 760;
        post("/launch", { viewport: { width, height } })
          .then((r) => {
            if (r && r.status) setStatus(r.status);
            if (r && r.ok === false) setError(r.error || "启动失败");
          })
          .catch((e) => setError(String(e)))
          .finally(() => setBusy(false));
      }, [setStatus]);

      const reload = () =>
        post("/navigate", { url: "https://www.doubao.com/chat/" })
          .then(() => setNote(""))
          .catch(() => {});

      const harvest = () => {
        setBusy(true);
        post("/harvest", { limit: 8 })
          .then((r) => setNote(r && r.saved ? `已保存 ${r.saved.length} 张图片` : "没有可保存的图片"))
          .catch(() => {})
          .finally(() => setBusy(false));
      };

      const openBrowser = () => post("/launch", { restart: false }).catch(() => {});

      const closeBrowser = () => post("/close", {}).catch(() => {});

      const mouseSend = (type, e, extra) => {
        const pt = toPage(e.clientX, e.clientY);
        if (!pt) return;
        post("/input", Object.assign({ type: "mouse", event: type, x: pt.x, y: pt.y, modifiers: 0 }, extra || {})).catch(
          () => {},
        );
      };

      const onStageMouseDown = (e) => {
        if (e.button !== 0) return;
        dragging.current = true;
        keyRef.current && keyRef.current.focus({ preventScroll: true });
        mouseSend("mousePressed", e, { button: "left", buttons: 1, clickCount: 1 });
        e.preventDefault();
      };

      const onStageMouseMove = (e) => {
        mouseSend(dragging.current ? "mouseMoved" : "mouseMoved", e, {
          button: dragging.current ? "left" : "none",
          buttons: dragging.current ? 1 : 0,
        });
      };

      const onStageMouseUp = (e) => {
        if (!dragging.current) return;
        dragging.current = false;
        mouseSend("mouseReleased", e, { button: "left", buttons: 0, clickCount: 1 });
      };

      const onWheel = (e) => {
        const pt = toPage(e.clientX, e.clientY);
        if (!pt) return;
        post("/input", {
          type: "mouse",
          event: "mouseWheel",
          x: pt.x,
          y: pt.y,
          deltaX: Math.round(e.deltaX || 0),
          deltaY: Math.round(e.deltaY || 0),
        }).catch(() => {});
        e.preventDefault();
      };

      const sendKey = (key) => post("/input", { type: "key", key }).catch(() => {});

      const onKeyDown = (e) => {
        if (composing.current) return;
        if (SPECIAL_KEYS.has(e.key)) {
          e.preventDefault();
          sendKey(e.key);
          return;
        }
        if ((e.ctrlKey || e.metaKey) && (e.key === "v" || e.key === "c" || e.key === "a" || e.key === "z")) {
          // let the textarea handle native paste/copy; only plain typing is forwarded
          return;
        }
      };

      const flushText = (value) => {
        const text = String(value || "");
        if (!text) return;
        post("/input", { type: "text", text }).catch(() => {});
      };

      const onTextInput = (e) => {
        const value = e.target.value;
        if (!value) return;
        if (composing.current) return;
        e.target.value = "";
        flushText(value);
      };

      const onCompositionStart = () => {
        composing.current = true;
      };

      const onCompositionEnd = (e) => {
        composing.current = false;
        const value = e && e.data ? String(e.data) : "";
        if (keyRef.current) keyRef.current.value = "";
        flushText(value);
      };

      const onPaste = (e) => {
        const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
        if (!text) return;
        e.preventDefault();
        flushText(text);
      };

      const statusText = status
        ? status.browser
          ? status.loggedIn
            ? "已登录"
            : "未登录"
          : "未启动"
        : "连接中…";
      const live = !!(status && status.browser);
      const pillClass = "dsh-doubao-pill" + (live ? (status.loggedIn ? " ok" : " warn") : "");

      return h(
        "div",
        { className: "dsh-doubao-root" },
        h(
          "div",
          { className: "dsh-doubao-bar" },
          h(
            "div",
            { className: "dsh-doubao-brand" },
            h(
              "span",
              { className: pillClass, title: (status && (status.title || statusText)) || statusText },
              h("span", { className: "dot" }),
              h("span", { className: "txt" }, statusText),
            ),
          ),
          h(
            "span",
            { className: "dsh-doubao-pagetitle", title: (status && status.title) || "" },
            (status && status.title) || "",
          ),
          live
            ? h(
                "div",
                { className: "dsh-doubao-actions" },
                h(
                  "button",
                  { className: "dsh-doubao-ico", onClick: harvest, disabled: busy, title: "把画面里的图存到工作区" },
                  h(IconSave, null),
                ),
                h("button", { className: "dsh-doubao-ico", onClick: reload, title: "刷新豆包首页" }, h(IconReload, null)),
                h(
                  "button",
                  { className: "dsh-doubao-ico", onClick: openBrowser, title: "在桌面重开一个可见的浏览器窗口" },
                  h(IconExternal, null),
                ),
                h(
                  "button",
                  { className: "dsh-doubao-ico danger", onClick: closeBrowser, title: "关闭后台浏览器（登录态保留）" },
                  h(IconClose, null),
                ),
              )
            : h(
                "button",
                { className: "dsh-doubao-btn primary", onClick: launch, disabled: busy },
                busy ? "启动中…" : "启动",
              ),
        ),
        h(
          "div",
          {
            className: "dsh-doubao-stage",
            ref: stageRef,
            tabIndex: 0,
            onMouseDown: onStageMouseDown,
            onMouseMove: onStageMouseMove,
            onMouseUp: onStageMouseUp,
            onMouseLeave: onStageMouseUp,
            onWheel: onWheel,
            onKeyDown,
            style: { cursor: frame ? "default" : "progress" },
          },
          frame
            ? h("img", {
                className: "dsh-doubao-img",
                ref: imgRef,
                src: frame.src,
                alt: "豆包画面",
                draggable: false,
              })
            : h(
                "div",
                { className: "dsh-doubao-empty" },
                h("div", { className: "clogo" }, h(DoubaoIcon, null)),
                h("div", { className: "big" }, live ? "正在连接画面…" : "豆包还没启动"),
                h(
                  "div",
                  { className: "sub" },
                  live
                    ? "如果一直没画面，点右上角的刷新图标。"
                    : "点右上角「启动」：用一个独立的 Edge 用户目录打开豆包，登录一次后长期免登录。",
                ),
              ),
          busy ? h("div", { className: "dsh-doubao-spin" }, h("div", { className: "ring" })) : null,
          h("textarea", {
            className: "dsh-doubao-kbd",
            ref: keyRef,
            autoComplete: "off",
            autoCorrect: "off",
            spellCheck: false,
            onInput: onTextInput,
            onCompositionStart,
            onCompositionEnd,
            onPaste,
            onKeyDown,
          }),
        ),
        live && status && !status.loggedIn
          ? h(
              "div",
              { className: "dsh-doubao-note" },
              "未登录：直接在这个面板里点「登录」扫码或手机号登录一次，登录状态会保存在独立用户目录里，下次不用再登。",
            )
          : null,
        error ? h("div", { className: "dsh-doubao-note dsh-doubao-err" }, error) : null,
        note
          ? h("div", { className: "dsh-doubao-note" + (/^已保存/.test(String(note)) ? " ok" : "") }, note)
          : null,
        live
          ? h(
              "div",
              { className: "dsh-doubao-foot" },
              h("span", null, "点画面可直接操作"),
              h("span", { className: "sep" }, "·"),
              h("span", null, "可直接打字"),
              h("span", { className: "sep" }, "·"),
              h("span", null, "登录一次长期有效"),
            )
          : null,
      );
    }

    function DoubaoIcon() {
      return h(
        "svg",
        { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
        h("rect", { x: 1.5, y: 2.5, width: 13, height: 9.5, rx: 2, stroke: "currentColor", strokeWidth: 1.4 }),
        h("path", { d: "M5 14.2h6", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
        h("circle", { cx: 8, cy: 7.2, r: 2.1, stroke: "currentColor", strokeWidth: 1.4 }),
      );
    }

    const icoProps = { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true };
    const stroke = { stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round" };

    function IconReload() {
      return h(
        "svg",
        icoProps,
        h("path", { d: "M13.2 8a5.2 5.2 0 1 1-1.63-3.77", ...stroke }),
        h("path", { d: "M13.4 2.4v3.3h-3.3", ...stroke }),
      );
    }

    function IconSave() {
      return h(
        "svg",
        icoProps,
        h("path", { d: "M8 2.2v7", ...stroke }),
        h("path", { d: "M5.1 6.5 8 9.4l2.9-2.9", ...stroke }),
        h("path", { d: "M2.9 12.6h10.2", ...stroke }),
      );
    }

    function IconExternal() {
      return h(
        "svg",
        icoProps,
        h("rect", { x: 2.2, y: 3.4, width: 8.4, height: 8.4, rx: 1.8, ...stroke }),
        h("path", { d: "M9.6 2.6h3.8v3.8", ...stroke }),
        h("path", { d: "M13.4 2.6 8.4 7.6", ...stroke }),
      );
    }

    function IconClose() {
      return h("svg", icoProps, h("path", { d: "M4.2 4.2l7.6 7.6", ...stroke }), h("path", { d: "M11.8 4.2l-7.6 7.6", ...stroke }));
    }

    function ensureStyle() {
      if (typeof document === "undefined") return () => {};
      if (document.getElementById(STYLE_ID)) return () => {};
      const tag = document.createElement("style");
      tag.id = STYLE_ID;
      tag.dataset.plugin = "dsh-doubao";
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => {
        try {
          tag.remove();
        } catch {}
      };
    }

    function mountPane(ctx) {
      let sidebar = null;
      let tabs = null;
      try {
        sidebar = typeof ctx.get === "function" ? ctx.get("sidebarRight") : undefined;
        tabs = typeof ctx.get === "function" ? ctx.get("sidebarRightTabs") : undefined;
      } catch {
        sidebar = null;
        tabs = null;
      }
      if (!sidebar || !tabs) return () => {};

      const disposers = [];
      const disposeType = tabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        keepMounted: true,
        priority: "extension",
        title: () => "豆包",
        guide: [{ id: "doubao-pane", order: 88, title: () => "豆包", icon: DoubaoIcon }],
      });
      disposers.push(() => {
        try {
          disposeType();
        } catch {}
      });

      const disposeBody = ctx.slots.register(
        {
          name: "sidebar.right.pane.tab",
          key: TAB_ID,
          inject: () => ({ ctx, sidebar }),
        },
        DoubaoPane,
      );
      disposers.push(() => {
        try {
          disposeBody();
        } catch {}
      });

      // When a doubao_* tool runs, bring the pane forward so the user sees the page.
      let closeProbe = () => {};
      try {
        let es = null;
        let opened = false;
        const connect = () => {
          try {
            es = new EventSource(API + "/stream");
          } catch {
            return;
          }
          es.addEventListener("tool", () => {
            if (opened) return;
            opened = true;
            try {
              sidebar.openTab(TAB_KIND);
            } catch {}
          });
          es.addEventListener("error", () => {
            try {
              es.close();
            } catch {}
            es = null;
            opened = true; // stop retry storms; the pane's own stream is what matters
          });
        };
        connect();
        closeProbe = () => {
          try {
            es && es.close();
          } catch {}
        };
      } catch {}
      disposers.push(closeProbe);

      return () => {
        for (const d of disposers) {
          try {
            d();
          } catch {}
        }
      };
    }

    function apply(ctx) {
      try {
        const disposeStyle = ensureStyle();
        if (typeof ctx.effect === "function") ctx.effect(() => disposeStyle);

        const off = { current: null };
        if (typeof ctx.inject === "function") {
          ctx.inject(["sidebarRight", "sidebarRightTabs", "slots"], (c) => {
            const teardown = mountPane(c);
            off.current = teardown;
            if (typeof c.effect === "function") c.effect(() => teardown);
            return teardown;
          });
        }
      } catch (err) {
        try {
          console.error("[dsh-doubao] client apply failed:", err);
        } catch {}
      }
    }

    return {
      apply,
      name: "dsh-doubao",
      inject: ["slots"],
    };
  },
});
