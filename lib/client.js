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
.dsh-doubao-bar { display:flex; align-items:center; gap:6px; padding:6px 8px; flex:0 0 auto;
  background: var(--dsw-alias-bg-module-platform, #f9fafb);
  border-bottom:1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12)); font-size:12px; }
.dsh-doubao-title { font-weight:600; margin-right:4px; white-space:nowrap; }
.dsh-doubao-dot { width:7px; height:7px; border-radius:50%; background:#c9ced6; flex:0 0 auto; }
.dsh-doubao-dot.on { background:#22c55e; }
.dsh-doubao-dot.warn { background:#f59e0b; }
.dsh-doubao-bar .grow { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  color: var(--dsw-alias-label-secondary, #60656d); font-size:11px; }
.dsh-doubao-btn { appearance:none; border:1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.12));
  background: transparent; color: inherit; border-radius:6px; padding:3px 8px; font-size:12px; cursor:pointer;
  white-space:nowrap; line-height:18px; }
.dsh-doubao-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06)); }
.dsh-doubao-btn.primary { background: var(--dsw-alias-state-business-primary, #4176e6); color:#fff;
  border-color: transparent; }
.dsh-doubao-stage { position:relative; flex:1 1 auto; min-height:0; overflow:hidden; background:#e9edf2;
  outline:none; cursor:default; }
.dsh-doubao-stage.dark { background:#111418; }
.dsh-doubao-img { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%);
  max-width:100%; max-height:100%; width:auto; height:auto; display:block; pointer-events:none;
  image-rendering:auto; user-select:none; }
.dsh-doubao-empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  flex-direction:column; gap:10px; text-align:center; padding:20px; color:#5b6472; }
.dsh-doubao-empty .big { font-size:13px; font-weight:600; color:#2b3340; }
.dsh-doubao-empty .sub { font-size:12px; line-height:1.6; max-width:34em; }
.dsh-doubao-kbd { position:absolute; left:0; bottom:0; width:1px; height:1px; opacity:0; border:0;
  padding:0; margin:0; resize:none; overflow:hidden; }
.dsh-doubao-note { flex:0 0 auto; padding:5px 9px; font-size:11px; line-height:1.5;
  background: var(--dsw-alias-state-warn-tertiary, #fef5e7); color: var(--dsw-alias-state-warn-label, #dd8629);
  border-top:1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.10)); }
.dsh-doubao-err { color:#b42318; background:#fef3f2; }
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
      const dotClass = !status ? "dsh-doubao-dot" : status.browser ? (status.loggedIn ? "on" : "warn") : "";

      return h(
        "div",
        { className: "dsh-doubao-root" },
        h(
          "div",
          { className: "dsh-doubao-bar" },
          h("span", { className: "dsh-doubao-title" }, "豆包"),
          h("span", { className: dotClass, title: statusText }),
          h("span", { className: "grow", title: (status && status.title) || "" }, statusText),
          status && status.browser
            ? null
            : h(
                "button",
                { className: "dsh-doubao-btn primary", onClick: launch, disabled: busy },
                busy ? "启动中…" : "启动",
              ),
          status && status.browser ? h("button", { className: "dsh-doubao-btn", onClick: reload }, "刷新") : null,
          status && status.browser ? h("button", { className: "dsh-doubao-btn", onClick: harvest }, "存图") : null,
          status && status.browser
            ? h("button", { className: "dsh-doubao-btn", onClick: openBrowser, title: "重开浏览器窗口" }, "重开")
            : null,
          status && status.browser
            ? h("button", { className: "dsh-doubao-btn", onClick: closeBrowser, title: "关闭后台浏览器（登录态保留）" }, "关闭")
            : null,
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
            ? h("img", { className: "dsh-doubao-img", src: frame.src, alt: "豆包画面", draggable: false })
            : h(
                "div",
                { className: "dsh-doubao-empty" },
                h("div", { className: "big" }, status && status.browser ? "正在连接画面…" : "豆包还没启动"),
                h(
                  "div",
                  { className: "sub" },
                  status && status.browser
                    ? "如果长时间没有画面，点一下「重开」。"
                    : "点上面的「启动」按钮：会用一个独立的 Edge 用户目录打开豆包，登录一次后长期有效。",
                ),
              ),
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
        status && status.browser && !status.loggedIn
          ? h(
              "div",
              { className: "dsh-doubao-note" },
              "未登录：直接在这个面板里点「登录」扫码或手机号登录一次，登录状态会保存在独立用户目录里，下次不用再登。",
            )
          : null,
        error ? h("div", { className: "dsh-doubao-note dsh-doubao-err" }, error) : null,
        note ? h("div", { className: "dsh-doubao-note" }, note) : null,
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
