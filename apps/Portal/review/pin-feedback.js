// Vendored from the pin-feedback overlay (feedback.js, commit 8220895). ControlPilot loads it only when review pins are on.
// Local change: the overlay sits above full-screen views and moves into an open modal <dialog> (see hostIn).
// pin-feedback overlay: point at an element, write a note, see every note on this page as a
// numbered pin, and reply to it in a thread. One script tag, no build:
//
//   <script src="feedback.js" defer></script>                      same-origin /__feedback
//   <script src="https://fb.example.com/feedback.js" data-endpoint="https://fb.example.com/__feedback"
//           data-site="my-site" defer></script>                     a shared feedback Worker
//
// Optional attributes: data-build (the build stamp comments are written on), data-version (this
// copy's version number; deploy.sh sets both and serves the kept versions under /v/<n>/), data-right
// (dock offset from the right edge in px). A site can describe where you are with hooks, set before
// this script runs: window.PinFeedback = { route(), screen(), demo(), href(c) } (see README.md).
// Port of agentic-consulting's site-feedback overlay (PR #200).
(() => {
  const ds = (document.currentScript && document.currentScript.dataset) || {};
  const ENDPOINT = (ds.endpoint || "/__feedback").replace(/\/$/, "");
  const SITE = ds.site || "";
  const KEY = `pin-feedback:key${SITE ? `:${SITE}` : ""}`;
  const BUILD = ds.build || "";
  const VERSION = Number(ds.version) || 0;
  // A kept version lives under /v/<n>/; the newest also at /. Comments name pages without it.
  const BASE = (/^\/v\/\d+(?=\/)/.exec(location.pathname) || [""])[0];
  const RIGHT = Number(ds.right) || 12;
  // data-auth="name": a server without passwords; people type their name, sent URI-encoded as the key.
  const BY_NAME = ds.auth === "name";
  const LIST = ds.list !== "off";
  const hooks = window.PinFeedback || {};
  const hook = (name, fallback) => { try { const v = hooks[name] && hooks[name](); return typeof v === "string" ? v : fallback; } catch { return fallback; } };
  const POLL_MS = 20000;
  const ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
  const ICON_PLUS = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;
  // Shadow-root styles: the prototype's CSS can't reach the overlay, nor the overlay the prototype.
  // Dark chrome like the prototype's own "Prototype" pill, so it reads as a tool, not as product UI.
  const STYLE = `
:host{all:initial}
*{box-sizing:border-box}
.fb{font:13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1a1d24;-webkit-text-size-adjust:100%}
button,input,textarea{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid #ffab94;outline-offset:2px}
[hidden]{display:none!important}
.sp{flex:1}
.muted{color:#8c94a3}.small{font-size:12px}
.dock{position:fixed;right:var(--pf-right,12px);bottom:12px;z-index:3;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:calc(100vw - 24px)}
.pill{display:flex;gap:6px;align-items:center;height:32px;border-radius:99px;border:1px solid #2f343d;background:#1f232a;color:#fff;padding:0 14px;font-weight:600;box-shadow:0 4px 14px rgba(0,0,0,.2)}
.pill .n{background:#cf4222;color:#fff;border-radius:99px;padding:0 6px;font-size:11px;min-width:18px;text-align:center}
.sheet{width:340px;max-width:calc(100vw - 24px);max-height:min(70vh,560px);display:flex;flex-direction:column;background:#1f232a;color:#e8eaee;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.35);overflow:hidden}
.sheet-h,.card-h{display:flex;align-items:center;gap:8px;padding:10px 12px 6px}
.sheet-h.in{padding:0}
.sheet-b{padding:6px 12px 12px;display:flex;flex-direction:column;gap:10px;min-height:0;overflow:auto}
.list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.item{display:grid;grid-template-columns:22px 1fr;gap:8px;width:100%;text-align:left;background:#2a2f38;border:0;border-radius:8px;padding:8px 10px;color:#e8eaee}
.item:hover{background:#2f353f}
.item.resolved{opacity:.55}
.item .no{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#cf4222;color:#fff;font-size:11px;font-weight:700}
.item.resolved .no{background:#5f6876}
.item .t{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.item .m{display:block;color:#9aa2b0;font-size:11.5px;margin-top:2px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:#c9ced8;font-size:12px}
.row a{color:#ffab94}
.row label{display:inline-flex;gap:6px;align-items:center;cursor:pointer}
.link{background:none;border:0;padding:0;color:#ffab94;text-decoration:underline}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:34px;padding:0 14px;border-radius:8px;border:1px solid #3a404b;background:#2a2f38;color:#fff;font-weight:600;font-size:13px;white-space:nowrap}
.btn:hover{background:#353b46}
.btn.primary{background:#cf4222;border-color:#cf4222}
.btn.primary:hover{background:#b8381a}
.btn:disabled{opacity:.5;cursor:default}
.x{background:none;border:0;color:#c9ced8;width:28px;height:28px;margin:-4px -6px -4px 0;font-size:20px;line-height:1;border-radius:6px}
.x:hover{background:#2f353f;color:#fff}
label.f{display:flex;flex-direction:column;gap:4px;color:#c9ced8;font-size:12px}
input[type=password],input[type=text],textarea{width:100%;border:1px solid #3a404b;background:#14171c;color:#fff;border-radius:8px;padding:8px 10px;font-size:16px}
textarea{min-height:96px;resize:vertical}
input[type=password]:focus,input[type=text]:focus,textarea:focus{outline:2px solid #cf4222;outline-offset:0;border-color:#cf4222}
.err{margin:0;color:#ffb4a6;border-left:3px solid #f06a4d;padding-left:8px}
p{margin:0}
.quote{color:#9aa2b0;border-left:2px solid #3a404b;padding-left:8px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.note{white-space:pre-wrap;word-break:break-word;font-size:14px;color:#fff}
.tag{font-size:11px;font-weight:600;padding:1px 8px;border-radius:99px;background:#fcece7;color:#b8381a}
.tag.resolved{background:#e3f4e8;color:#15803d}
.v{font-size:10.5px;font-weight:700;padding:0 6px;border-radius:99px;background:#3a404b;color:#c9ced8;margin-left:4px;vertical-align:1px}
.seg{display:flex;background:#14171c;border-radius:8px;padding:2px;gap:2px}
.seg button{flex:1;border:0;background:none;color:#9aa2b0;height:28px;border-radius:6px;font-weight:600;font-size:12.5px}
.seg button.on{background:#2f353f;color:#fff}
.seg .k{color:#ffab94;margin-left:4px}
.grp{display:flex;align-items:center;gap:6px;width:100%;background:none;border:0;padding:6px 2px 2px;color:#c9ced8;font-weight:600;text-align:left}
.grp .c{transform:rotate(-90deg);transition:transform .12s;color:#8c94a3;font-size:10px;width:10px}
.grp[aria-expanded=true] .c{transform:none}
.grp .k{color:#8c94a3;font-weight:500}
.grp .d{color:#8c94a3;font-weight:400;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.verb{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:1px solid #3a404b;background:#2a2f38;color:#fff;border-radius:99px;font-weight:600;font-size:12px}
.verb.old{border-color:#b8381a;color:#ffab94}
.vmenu{list-style:none;margin:0 12px 6px;padding:4px;background:#14171c;border-radius:8px;display:flex;flex-direction:column;gap:2px}
.vmenu a{display:grid;grid-template-columns:16px 1fr;gap:6px;padding:6px 8px;border-radius:6px;color:#e8eaee;text-decoration:none}
.vmenu a:hover{background:#2a2f38}
.vmenu .m{grid-column:2;color:#8c94a3;font-size:11.5px}
.old-note{background:#3a2620;color:#ffcfc2;border-radius:8px;padding:6px 10px;font-size:12px}
.old-note a{color:#ffab94}
.at{color:#ffab94;font-weight:600}
.at.me{background:#cf4222;color:#fff;border-radius:4px;padding:0 3px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#ffab94;flex:none}
.item{position:relative}
.item.new .t{color:#fff;font-weight:600}
.item.new::after{content:"";position:absolute;right:8px;top:10px;width:7px;height:7px;border-radius:50%;background:#ffab94}
.item.ment::after{content:"@";width:auto;height:auto;background:#cf4222;color:#fff;font-size:10px;font-weight:700;padding:0 4px;border-radius:99px;top:8px}
.pill .n.new{background:#ffab94;color:#1f232a}
.pill .n.ment{background:#cf4222;color:#fff}
.pill .n.calm{background:#3a404b;color:#c9ced8}
.newbar{display:flex;align-items:center;gap:8px;font-size:12px;color:#ffcfc2}
.sug{display:flex;gap:4px;flex-wrap:wrap}
.sug button{border:1px solid #3a404b;background:#2a2f38;color:#fff;border-radius:99px;padding:1px 9px;font-size:12px}
.sug button.on{border-color:#ffab94}
.ol{position:fixed;pointer-events:none;z-index:1;outline:2px solid rgba(207,66,34,.85);outline-offset:2px;background:rgba(207,66,34,.06);border-radius:4px;transition:opacity .15s}
.ol.approx{outline-style:dashed}
.hl.flash{transition:opacity .9s ease .4s}
.hl.flash.fade{opacity:0}
.card.center{left:50%!important;top:30%!important;transform:translateX(-50%)}
.banner{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:3;display:flex;align-items:center;gap:12px;padding:6px 6px 6px 14px;background:#1f232a;color:#fff;border-radius:99px;box-shadow:0 8px 24px rgba(0,0,0,.25);max-width:calc(100vw - 24px);font-weight:600}
.banner .btn{height:28px;border-radius:99px}
.hl{position:fixed;pointer-events:none;z-index:1;outline:2px solid #cf4222;outline-offset:1px;background:rgba(207,66,34,.08);border-radius:4px}
.hl>span{position:absolute;left:-2px;bottom:calc(100% + 3px);background:#cf4222;color:#fff;padding:1px 6px;border-radius:4px;font-size:11px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis}
.pin{position:fixed;z-index:1;width:24px;height:24px;transform:translate(-40%,-40%);padding:0;display:grid;place-items:center;border-radius:50% 50% 50% 4px;font-size:11px;font-weight:700;background:#cf4222;color:#fff;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.3)}
.pin.resolved{background:#5f6876}
.pin.approx{border-style:dashed}
.pin.on{z-index:2;outline:2px solid #1f232a;outline-offset:2px}
.pin.pt{transform:translate(-2px,calc(-100% + 2px))}
.pin.ghost{pointer-events:none;opacity:.85}
.pin::after{content:"";position:absolute;inset:-10px}
.card{position:fixed;z-index:4;width:320px;max-width:calc(100vw - 16px);background:#1f232a;color:#e8eaee;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.35);display:flex;flex-direction:column}
.card-b{padding:4px 12px 10px;display:flex;flex-direction:column;gap:8px;max-height:45vh;overflow:auto}
.card-f{display:flex;align-items:center;gap:8px;padding:0 12px 12px}
.thread{list-style:none;margin:0;padding:0 0 0 10px;border-left:2px solid #3a404b;display:flex;flex-direction:column;gap:8px}
.thread .m{color:#9aa2b0;font-size:11.5px}
.thread .t{white-space:pre-wrap;word-break:break-word;color:#e8eaee}
.edited{color:#9aa2b0;font-size:11px;font-style:italic}
.ed{background:none;border:0;color:#9aa2b0;font-size:11.5px;text-decoration:underline;min-height:28px;padding:0 6px}
.ed:hover{color:#fff}
.edit{display:flex;flex-direction:column;gap:6px}
.edit .row{display:flex;gap:8px;justify-content:flex-end}
@media (pointer:coarse){.ed,.edit .btn{min-height:44px;min-width:44px}.ed{font-size:13px}}
textarea.reply{min-height:40px;height:40px;font-size:14px}
textarea.reply:focus{height:72px}
@media (max-width:640px){
  .dock{right:8px;bottom:44px}
  .pill{height:28px;padding:0 10px;font-size:12px}
  .card,.card.center{left:8px!important;right:8px;top:auto!important;bottom:8px;width:auto;max-width:none;transform:none}
  .banner{top:auto;bottom:44px;white-space:nowrap;font-size:12.5px}
  .pin{width:28px;height:28px}
}`;

  const store = {
    get: (k, s = localStorage) => { try { return s.getItem(k) || ""; } catch { return ""; } },
    set: (k, v, s = localStorage) => { try { v ? s.setItem(k, v) : s.removeItem(k); } catch {} },
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  // Where a comment belongs: by default the page's path and hash; a site's hooks can say better.
  const route = () => hook("route", (location.pathname.slice(BASE.length) || "/") + location.hash);
  const screenKey = () => hook("screen", modalKey());
  const demoNow = () => hook("demo", "");
  // A relative link that reproduces a comment's page and state (default: the page it was on).
  const hrefOf = (c) => { try { const v = hooks.href && hooks.href(c); if (typeof v === "string") return v; } catch {} return c.path; };
  const LIST_URL = `${ENDPOINT}/list${SITE ? `?site=${encodeURIComponent(SITE)}` : ""}`;
  const ago = (iso) => {
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(iso).toLocaleDateString();
  };

  // An open modal or full-screen view is a screen of its own: "Image viewer · img_3.png". A pin placed
  // in it records that, and shows again only when the same modal opens on the same item.
  const MODALS = "dialog[open], [aria-modal='true'], .modal.show"; // .modal.show: ControlPilot's older div modals
  function modalKey() {
    const open = [...document.querySelectorAll(MODALS)].filter((m) => !m.closest("[data-feedback-host]") && m.getClientRects().length);
    const m = open.pop();
    if (!m) return "";
    const by = m.getAttribute("aria-labelledby");
    const named = by && document.getElementById(by);
    const head = m.querySelector("h1,h2,h3,.modal-title");
    const label = (m.getAttribute("aria-label") || (named && textOf(named)) || (head && textOf(head)) || m.id || "Dialog").trim();
    const img = [...m.querySelectorAll("img[src]")].pop(); // the last one: Compare puts the reference first
    const heads = [...m.querySelectorAll("h1,h2,h3")].map(textOf).filter((t) => t && t !== label);
    const item = heads[0] || (img && (img.alt || img.src.split(/[?#]/)[0].split("/").pop())) || "";
    // Cut by code point: half an emoji would be refused by the server.
    return [...(item ? `${label} · ${item}` : label).replace(/\s+/g, " ")].slice(0, 60).join("");
  }

  /* ---------- selectors (from site-feedback/lib.ts) ---------- */
  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
  const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return 0; } };
  function anchorFor(el) {
    if (el.id && !/[:\s]/.test(el.id) && count(`#${cssEsc(el.id)}`) === 1) return `#${cssEsc(el.id)}`;
    for (const a of ["data-k", "data-a", "data-i", "aria-label"]) {
      const v = el.getAttribute(a);
      if (!v || v.length > 60) continue;
      let s = `${el.tagName.toLowerCase()}[${a}="${v.replace(/["\\]/g, "\\$&")}"]`;
      if (a === "data-a" && el.dataset.id) s += `[data-id="${el.dataset.id.replace(/["\\]/g, "\\$&")}"]`;
      if (count(s) === 1) return s;
    }
    return null;
  }
  function step(el) {
    const tag = el.tagName.toLowerCase();
    const same = [...el.parentElement.children].filter((c) => c.tagName === el.tagName);
    return same.length === 1 ? tag : `${tag}:nth-of-type(${same.indexOf(el) + 1})`;
  }
  function selectorFor(el) {
    const parts = [];
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      const a = anchorFor(cur);
      if (a) { parts.unshift(a); break; }
      if (cur === document.body) { parts.unshift("body"); break; }
      parts.unshift(step(cur));
    }
    while (parts.join(" > ").length > 500 && parts.length > 1) parts.shift();
    return parts.join(" > ").slice(0, 500);
  }
  const textOf = (el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; };
  function locate(c) {
    try { const el = document.querySelector(c.selector); if (el && visible(el)) return el; } catch {}
    const head = c.snippet.slice(0, 60);
    if (head.length < 8) return null;
    let best = null;
    for (const el of document.body.querySelectorAll("h1,h2,h3,h4,p,li,a,button,span,label,td,th,div")) {
      if (el === host) continue;
      const t = textOf(el);
      if (t.startsWith(head) && visible(el) && (!best || t.length < textOf(best).length)) best = el;
    }
    return best;
  }
  /** Viewport box of a comment's element, or its stored rect as a best guess. */
  function boxOf(c) {
    const el = locate(c);
    if (el) return { r: el.getBoundingClientRect(), el };
    const k = c.viewport.w > 0 ? innerWidth / c.viewport.w : 1;
    return { r: { left: c.rect.x * k - scrollX, top: c.rect.y - scrollY, width: c.rect.w * k, height: c.rect.h }, el: null };
  }
  /** Where a comment's pin goes: its point inside the element (an image pin), else the element's corner. */
  function place(c) {
    const { r, el } = boxOf(c);
    const pt = c.point;
    return pt ? { x: r.left + pt.x * r.width, y: r.top + pt.y * r.height, approx: !el, point: true } : { x: r.left, y: r.top, approx: !el };
  }
  // Images (and anything marked data-pin-point) take a pin on the clicked spot, kept as fractions of
  // the element's box so it stays on that spot at any width.
  const pointable = (el) => el.tagName === "IMG" || el.tagName === "CANVAS" || el.tagName === "VIDEO" || el.hasAttribute("data-pin-point");
  const frac = (v) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;

  /* ---------- API ---------- */
  async function api(method, path = "", body) {
    const res = await fetch(ENDPOINT + path, {
      method,
      cache: "no-store",
      headers: { "x-feedback-key": BY_NAME ? encodeURIComponent(store.get(KEY)) : store.get(KEY), ...(SITE ? { "x-feedback-site": SITE } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(data.error || (typeof data.detail === "string" ? data.detail : "") || `HTTP ${res.status}`); e.status = res.status; throw e; }
    return data;
  }

  /* ---------- state ---------- */
  const SCOPE = "pin-feedback:scope";
  const st = { author: "", comments: [], open: false, mode: "idle", target: null, card: null, err: "", busy: false, showDone: false,
    scope: store.get(SCOPE) === "all" ? "all" : "here", fold: {}, versions: [], verMenu: false, focus: null, lost: null, authors: [], hover: null };
  // mode: idle | pick | new | pin | login. focus: a comment to go to once its screen shows; lost: its screen never did.

  const host = document.createElement("div");
  host.setAttribute("data-feedback-host", "");
  // Above any full-screen view or modal the page draws with z-index.
  host.style.cssText = `position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647;--pf-right:${RIGHT}px`;
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="fb"><div class="pins"></div><div class="ol" hidden></div><div class="hl" hidden><span></span></div><div class="ui"></div></div>`;
  const $pins = root.querySelector(".pins"), $hl = root.querySelector(".hl"), $ol = root.querySelector(".ol"), $ui = root.querySelector(".ui");

  /* ---------- versions ---------- */
  // A comment belongs to the newest version built at or before its stamp; one written before the
  // first version belongs to the first. Without versions every comment counts as current.
  const verOf = (sha) => {
    if (!st.versions.length) return VERSION;
    if (!sha) return newest(); // an agent's note without a build reads as the newest
    let n = st.versions[0].n;
    for (const v of st.versions) if (v.build <= sha) n = v.n;
    return n;
  };
  const newest = () => (st.versions.length ? st.versions[st.versions.length - 1].n : VERSION);
  const hostedV = (n) => st.versions.some((v) => v.n === n && v.hosted);
  const verBase = (n) => (n === newest() ? "" : `/v/${n}`);
  // As seen on this version: later comments don't exist yet, and one resolved later is still open.
  const statusOf = (c) => (c.status === "resolved" && c.resolved && VERSION && verOf(c.resolved) > VERSION ? "open" : c.status);
  const exists = (c) => !VERSION || verOf(c.sha) <= VERSION;
  const verTag = (c) => { const n = verOf(c.sha); return VERSION && n !== VERSION ? `<span class="v">${n < VERSION ? "from " : ""}v${n}</span>` : ""; };

  const isHere = (c) => c.path === route() && c.screen === screenKey();
  const here = () => st.comments.filter((c) => isHere(c) && exists(c));
  const showable = (c) => st.showDone || statusOf(c) !== "resolved";
  const shown = () => here().filter(showable);
  const num = (c) => st.comments.indexOf(c) + 1;
  const groupOf = (c) => c.screen || c.path;

  async function load() {
    const had = store.get(KEY);
    try {
      const d = await api("GET");
      st.author = d.author; st.comments = d.comments; st.authors = d.authors || []; st.err = ""; st.access = d.mode === "access";
    } catch (e) {
      // Without a stored password (or with Access) a 401 or 403 just means "not signed in yet".
      if (e.status === 401 || e.status === 403) { if (had && store.get(KEY) === had) store.set(KEY, ""); st.author = ""; st.comments = []; }
      else st.err = e.message;
    }
    draw();
    tryFocus();
  }
  async function loadVersions() {
    if (!VERSION) return;
    try {
      const d = await (await fetch("/feedback-versions.json", { cache: "no-store" })).json();
      if (Array.isArray(d.versions)) { st.versions = d.versions; draw(); }
    } catch {}
  }

  /* ---------- going to a comment ---------- */
  // Open a link (relative to a version's base) and focus comment id there; a new page carries the
  // id in ?pf=, a hash change on this page keeps it in st.focus.
  function goTo(c, n = VERSION) {
    const base = n === VERSION ? BASE : verBase(n);
    const t = new URL(base + "/" + hrefOf(c).replace(/^\//, ""), location.origin);
    st.lost = null; st.verMenu = false; st.mode = "idle"; st.card = null;
    if (t.pathname === location.pathname && t.search === location.search) {
      st.focus = { id: c.id, until: Date.now() + 2500 };
      if (t.hash === location.hash) tryFocus(); else location.hash = t.hash;
      draw();
      return;
    }
    t.searchParams.set("pf", c.id);
    location.href = t.href;
  }
  function tryFocus() {
    const f = st.focus;
    if (!f || !st.author) return;
    const c = st.comments.find((x) => x.id === f.id);
    if (c && isHere(c)) { st.focus = null; focusOn(c); return; }
    // The site's link (a demo state, say) landed elsewhere: try the comment's own page once.
    if (c && !f.retried && Date.now() > f.until - 1500 && route() !== c.path && c.path.startsWith("#")) { f.retried = true; location.hash = c.path; }
    if (Date.now() < f.until) { requestAnimationFrame(tryFocus); return; }
    st.focus = null;
    if (c) { st.mode = "pin"; st.card = c.id; st.lost = c.id; st.open = false; draw(); }
  }
  function focusOn(c) {
    st.scope = "here"; st.lost = null; st.editing = null;
    if (statusOf(c) === "resolved") st.showDone = true;
    const el = locate(c);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "instant" });
      if (c.point) { const p = place(c); scrollBy({ left: 0, top: p.y - innerHeight * 0.3, behavior: "instant" }); } // above the card
      const r = c.point ? spot(place(c)) : el.getBoundingClientRect();
      Object.assign($hl.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      $hl.querySelector("span").textContent = `Comment ${num(c)}`;
      $hl.classList.add("flash"); $hl.classList.remove("fade"); $hl.hidden = false;
      clearTimeout(focusOn.t);
      requestAnimationFrame(() => $hl.classList.add("fade"));
      focusOn.t = setTimeout(() => { $hl.hidden = true; $hl.classList.remove("flash", "fade"); }, 1400);
    }
    if (matchMedia("(max-width:640px)").matches) st.open = false;
    st.mode = "pin"; st.card = c.id; st.err = "";
    drawKeepHl();
  }
  /** A small box around a point pin's spot, for the outline and the focus flash. */
  const spot = (p) => ({ left: p.x - 18, top: p.y - 18, width: 36, height: 36 });
  // draw() hides the highlight outside pick mode; a focus flash keeps it.
  function drawKeepHl() { const h = $hl.hidden; draw(); $hl.hidden = h; }

  /* ---------- rendering ---------- */
  // A soft outline on the element a comment is about: the hovered row or pin, else the open card's.
  function drawOutline() {
    const id = st.mode === "pick" ? null : st.hover || (st.mode === "pin" && st.lost !== st.card ? st.card : null);
    const c = id && st.comments.find((x) => x.id === id);
    if (!c || !isHere(c) || !(c.selector || c.rect.w)) { $ol.hidden = true; return; }
    const { r: box, el } = boxOf(c);
    const r = c.point ? spot(place(c)) : box;
    Object.assign($ol.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    $ol.classList.toggle("approx", !el);
    $ol.hidden = false;
  }
  // Opening a comment's card is what marks it seen (not loading the page).
  function markSeen() {
    const c = st.mode === "pin" && st.comments.find((x) => x.id === st.card);
    if (!c || !c.unseen) return;
    c.unseen = false; c.mentioned = false;
    api("POST", "/seen", { ids: [c.id] }).then(() => draw()).catch(() => {});
  }
  function drawPins() {
    drawOutline();
    if (!st.author || st.mode === "pick") { $pins.innerHTML = ""; return; }
    const list = shown().filter((c) => c.selector || c.rect.w); // a page-level note (an agent's) has no element
    $pins.innerHTML = list.map((c) => {
      const p = place(c);
      const on = st.card === c.id ? " on" : "";
      return `<button class="pin ${statusOf(c)}${p.approx ? " approx" : ""}${p.point ? " pt" : ""}${on}" data-pin="${c.id}" style="left:${Math.round(p.x)}px;top:${Math.round(p.y)}px" aria-label="Comment ${num(c)} by ${esc(c.author)}${p.approx ? ", element not found" : ""}">${num(c)}</button>`;
    }).join("") + (st.mode === "new" && st.target && st.target.point ? (() => { const p = newSpot(); return `<span class="pin pt ghost" style="left:${Math.round(p.x)}px;top:${Math.round(p.y)}px" aria-hidden="true">+</span>`; })() : "");
  }
  /** Viewport position of the spot a new image comment is about. */
  const newSpot = () => { const t = st.target, r = t.el.getBoundingClientRect(); return { x: r.left + t.point.x * r.width, y: r.top + t.point.y * r.height }; };

  const itemHTML = (c) => `<li><button class="item ${statusOf(c)}${c.unseen ? " new" : ""}${c.mentioned ? " ment" : ""}" data-pin="${c.id}" ${c.unseen ? `aria-description="${c.mentioned ? "mentions you" : "new"}"` : ""}><span class="no">${num(c)}</span><span><span class="t">${rich(c.note)}</span><span class="m">${esc(c.author)} · ${ago(c.at)}${replyCount(c)}${statusOf(c) === "resolved" ? " · resolved" : ""}${verTag(c)}</span></span></button></li>`;
  function treeHTML() {
    const all = st.comments.filter(exists);
    const cur = screenKey() || route();
    const groups = new Map([[cur, []]]);
    for (const c of all) { const g = groupOf(c); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(c); }
    const out = [];
    for (const [g, cs] of groups) {
      const list = cs.filter(showable);
      if (!list.length && g !== cur) continue;
      const open = cs.filter((c) => statusOf(c) === "open").length;
      const exp = st.fold[g] ?? g === cur;
      const paths = [...new Set(cs.map((c) => c.demo ? `demo: ${c.demo}` : ""))].filter(Boolean);
      out.push(`<li><button class="grp" data-act="fold" data-g="${esc(g)}" aria-expanded="${exp}"><span class="c">▼</span><span>${esc(g)}</span>${g === cur ? `<span class="k">(this screen)</span>` : ""}${paths.length === 1 && paths[0] !== `demo: ${g}` ? `<span class="d">${esc(paths[0])}</span>` : ""}<span class="sp"></span>${cs.some((c) => c.unseen) ? `<span class="dot" aria-label="new"></span>` : ""}<span class="k">${open}</span></button>
        ${exp ? (list.length ? `<ol class="list">${list.map(itemHTML).join("")}</ol>` : `<p class="muted small" style="padding:2px 0 4px 16px">Nothing open here.</p>`) : ""}</li>`);
    }
    return `<ul class="list" style="gap:2px">${out.join("")}</ul>`;
  }
  function verHTML() {
    if (st.versions.filter((v) => v.hosted).length < 2) return "";
    return `<button class="verb${VERSION !== newest() ? " old" : ""}" data-act="vers" aria-expanded="${st.verMenu}" aria-label="Version ${VERSION}, switch version">v${VERSION} ▾</button>`;
  }
  function verMenu() {
    if (!st.verMenu) return "";
    const keep = (location.pathname.slice(BASE.length) || "/") + location.hash;
    return `<ul class="vmenu" aria-label="Versions">${st.versions.filter((v) => v.hosted).reverse().map((v) =>
      `<li><a href="${esc(verBase(v.n) + keep)}"><span>${v.n === VERSION ? "✓" : ""}</span><span><b>v${v.n}</b>${v.n === newest() ? " · newest" : ""}${v.label ? ` · ${esc(v.label)}` : ""}</span><span class="m">${esc(v.date)}</span></a></li>`).join("")}</ul>`;
  }
  function dock() {
    const n = here().filter((c) => statusOf(c) === "open").length;
    const old = VERSION && st.versions.length && VERSION !== newest();
    // The badge counts others' new activity (an @ badge when it mentions you); without any, the open comments here, quietly.
    const fresh = st.comments.filter((c) => c.unseen), ment = fresh.some((c) => c.mentioned);
    const badge = !st.author ? "" : fresh.length ? `<span class="n ${ment ? "ment" : "new"}" aria-label="${fresh.length} new${ment ? ", you're mentioned" : ""}">${ment ? "@ " : ""}${fresh.length}</span>` : n ? `<span class="n calm" aria-label="${n} open here">${n}</span>` : "";
    const pill = `<button class="pill" data-act="toggle" aria-expanded="${st.open}">${ICON}Feedback${old ? ` · v${VERSION} (old)` : ""}${badge}</button>`;
    if (!st.open) return `<div class="dock">${pill}</div>`;
    if (!st.author) return `<div class="dock"><div class="sheet">${loginBody()}</div>${pill}</div>`;
    const all = st.scope === "all";
    const pool = all ? st.comments.filter(exists) : here();
    const list = shown();
    const resolved = pool.filter((c) => statusOf(c) === "resolved").length;
    const openAll = st.comments.filter((c) => exists(c) && statusOf(c) === "open").length;
    return `<div class="dock"><div class="sheet" role="dialog" aria-label="Comments">
      <div class="sheet-h"><b>Feedback</b>${all ? "" : `<span class="muted">${esc(screenKey() || route())}</span>`}<span class="sp"></span>${verHTML()}<button class="x" data-act="toggle" aria-label="Close">×</button></div>
      ${verMenu()}
      <div class="sheet-b">
        <div class="seg" role="group" aria-label="Show comments for"><button data-act="scope" data-s="here" class="${all ? "" : "on"}" aria-pressed="${!all}">This screen</button><button data-act="scope" data-s="all" class="${all ? "on" : ""}" aria-pressed="${all}">All screens${openAll ? `<span class="k">${openAll}</span>` : ""}</button></div>
        ${fresh.length ? `<div class="newbar"><span class="dot"></span><span>${fresh.length} new${ment ? ", you're mentioned" : ""}${all ? "" : `<button class="link" data-act="scope" data-s="all" style="margin-left:6px">see all</button>`}</span><span class="sp"></span><button class="link" data-act="seenall">Mark all seen</button></div>` : ""}
        ${old ? `<p class="old-note">You're on v${VERSION}, an older version. <a href="${esc("/" + (location.pathname.slice(BASE.length) || "/").replace(/^\//, "") + location.hash)}">Go to newest (v${newest()}) →</a></p>` : ""}
        ${all ? treeHTML() : `<button class="btn primary" data-act="pick">${ICON_PLUS}Comment on something</button>
        ${list.length ? `<ol class="list">${list.map(itemHTML).join("")}</ol>` : `<p class="muted">No comments on this screen yet.</p>`}`}
        <div class="row">${resolved ? `<label><input type="checkbox" data-act="done" ${st.showDone ? "checked" : ""}> Show ${resolved} resolved</label>` : ""}<span class="sp"></span>${LIST ? `<a href="${esc(LIST_URL)}" target="_blank" rel="noopener">List page</a>` : ""}</div>
        ${st.err ? `<p class="err">${esc(st.err)}</p>` : ""}
        <div class="row muted small">Commenting as <b>${esc(st.author)}</b><span class="sp"></span>${st.access ? `<a class="link" href="/cdn-cgi/access/logout">Sign out</a>` : `<button class="link" data-act="logout">Sign out</button>`}</div>
      </div></div>${pill}</div>`;
  }

  function loginBody() {
    return `<form class="sheet-b" data-form="login">
      <div class="sheet-h in"><b>Leave feedback</b><span class="sp"></span><button type="button" class="x" data-act="toggle" aria-label="Close">×</button></div>
      ${BY_NAME ? `<label class="f">Your name<input type="text" name="pw" maxlength="40" autocomplete="name" required></label>
      <p class="muted small">Your name signs your comments.</p>` : `<label class="f">Password<input type="password" name="pw" autocomplete="current-password" required></label>
      <p class="muted small">Your password also signs your comments.</p>`}
      ${st.err ? `<p class="err">${esc(st.err)}</p>` : ""}
      <button class="btn primary" ${st.busy ? "disabled" : ""}>Continue</button></form>`;
  }

  // A note as HTML: escaped, with @mentions of known authors as chips (yours stands out).
  const rich = (t) => esc(t).replace(/(^|[^\w@])@([a-z0-9_]{1,40})\b/gi, (m, pre, n) =>
    st.authors.includes(n.toLowerCase()) ? `${pre}<span class="at${n.toLowerCase() === st.author ? " me" : ""}">@${n}</span>` : m);
  const replyCount = (c) => { const n = (c.replies || []).length; return n ? ` · ${n} ${n === 1 ? "reply" : "replies"}` : ""; };
  const isEditing = (c, r) => st.editing && st.editing.id === c.id && st.editing.reply === (r ? r.id : undefined);
  const editedTag = (x) => (x.edited ? ` · <span class="edited" title="Edited ${esc(x.edited)}">edited</span>` : "");
  const editBtn = (c, r) => ((r || c).author === st.author && !isEditing(c, r) ? ` <button type="button" class="ed" data-act="edit" data-id="${c.id}"${r ? ` data-reply="${r.id}"` : ""}>Edit</button>` : "");
  const editBox = (c, r) => `<div class="edit"><textarea name="edit" maxlength="2000" aria-label="Edit ${r ? "reply" : "comment"}">${esc((r || c).note)}</textarea><div class="sug" hidden></div>
    <div class="row"><button type="button" class="btn" data-act="editcancel">Cancel</button><button type="button" class="btn primary" data-act="editsave" ${st.busy ? "disabled" : ""}>Save</button></div></div>`;
  const thread = (c) => (c.replies || []).length
    ? `<ol class="thread" aria-label="Replies">${c.replies.map((r) => `<li><div class="m"><b>${esc(r.author)}</b> · ${ago(r.at)}${editedTag(r)}${editBtn(c, r)}</div>${isEditing(c, r) ? editBox(c, r) : `<div class="t">${rich(r.note)}</div>`}</li>`).join("")}</ol>`
    : "";

  function cardPos(x, y) {
    const w = Math.min(320, innerWidth - 16);
    const left = Math.max(8, Math.min(x, innerWidth - w - 8));
    const top = y + 260 > innerHeight ? Math.max(8, y - 270) : y + 12;
    return `left:${left}px;top:${top}px`;
  }

  function card() {
    if (st.mode === "new" && st.target) {
      const r = st.target.el.getBoundingClientRect();
      const at = st.target.point ? newSpot() : { x: r.left, y: r.bottom };
      return `<form class="card" data-form="new" style="${cardPos(at.x, at.y)}" role="dialog" aria-label="New comment">
        <div class="card-h"><b>New comment</b><span class="sp"></span><button type="button" class="x" data-act="cancel" aria-label="Cancel">×</button></div>
        <div class="card-b">${st.target.snippet ? `<div class="quote">${esc(st.target.snippet)}</div>` : ""}
        <textarea name="note" maxlength="2000" required placeholder="What should change here? (@ to mention)"></textarea><div class="sug" hidden></div>
        ${st.err ? `<p class="err">${esc(st.err)}</p>` : ""}</div>
        <div class="card-f"><span class="muted small">as ${esc(st.author)}</span><span class="sp"></span><button type="button" class="btn" data-act="cancel">Cancel</button><button class="btn primary" ${st.busy ? "disabled" : ""}>Comment</button></div></form>`;
    }
    if (st.mode === "pin") {
      const c = st.comments.find((x) => x.id === st.card);
      if (!c) return "";
      const lost = st.lost === c.id;
      const p = lost ? { approx: false } : place(c);
      const status = statusOf(c);
      const resolveLabel = status === "resolved" ? "Reopen" : "Resolve";
      const cv = verOf(c.sha), rv = c.resolved && verOf(c.resolved);
      const seeOn = cv !== VERSION && hostedV(cv) ? ` <button type="button" class="link" data-act="seeon" data-id="${c.id}" data-n="${cv}">See it on v${cv} →</button>` : "";
      return `<form class="card${lost ? " center" : ""}" data-form="reply" data-id="${c.id}" style="${lost ? "" : cardPos(p.x, p.y + 12)}" role="dialog" aria-label="Comment ${num(c)}">
        <div class="card-h"><b>${num(c)} · ${esc(c.author)}</b><span class="muted">${ago(c.at)}${editedTag(c)}</span>${editBtn(c)}<span class="sp"></span><button class="x" data-act="cancel" aria-label="Close">×</button></div>
        <div class="card-b">${c.snippet ? `<div class="quote">${esc(c.snippet)}</div>` : ""}${isEditing(c) ? editBox(c) : `<div class="note">${rich(c.note)}</div>`}
        ${lost ? `<p class="muted small">This screen isn't in ${VERSION ? `v${VERSION}` : "this version"}.${seeOn}</p>` : ""}
        ${p.approx ? `<p class="muted small">Couldn't find this element here; the pin shows where it was.</p>` : ""}
        ${VERSION && st.versions.length ? (cv !== VERSION && !lost ? `<p class="muted small">Written on v${cv}.${seeOn}</p>` : "") : c.sha && BUILD && c.sha !== BUILD ? `<p class="muted small">Written on an earlier version.</p>` : ""}
        ${thread(c)}
        <textarea class="reply" name="reply" maxlength="2000" placeholder="Reply as ${esc(st.author)}… (@ to mention)" aria-label="Reply"></textarea><div class="sug" hidden></div>
        ${st.err ? `<p class="err">${esc(st.err)}</p>` : ""}</div>
        <div class="card-f"><span class="tag ${status}">${status === "resolved" ? (rv && VERSION ? `Resolved in v${rv}` : "Resolved") : "Open"}</span><span class="sp"></span><button type="button" class="btn" data-act="status" data-id="${c.id}" data-label="${resolveLabel}" ${st.busy ? "disabled" : ""}>${resolveLabel}</button><button class="btn primary" ${st.busy ? "disabled" : ""}>Reply</button></div></form>`;
    }
    return "";
  }

  function draw() {
    const banner = st.mode === "pick" ? `<div class="banner" role="status"><span>${matchMedia("(hover: none)").matches ? "Tap" : "Click"} what you want to comment on</span><button class="btn" data-act="cancel">Cancel</button></div>` : "";
    markSeen();
    st.hover = null;
    $ui.innerHTML = (st.mode === "pick" ? "" : dock()) + banner + card();
    if (st.mode !== "pick") $hl.hidden = true;
    drawPins();
    const f = root.querySelector('textarea[name="note"]') || root.querySelector('input[name="pw"]');
    if (f && root.activeElement !== f) f.focus();
  }

  let raf = 0;
  const reflow = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; drawPins(); }); };

  /* ---------- picking ---------- */
  const ours = (e) => e.composedPath().includes(host);
  function targetAt(e) {
    const el = e.target;
    return el && el.nodeType === 1 && el !== document.body && el !== document.documentElement && !ours(e) ? el : null;
  }
  function onMove(e) {
    const el = targetAt(e);
    if (!el) { $hl.hidden = true; return; }
    const r = el.getBoundingClientRect();
    Object.assign($hl.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    $hl.querySelector("span").textContent = el.tagName.toLowerCase() + (textOf(el) ? ` · ${textOf(el).slice(0, 40)}` : "");
    $hl.hidden = false;
  }
  function swallow(e) {
    if (st.mode !== "pick" || ours(e)) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    if (e.type !== "click") return;
    const el = targetAt(e);
    if (!el) return;
    const r = el.getBoundingClientRect();
    st.target = { el, selector: selectorFor(el), snippet: textOf(el).slice(0, 200), rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) } };
    if (pointable(el) && r.width > 0 && r.height > 0) st.target.point = { x: frac((e.clientX - r.left) / r.width), y: frac((e.clientY - r.top) / r.height) };
    st.mode = "new"; st.err = "";
    stopPick(); draw();
  }
  // No touchstart: cancelling it would stop a tap from ever becoming the click we pick on.
  const PICK_EVENTS = ["click", "mousedown", "mouseup", "pointerdown", "pointerup", "submit"];
  function startPick() {
    st.mode = "pick"; st.open = false; st.card = null; st.err = "";
    PICK_EVENTS.forEach((t) => document.addEventListener(t, swallow, { capture: true, passive: false }));
    document.addEventListener("mousemove", onMove, true);
    document.documentElement.style.cursor = "crosshair";
    draw();
  }
  function stopPick() {
    PICK_EVENTS.forEach((t) => document.removeEventListener(t, swallow, { capture: true }));
    document.removeEventListener("mousemove", onMove, true);
    document.documentElement.style.cursor = "";
    $hl.hidden = true;
  }
  function cancel() { st.editing = null; if (st.mode === "pick") stopPick(); st.mode = "idle"; st.target = null; st.card = null; st.lost = null; st.err = ""; st.verMenu = false; draw(); }

  /* ---------- events inside the overlay ---------- */
  root.addEventListener("click", async (e) => {
    const pin = e.target.closest("[data-pin]");
    if (pin) {
      const c = st.comments.find((x) => x.id === pin.dataset.pin);
      if (pin.classList.contains("item")) { if (isHere(c)) focusOn(c); else goTo(c); return; }
      st.mode = "pin"; st.card = c.id; st.editing = null; st.lost = null; st.err = ""; draw(); return;
    }
    const act = e.target.closest("[data-act]");
    if (!act) return;
    const a = act.dataset.act;
    if (a === "toggle") { st.open = !st.open; st.err = ""; if (st.open) load(); draw(); }
    else if (a === "pick") startPick();
    else if (a === "cancel") cancel();
    else if (a === "done") { st.showDone = act.checked; draw(); }
    else if (a === "scope") { st.scope = act.dataset.s; store.set(SCOPE, st.scope === "all" ? "all" : ""); draw(); }
    else if (a === "fold") { const g = act.dataset.g; st.fold[g] = act.getAttribute("aria-expanded") !== "true"; draw(); }
    else if (a === "mention") insertMention(act.parentElement.previousElementSibling, act.dataset.n);
    else if (a === "seenall") { st.comments.forEach((c) => { c.unseen = false; c.mentioned = false; }); draw(); api("POST", "/seen", { all: true }).catch(() => {}); }
    else if (a === "vers") { st.verMenu = !st.verMenu; draw(); }
    else if (a === "seeon") goTo(st.comments.find((x) => x.id === act.dataset.id), Number(act.dataset.n));
    else if (a === "logout") { store.set(KEY, ""); st.author = ""; st.comments = []; draw(); }
    else if (a === "edit") { st.editing = { id: act.dataset.id, reply: act.dataset.reply }; st.err = ""; draw(); const ta = root.querySelector('textarea[name="edit"]'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }
    else if (a === "editcancel") { st.editing = null; st.err = ""; draw(); }
    else if (a === "editsave") {
      const c = st.comments.find((x) => x.id === st.editing.id);
      const note = root.querySelector('textarea[name="edit"]').value.trim();
      if (!note) { st.err = "A comment can't be empty."; draw(); return; }
      const path = st.editing.reply ? `/${c.id}/replies/${st.editing.reply}` : `/${c.id}`;
      const ed = st.editing;
      st.busy = true; st.err = ""; draw();
      try { Object.assign(c, (await api("PATCH", path, { note })).comment); st.editing = null; }
      catch (err) {
        if (err.status === 401) { store.set(KEY, ""); st.author = ""; st.mode = "idle"; st.open = true; st.editing = null; }
        st.err = err.message;
      }
      st.busy = false; draw();
      const ta = root.querySelector('textarea[name="edit"]'); if (ta && st.editing === ed) { ta.value = note; ta.focus(); }
    }
    else if (a === "status") {
      const c = st.comments.find((x) => x.id === act.dataset.id);
      const status = statusOf(c) === "resolved" ? "open" : "resolved";
      const sha = BUILD || undefined; // a resolve remembers the version it was made on
      const note = (root.querySelector('textarea[name="reply"]') || {}).value || "";
      await send(c, note.trim() ? ["POST", `/${c.id}/replies`, { note: note.trim(), status, sha }] : ["PATCH", `/${c.id}`, { status, sha }], note);
    }
  });
  // Send a change to one comment; on failure keep what was typed in the reply box.
  async function send(c, [method, path, body], typed) {
    st.busy = true; st.err = ""; draw();
    try { const d = await api(method, path, body); Object.assign(c, d.comment); typed = ""; }
    catch (err) {
      if (err.status === 401) { store.set(KEY, ""); st.author = ""; st.mode = "idle"; st.open = true; }
      st.err = err.message;
    }
    st.busy = false; draw();
    const ta = root.querySelector('textarea[name="reply"]'); if (ta && typed) ta.value = typed;
  }

  /* ---------- @mentions: suggest known authors while typing @na… ---------- */
  const mentionAt = (ta) => /(^|[^\w@])@([a-z0-9_]{0,40})$/i.exec(ta.value.slice(0, ta.selectionStart));
  function suggest(ta) {
    const box = ta.nextElementSibling;
    if (!box || !box.classList.contains("sug")) return;
    const m = mentionAt(ta);
    const names = m ? st.authors.filter((a) => a !== st.author && a.startsWith(m[2].toLowerCase())) : [];
    box.hidden = !names.length;
    box.innerHTML = names.map((a, i) => `<button type="button" data-act="mention" data-n="${a}" class="${i ? "" : "on"}">@${a}</button>`).join("");
  }
  function insertMention(ta, name) {
    const m = mentionAt(ta);
    if (!m) return;
    const end = ta.selectionStart, start = end - m[2].length;
    ta.value = ta.value.slice(0, start) + name + " " + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + name.length + 1;
    ta.focus(); suggest(ta);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  root.addEventListener("input", (e) => {
    if (e.target.tagName === "TEXTAREA") suggest(e.target);
    if (e.target.name !== "reply") return;
    const b = root.querySelector('[data-act="status"]');
    if (b) b.textContent = e.target.value.trim() ? `Reply & ${b.dataset.label.toLowerCase()}` : b.dataset.label;
  });
  root.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.dataset.form === "reply") {
      const c = st.comments.find((x) => x.id === form.dataset.id);
      const note = form.reply.value.trim();
      if (c && note) await send(c, ["POST", `/${c.id}/replies`, { note }], note);
      return;
    }
    st.busy = true; st.err = "";
    if (form.dataset.form === "login") {
      store.set(KEY, BY_NAME ? form.pw.value.trim() : form.pw.value);
      draw();
      try { const d = await api("GET"); st.author = d.author; st.comments = d.comments; st.authors = d.authors || []; }
      catch (err) { store.set(KEY, ""); st.err = err.status === 401 ? (BY_NAME ? "Use 1 to 40 letters, digits, - or _." : "That password isn't right.") : err.message; }
    } else if (form.dataset.form === "new") {
      const note = form.note.value.trim();
      const t = st.target;
      draw();
      try {
        const d = await api("POST", "", { path: route(), screen: screenKey(), demo: demoNow(), selector: t.selector, snippet: t.snippet, rect: t.rect, ...(t.point ? { point: t.point } : {}), viewport: { w: innerWidth, h: innerHeight }, note, sha: BUILD, url: location.href.slice(0, 1000) });
        st.comments.push(d.comment); st.mode = "pin"; st.card = d.comment.id; st.target = null;
      } catch (err) {
        if (err.status === 401) { store.set(KEY, ""); st.author = ""; st.mode = "idle"; st.open = true; }
        st.err = err.message;
        st.busy = false; draw();
        const ta = root.querySelector('textarea[name="note"]'); if (ta) ta.value = note;
        return;
      }
    }
    st.busy = false; draw();
  });
  root.addEventListener("keydown", (e) => {
    const box = e.target.tagName === "TEXTAREA" && e.target.nextElementSibling;
    if (box && box.classList.contains("sug") && !box.hidden && (e.key === "Tab" || e.key === "Enter") && !e.metaKey && !e.ctrlKey) {
      e.preventDefault(); insertMention(e.target, box.querySelector("button").dataset.n); return;
    }
    if (box && box.classList.contains("sug") && !box.hidden && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); box.hidden = true; return; }
    // preventDefault: Escape in the overlay must not also close a <dialog> the overlay sits in.
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); st.open = false; draw(); }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.target.name === "note" || e.target.name === "reply")) e.target.form.requestSubmit();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && e.target.name === "edit") root.querySelector('[data-act="editsave"]').click();
  });
  root.addEventListener("mouseover", (e) => {
    const p = e.target.closest("[data-pin]");
    const id = p ? p.dataset.pin : null;
    if (id !== st.hover) { st.hover = id; drawOutline(); }
  });
  root.addEventListener("mouseout", (e) => { if (st.hover && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest(`[data-pin="${st.hover}"]`))) { st.hover = null; drawOutline(); } });
  // Events in the shadow tree bubble to the page as the host: keep the app's own handlers out of it.
  ["input", "change", "keydown", "click"].forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));
  // Escape while picking or with a comment card open closes only that; the modal or viewer under it stays open.
  // Inside the overlay its own keydown handler deals with Escape.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || ours(e) || !(st.open || st.mode === "pick" || st.mode === "new" || st.mode === "pin")) return;
    e.preventDefault(); e.stopPropagation();
    if (st.mode !== "idle") cancel(); else { st.open = false; draw(); }
  }, true);
  // A modal <dialog> (showModal) sits in the top layer and makes the rest of the page inert, so no
  // z-index reaches above it. The overlay moves into the top open modal dialog, and back when it closes.
  let lastField = null;
  root.addEventListener("focusin", (e) => { if (e.target.tagName === "TEXTAREA") lastField = e.target; });
  const isModal = (d) => { try { return d.matches(":modal"); } catch { return true; } };
  function hostIn() {
    const top = [...document.querySelectorAll("dialog[open]")].filter(isModal).pop() || document.body;
    if (host.parentNode === top) return;
    top.appendChild(host);
    // showModal(), close() and the move all take focus away: a comment being written gets it back.
    const f = lastField;
    if (f && f.isConnected && (st.mode === "new" || st.mode === "pin")) f.focus({ preventScroll: true });
  }

  addEventListener("scroll", reflow, { passive: true });
  addEventListener("resize", reflow);
  document.addEventListener("load", reflow, true); // an image finishing loading moves what's below it
  addEventListener("hashchange", () => { if (st.mode !== "pick") { st.mode = "idle"; st.card = null; st.lost = null; } draw(); tryFocus(); });
  const mo = new MutationObserver(() => {
    hostIn();
    reflow();
    if (st.mode === "idle" && st.open && st.lastKey !== screenKey()) { st.lastKey = screenKey(); if (!st.focus) draw(); }
  });
  const start = () => {
    // Arrived from another page or version to show one comment: ?pf=<id>.
    const q = new URLSearchParams(location.search);
    if (q.get("pf")) {
      st.focus = { id: q.get("pf"), until: Date.now() + 4000 };
      q.delete("pf");
      history.replaceState(history.state, "", location.pathname + (q.size ? `?${q}` : "") + location.hash);
    }
    hostIn();
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    draw();
    load();
    loadVersions();
    setInterval(() => { if (!document.hidden && st.author && st.mode === "idle") load(); }, POLL_MS);
  };
  document.readyState === "loading" ? addEventListener("DOMContentLoaded", start) : start();
})();
