/**
 * @solo-cockpit/dsh-workbench 浏览器端极薄外壳：
 * 1. 注册左侧导航栏入口（sidebar.panellist）并挂动态审批/异常红点徽标（0 Token 轻量轮询）；
 * 2. 注册右侧主画布工作台（main），点开时自动唤醒本机 Hub 并同源嵌入完整 solo-cockpit 平铺大屏；
 * 3. 与宿主完全解耦：若宿主槽位未来调整，独立 3721 网页永远不受影响。
 */
window.__ModuleLoader__.load({
  id: "@solo-cockpit/dsh-workbench",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    const { useEffect, useState, useSyncExternalStore } = React;
    const h = React.createElement;

    const NS = "solo-cockpit-workbench";
    const PANEL_ID = "solo-cockpit";
    const PANEL_ORDER = 4;
    const API_BASE = "/api/solo-cockpit";
    const STYLE_ID = "solo-cockpit-workbench-style";

    const ZH_DICT = {
      "sidebar.title": "联调工作台",
      "loading.title": "正在唤醒指挥中心…",
      "loading.desc": "首次打开将自动在后台拉起本机 Hub 与 AI 引擎节点，通常需要 2～6 秒。",
      "error.title": "无法连接指挥中心",
      "action.retry": "重试唤醒",
      "action.openStandalone": "独立浏览器打开",
    };
    const EN_DICT = {
      "sidebar.title": "联调工作台",
      "loading.title": "Waking Command Center…",
      "loading.desc": "Starting local Hub and runner nodes automatically (usually 2-6s).",
      "error.title": "Could not connect to Command Center",
      "action.retry": "Retry",
      "action.openStandalone": "Open Standalone",
    };
    const LOCALES = {
      zh: ZH_DICT,
      "zh-CN": ZH_DICT,
      en: EN_DICT,
      "en-US": EN_DICT,
    };

    function pageBaseHref() {
      const doc = globalThis.document;
      if (!doc || typeof doc.baseURI !== "string" || !doc.baseURI) return undefined;
      try {
        const u = new URL(doc.baseURI);
        if (!u.pathname.endsWith("/")) u.pathname += "/";
        return u.href;
      } catch {
        return undefined;
      }
    }

    function resolveApiUrl(path) {
      if (typeof path !== "string" || path.charAt(0) !== "/" || path.charAt(1) === "/") return path;
      const base = pageBaseHref();
      if (!base) return path;
      try {
        return new URL(path.slice(1), base).href;
      } catch {
        return path;
      }
    }

    async function callApi(path, opts) {
      const request = Object.assign({}, opts || {}, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const method = String(request.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        request.headers = Object.assign(
          { "content-type": "application/json" },
          request.headers || {},
          { "x-solo-cockpit-workbench": "1" }
        );
        if (request.body === undefined) request.body = "{}";
      }
      const res = await fetch(resolveApiUrl(API_BASE + path), request);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    }

    function ensureStyle() {
      if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = [
        ".scw-main-panel{box-sizing:border-box;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;background:#0d1117;color:#e6edf3;}",
        ".scw-iframe{flex:1;width:100%;height:100%;min-height:0;border:0;display:block;background:#0d1117;}",
        ".scw-icon-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;line-height:1;}",
        ".scw-badge{position:absolute;top:-5px;right:-7px;min-width:14px;height:14px;padding:0 3px;border-radius:999px;background:#f85149;color:#ffffff;font-size:9px;font-weight:700;line-height:14px;text-align:center;box-shadow:0 0 0 1.5px rgba(13,17,23,0.9);pointer-events:none;}",
        ".scw-dot-live{position:absolute;bottom:-2px;right:-3px;width:6px;height:6px;border-radius:999px;background:#3fb950;box-shadow:0 0 0 1.5px rgba(13,17,23,0.9);pointer-events:none;}",
        ".scw-state-box{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:32px;text-align:center;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;}",
        ".scw-spinner{width:28px;height:28px;border:2.5px solid rgba(88,166,255,0.22);border-top-color:#58a6ff;border-radius:50%;animation:scw-spin 0.85s linear infinite;}",
        "@keyframes scw-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}",
        ".scw-title{font-size:15px;font-weight:600;color:#e6edf3;margin:0;}",
        ".scw-desc{font-size:12px;color:#8b949e;max-width:420px;line-height:1.6;margin:0;}",
        ".scw-actions{display:flex;gap:8px;margin-top:4px;}",
        ".scw-btn{padding:6px 14px;border-radius:6px;font-size:12px;font-weight:500;cursor:pointer;border:1px solid #30363d;background:#161b22;color:#e6edf3;}",
        ".scw-btn-primary{background:#1f6feb;border-color:#1f6feb;color:#ffffff;}",
        ".scw-btn:hover{opacity:0.92;}",
      ].join("\n");
      document.head.appendChild(style);
    }

    // 轻量状态仓库（带快照引用缓存，严格满足 React useSyncExternalStore 稳定性要求）
    function createStatusStore() {
      let snapshot = {
        hubAlive: false,
        onlineNodes: 0,
        pendingApprovals: 0,
        failedTasks: 0,
        activeRooms: 0,
        badgeCount: 0,
        hubUrl: "http://127.0.0.1:3721",
      };
      const listeners = new Set();
      let timer = null;
      let failures = 0;
      let inflight = false;

      const emit = () => {
        for (const fn of listeners) {
          try {
            fn();
          } catch {}
        }
      };

      const schedule = () => {
        if (timer !== null) clearTimeout(timer);
        if (listeners.size === 0) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        const delay = Math.min(30_000, 5000 * Math.pow(2, Math.min(failures, 3)));
        timer = setTimeout(() => {
          timer = null;
          void refresh();
        }, delay);
      };

      async function refresh() {
        if (inflight) return snapshot;
        inflight = true;
        try {
          const data = await callApi("/status");
          failures = 0;
          const next = {
            hubAlive: Boolean(data.hubAlive),
            onlineNodes: Number(data.onlineNodes || 0),
            pendingApprovals: Number(data.pendingApprovals || 0),
            failedTasks: Number(data.failedTasks || 0),
            activeRooms: Number(data.activeRooms || 0),
            badgeCount: Number(data.badgeCount || 0),
            hubUrl: String(data.hubUrl || "http://127.0.0.1:3721"),
          };
          if (
            next.hubAlive !== snapshot.hubAlive ||
            next.onlineNodes !== snapshot.onlineNodes ||
            next.pendingApprovals !== snapshot.pendingApprovals ||
            next.failedTasks !== snapshot.failedTasks ||
            next.activeRooms !== snapshot.activeRooms ||
            next.badgeCount !== snapshot.badgeCount ||
            next.hubUrl !== snapshot.hubUrl
          ) {
            snapshot = next;
            emit();
          }
        } catch {
          failures++;
        } finally {
          inflight = false;
          schedule();
        }
        return snapshot;
      }

      const onVis = () => {
        if (typeof document !== "undefined" && document.visibilityState === "visible" && listeners.size > 0) {
          void refresh();
        }
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVis);
      }

      return {
        getSnapshot: () => snapshot,
        refresh,
        subscribe: (fn) => {
          listeners.add(fn);
          if (listeners.size === 1) void refresh();
          return () => {
            listeners.delete(fn);
            if (listeners.size === 0 && timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
          };
        },
        destroy: () => {
          listeners.clear();
          if (timer !== null) clearTimeout(timer);
          timer = null;
          if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVis);
          }
        },
      };
    }

    function GridIconSvg(size) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: "1.8",
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("rect", { x: "3", y: "3", width: "7.5", height: "7.5", rx: "1.6" }),
        h("rect", { x: "13.5", y: "3", width: "7.5", height: "7.5", rx: "1.6" }),
        h("rect", { x: "3", y: "13.5", width: "7.5", height: "7.5", rx: "1.6" }),
        h("rect", { x: "13.5", y: "13.5", width: "7.5", height: "7.5", rx: "1.6" })
      );
    }

    function createComponents(statusStore) {
      function CockpitSidebarIcon(props) {
        const size = props && typeof props.size === "number" ? props.size : 16;
        const st = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot);
        const badgeText = st.badgeCount > 99 ? "99+" : String(st.badgeCount);
        const title =
          st.badgeCount > 0
            ? `联调工作台 · 指挥中心（${st.pendingApprovals} 条待审批，${st.failedTasks} 条异常）`
            : st.hubAlive
              ? `联调工作台 · 指挥中心（${st.onlineNodes} 台电脑在线）`
              : "联调工作台 · 指挥中心（点击自动唤醒）";
        return h(
          "span",
          { className: "scw-icon-wrap", title },
          GridIconSvg(size),
          st.badgeCount > 0
            ? h("span", { className: "scw-badge" }, badgeText)
            : st.hubAlive
              ? h("span", { className: "scw-dot-live" })
              : null
        );
      }

      function CockpitWorkbenchPanel(props) {
        const t = (props && typeof props.t === "function") ? props.t : (k) => LOCALES["zh-CN"][k] || k;
        const [phase, setPhase] = useState("booting"); // booting | ready | error
        const [errMsg, setErrMsg] = useState("");
        const [nonce, setNonce] = useState(0);

        useEffect(() => {
          let cancelled = false;
          setPhase("booting");
          setErrMsg("");
          callApi("/ensure-hub", { method: "POST" })
            .then(() => {
              if (cancelled) return;
              void statusStore.refresh();
              setPhase("ready");
            })
            .catch((err) => {
              if (cancelled) return;
              setErrMsg(err instanceof Error ? err.message : String(err));
              setPhase("error");
            });
          return () => {
            cancelled = true;
          };
        }, [nonce]);

        if (phase === "booting") {
          return h(
            "div",
            { className: "scw-main-panel" },
            h(
              "div",
              { className: "scw-state-box" },
              h("div", { className: "scw-spinner" }),
              h("p", { className: "scw-title" }, t("loading.title")),
              h("p", { className: "scw-desc" }, t("loading.desc"))
            )
          );
        }

        if (phase === "error") {
          return h(
            "div",
            { className: "scw-main-panel" },
            h(
              "div",
              { className: "scw-state-box" },
              h("p", { className: "scw-title" }, t("error.title")),
              h("p", { className: "scw-desc" }, errMsg),
              h(
                "div",
                { className: "scw-actions" },
                h(
                  "button",
                  { type: "button", className: "scw-btn scw-btn-primary", onClick: () => setNonce((n) => n + 1) },
                  t("action.retry")
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "scw-btn",
                    onClick: () => {
                      void callApi("/open-standalone", { method: "POST" }).catch(() => {});
                    },
                  },
                  t("action.openStandalone")
                )
              )
            )
          );
        }

        const appUrl = resolveApiUrl(API_BASE + "/app/");
        return h(
          "div",
          { className: "scw-main-panel" },
          h("iframe", {
            key: nonce,
            src: appUrl,
            title: t("sidebar.title"),
            className: "scw-iframe",
            allow: "clipboard-read; clipboard-write",
          })
        );
      }

      return { CockpitSidebarIcon, CockpitWorkbenchPanel };
    }

    const inject = ["slots", "locale"];

    function apply(ctx) {
      ensureStyle();
      const statusStore = createStatusStore();
      const { CockpitSidebarIcon, CockpitWorkbenchPanel } = createComponents(statusStore);

      ctx.effect(() => {
        if (ctx.locale && typeof ctx.locale.register === "function") {
          return ctx.locale.register(NS, LOCALES);
        }
        return () => {};
      }, "solo-cockpit-workbench: locale");

      let offMain = null;
      let offSidebar = null;
      let layoutService = null;

      if (typeof ctx.inject === "function") {
        ctx.inject(["layout"], (scoped) => {
          layoutService = scoped.layout;
        });
      }

      const clearSlots = () => {
        const disposers = [offSidebar, offMain];
        offSidebar = offMain = null;
        for (const dispose of disposers) {
          try { dispose?.(); } catch {}
        }
      };

      const mountSlots = () => {
        if (!ctx.slots || typeof ctx.slots.register !== "function") return clearSlots;
        const bindT = () => (ctx.locale && typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : (k) => LOCALES["zh-CN"][k] || k);
        if (!offMain) {
          const res = ctx.slots.register(
            {
              name: "main",
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ t: bindT() }),
            },
            (ownerProps) => h(CockpitWorkbenchPanel, ownerProps)
          );
          offMain = typeof res === "function" ? res : () => {};
        }
        if (!offSidebar) {
          const res = ctx.slots.register(
            {
              name: "sidebar.panellist",
              id: PANEL_ID,
              order: PANEL_ORDER,
              label: () => {
                const v = bindT()("sidebar.title");
                return !v || v === "sidebar.title" || v.endsWith(".sidebar.title") ? "联调工作台" : v;
              },
              locale: NS,
            },
            (ownerProps) => h(CockpitSidebarIcon, ownerProps)
          );
          offSidebar = typeof res === "function" ? res : () => {};
        }
        return clearSlots;
      };

      if (ctx.slots && typeof ctx.slots.inject === "function") {
        ctx.slots.inject("sidebar.panellist", mountSlots);
      } else {
        mountSlots();
      }

      ctx.effect(() => () => {
        try {
          if (layoutService?.panelInfo?.getSnapshot?.()?.activePanelId === PANEL_ID && typeof layoutService.selectPanel === "function") {
            layoutService.selectPanel(null);
          }
        } catch {}
        clearSlots();
        statusStore.destroy();
      }, "solo-cockpit-workbench: cleanup");
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.resolveApiUrl = resolveApiUrl;
    return module.exports;
  },
});
