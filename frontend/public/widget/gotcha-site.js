/**
 * GOTCHA website chat - everything the code snippet draws.
 *
 * Build stamp 2026-12-03b: a new hash only. The edge cached a 404 for
 * the previous name (9699ee20124f) before it was deployed.
 *
 * Loaded by chatcenter-widget.js through widget-manifest.json under a
 * content-hashed name (gotcha-site.<hash>.js), so a CDN or a browser that
 * pinned the loader under its fixed name still picks up a new bubble,
 * pop-up or adapter: the loader is a stub that asks the server whether the
 * widget exists, reads the manifest fresh, and hands over here.
 *
 * It adapts this channel's API (/init, /message, /messages/:id) to the
 * storefront chat bundle it mounts, and draws design 7's bubble and pop-up.
 */
(function () {
  "use strict";

/* @launcher-core: inlined by scripts/widget/build-widget.mjs from scripts/widget/launcher-core.js. Edit there, then build. */
/*
 * The launcher and pop-up rules both storefront loaders draw by (widget
 * parity, Supervisor 16.12): the Shopify app embed's bootstrap and the code
 * snippet's gotcha-site. Each used to carry its own copy ("Mirrors
 * __gotchaLauncherPlace in gotcha-site.js, which this page never loads"),
 * and the copies drifted: the Shopify launcher ignored its size, its pop-up
 * waited for a second page view, and only the snippet's showed the deal.
 *
 * Inlined at build time, once per scope that uses it, as a private `LC`:
 * no extra request on the Shopify critical path, nothing new on the
 * merchant's window. ES5, no dependencies, like both files it lands in.
 */
var LC = (function () {
  "use strict";

  /**
   * The launcher's size (Omer, 08.12): ux.launcher.size in px, 44-96. Unset is
   * the design's own size: null, nothing, junk - and 48, the old default every
   * save used to write, which no merchant chose (Backend's prod count).
   */
  function size(L, unset) {
    var v = L && L.size;
    var n = Number(v);
    if (v == null || v === "" || !isFinite(n) || Math.round(n) === 48) return unset;
    return Math.max(44, Math.min(96, Math.round(n)));
  }

  /**
   * Where the launcher sits (Omer, 2026-11-24): the merchant's distance from
   * the chosen side and from the bottom, on a computer and on a phone, 0-200px.
   * The host carries them as --gotcha-side / --gotcha-bottom, and the size as
   * --gotcha-size: the chat bundle's panel and the pop-up read all three.
   */
  function place(host, L, side, mobile, defaultSide, sizePx) {
    L = L || {};
    function px(v, d) {
      var n = Number(v);
      return v != null && v !== "" && isFinite(n) ? Math.max(0, Math.min(200, Math.round(n))) : d;
    }
    var at = {
      side: px(mobile ? L.mobileOffsetSide : L.offsetSide, defaultSide),
      bottom: px(mobile ? L.mobileOffsetBottom : L.offsetBottom, 22),
    };
    host.style.setProperty(side, at.side + "px");
    host.style.setProperty("bottom", at.bottom + "px");
    host.style.setProperty(side === "left" ? "right" : "left", "auto");
    host.style.setProperty("--gotcha-side", at.side + "px");
    host.style.setProperty("--gotcha-bottom", at.bottom + "px");
    if (sizePx) host.style.setProperty("--gotcha-size", sizePx + "px");
    return at;
  }

  /**
   * The text colour that reads on the main colour: design 7's cream or its
   * ink, whichever contrasts more. Mirrors inkOn() in
   * frontend-v2/src/lib/brand-mark.ts (the preview) and the chat bundle.
   */
  function ink(hex) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
    if (!m) return "#FBF8F3";
    var lum = function (r, g, b) {
      var c = [r, g, b].map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    var l = lum(parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16));
    var cream = (lum(251, 248, 243) + 0.05) / (l + 0.05);
    var dark = (l + 0.05) / (lum(43, 38, 34) + 0.05);
    return cream >= dark ? "#FBF8F3" : "#2B2622";
  }

  /**
   * Whether the pop-up must wait for more page views first. Only the
   * page-views trigger counts them (Supervisor 16.12, the snippet's
   * behaviour): the server's default minPageViews is 2, and applied to every
   * trigger it kept a "time on page" pop-up off every shopper's first page.
   */
  function waitsForPageViews(cfg, visits) {
    if (!cfg || cfg.trigger !== "page_views") return false;
    var min = Number(cfg.minPageViews);
    return isFinite(min) && min > 1 && Number(visits) < min;
  }

  var DEAL_WORDS = {
    en: { deal: "Active deal", percentOff: "{n}% off", freeShipping: "Free shipping", code: "Coupon code {code}", until: "valid until {date}", nextDeal: "Next deal" },
    he: { deal: "מבצע פעיל", percentOff: "{n}% הנחה", freeShipping: "משלוח חינם", code: "קוד קופון {code}", until: "בתוקף עד {date}", nextDeal: "המבצע הבא" },
  };

  function dealSub(p, W, lang) {
    var sub = W.code.replace("{code}", String(p.code));
    var ends = p.expiresAt ? new Date(p.expiresAt) : null;
    if (ends && !isNaN(ends.getTime())) {
      var date = new Intl.DateTimeFormat(lang === "he" ? "he-IL" : "en-GB", { day: "numeric", month: "numeric" }).format(ends);
      sub += " · " + W.until.replace("{date}", date);
    }
    return sub;
  }

  /** One coupon (W9d) as a title and a line under it; null for one this cannot say. */
  function dealWords(p, lang) {
    var W = DEAL_WORDS[lang] || DEAL_WORDS.en;
    var amount = Number(p.amount);
    if (!p.code) return null;
    // Free shipping (Backend bd1fe183): said alone when the coupon takes nothing off.
    if (!isFinite(amount) || amount <= 0) {
      return p.freeShipping ? { title: W.freeShipping, sub: dealSub(p, W, lang) } : null;
    }
    var title;
    if (p.discountType === "percent") {
      title = W.percentOff.replace("{n}", String(Math.round(amount * 100) / 100));
    } else if (p.currency) {
      try {
        var sum = new Intl.NumberFormat(lang === "he" ? "he-IL" : "en-US", { style: "currency", currency: p.currency, maximumFractionDigits: 2 }).format(amount);
        title = W.percentOff.replace("{n}%", sum);
      } catch (e) { return null; }
    } else {
      return null;
    }
    if (p.freeShipping) title += " · " + W.freeShipping;
    return { title: title, sub: dealSub(p, W, lang) };
  }

  /**
   * The store's live coupons the merchant chose (W9d), one at a time, under
   * the pop-up's message. `null` when there are none it can say. `stop` ends
   * its turning; the caller calls it when the pop-up goes.
   */
  function dealStrip(promotions, lang, onOpen) {
    var W = DEAL_WORDS[lang] || DEAL_WORDS.en;
    var list = (promotions || []).map(function (p) { return p && dealWords(p, lang); }).filter(Boolean);
    if (!list.length) return null;
    var at = 0;
    var timer = null;
    var strip = document.createElement("div");
    strip.className = "deal";
    strip.setAttribute("data-act", "deals");
    var b = document.createElement("button");
    b.type = "button";
    b.className = "deal-b";
    var label = document.createElement("span");
    label.className = "deal-l";
    label.textContent = W.deal;
    var title = document.createElement("bdi");
    title.className = "deal-t";
    var sub = document.createElement("bdi");
    sub.className = "deal-s";
    b.appendChild(label);
    b.appendChild(title);
    b.appendChild(sub);
    b.addEventListener("click", function () { if (onOpen) onOpen(); });
    strip.appendChild(b);
    var dots = null;
    function paint() {
      title.textContent = list[at].title;
      sub.textContent = list[at].sub;
      if (dots) Array.prototype.forEach.call(dots.children, function (d, i) { d.setAttribute("data-on", i === at ? "1" : "0"); });
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    if (list.length > 1) {
      var col = document.createElement("span");
      col.className = "deal-c";
      var next = document.createElement("button");
      next.type = "button";
      next.className = "deal-n";
      next.setAttribute("aria-label", W.nextDeal);
      next.setAttribute("data-act", "deal-next");
      // Onward in reading order: left in Hebrew, right in English.
      next.innerHTML = lang === "he"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5"/><path d="m11 6-6 6 6 6"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';
      next.addEventListener("click", function () {
        at = (at + 1) % list.length;
        paint();
        // The visitor took over; the strip stops turning by itself.
        stop();
      });
      dots = document.createElement("span");
      dots.className = "deal-d";
      dots.setAttribute("aria-hidden", "true");
      list.forEach(function () { dots.appendChild(document.createElement("i")); });
      col.appendChild(next);
      col.appendChild(dots);
      strip.appendChild(col);
      var still = false;
      try { still = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
      if (!still) timer = setInterval(function () { at = (at + 1) % list.length; paint(); }, 4500);
    }
    paint();
    return { el: strip, stop: stop };
  }

  /** The deal strip's rules, for the pop-up's style sheet. */
  function dealCss(accent) {
    return [
      ".deal{display:flex;align-items:center;gap:10px;border-top:1px solid #EEE7DC;padding-top:10px;}",
      ".deal-b{flex:1;min-width:0;border:0;background:none;padding:0;font:inherit;text-align:start;color:#2B2622;",
      "  display:flex;flex-direction:column;gap:2px;cursor:pointer;}",
      ".deal-l{font-size:11.5px;color:#A8674F;}",
      ".deal-t{font-size:14px;font-weight:600;}",
      ".deal-s{font-size:12px;color:#8A7A6C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}",
      ".deal-c{display:flex;flex-direction:column;align-items:center;gap:6px;flex:none;}",
      ".deal-n{width:28px;height:28px;border-radius:8px;border:1px solid #E6DDD0;background:#fff;color:#2B2622;",
      "  display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;}",
      ".deal-n svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;}",
      ".deal-d{display:flex;gap:4px;}",
      ".deal-d i{width:5px;height:5px;border-radius:50%;background:#DDD3C6;}",
      ".deal-d i[data-on='1']{background:#2B2622;}",
      ".deal-b:focus-visible,.deal-n:focus-visible{outline:2px solid " + accent + ";outline-offset:2px;}",
    ].join("\n");
  }

  return { size: size, place: place, ink: ink, waitsForPageViews: waitsForPageViews, dealStrip: dealStrip, dealCss: dealCss };
})();
/* @launcher-core:end */

  // The launcher's size and place: the shared core (scripts/widget/launcher-core.js).
  // Kept as globals with their old signatures: anything that read them still can.
  window.__gotchaLauncherSize = LC.size;
  window.__gotchaLauncherPlace = function (host, L, side, mobile, defaultSide) {
    return LC.place(host, L, side, mobile, defaultSide);
  };

  // ── The WhatsApp kind (design 7's "GOTCHA WhatsApp widget") ──────
  //
  // No chat on the site: WhatsApp's own panel, whose message opens wa.me to
  // the business's number with the visitor's words and a code that carries
  // the page they were on (POST /whatsapp-start). No /init, no conversation,
  // no socket. The server draws nothing for this kind unless its number can
  // take it, so reaching here means it can.

  var WA_WORDS = {
    en: {
      title: "Chat with us", sub: "Write here and we'll continue on WhatsApp.", type: "Type a message",
      send: "Send on WhatsApp", close: "Close", open: "Message us on WhatsApp", dismiss: "Dismiss",
      now: "now", opening: "Continuing on WhatsApp", openLink: "Open WhatsApp",
      failed: "WhatsApp didn't open. Please try again.",
    },
    he: {
      title: "דברו איתנו", sub: "כתבו כאן ונמשיך בוואטסאפ.", type: "הקלידו הודעה",
      send: "שליחה בוואטסאפ", close: "סגירת החלון", open: "פתיחת חלון פנייה בוואטסאפ", dismiss: "סגירת ההזמנה",
      now: "עכשיו", opening: "ממשיכים בוואטסאפ", openLink: "פתיחת וואטסאפ",
      failed: "וואטסאפ לא נפתח. אפשר לנסות שוב.",
    },
  };

  var WA_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.2.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>';
  // WhatsApp's own send glyph (a paper plane).
  var WA_SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M1.101 21.757 23.8 12.028 1.101 2.3l.011 7.912 13.623 1.816-13.623 1.817-.011 7.912z"/></svg>';

  /**
   * The widget itself, host-agnostic: the code snippet and the storefront
   * bootstrap both draw it. opts: { host, shadow, widget, lang, initial,
   * assets (the origin of /widget/), session(k, v?) (per-visit storage),
   * start(text, lang) -> Promise<wa.me url> }. Returns the button.
   */
  window.__gotchaWhatsappWidget = function (opts) {
    var widget = opts.widget;
    var host = opts.host;
    var shadow = opts.shadow;
    var session = opts.session;
    var lang = opts.lang === "he" ? "he" : "en";
    var W = WA_WORDS[lang];
    var rtl = lang === "he";
    var L = (widget.ux && widget.ux.launcher) || {};
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var side = (mobile ? L.mobilePosition : L.position) === "left" ? "left" : "right";
    window.__gotchaLauncherPlace(host, L, side, mobile, 18);
    // The WhatsApp button's own default is 58px; a chosen size applies to it too.
    var fabSize = window.__gotchaLauncherSize(L, 58);
    host.style.setProperty("--gotcha-size", fabSize + "px");

    var style = document.createElement("style");
    style.textContent = [
      // The button's physical side, in either direction (flex-start is the right in RTL).
      ".wa{position:relative;display:flex;flex-direction:column;align-items:" + ((side === "right") !== rtl ? "flex-end" : "flex-start") + ";gap:10px;",
      "  font:400 15px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;color:#111B21;}",
      ".fab{width:" + fabSize + "px;height:" + fabSize + "px;border-radius:50%;border:0;padding:0;cursor:pointer;background:#25D366;color:#fff;",
      "  display:flex;align-items:center;justify-content:center;flex:none;",
      "  box-shadow:0 10px 26px rgba(37,211,102,.34),0 2px 6px rgba(11,20,26,.12);}",
      ".fab svg{width:" + Math.round(fabSize * 0.55) + "px;height:" + Math.round(fabSize * 0.55) + "px;}",
      ".fab .x{font-size:21px;line-height:1;}",
      ".fab:focus-visible,.pn button:focus-visible,.ts button:focus-visible,.pn textarea:focus-visible{outline:2px solid #008069;outline-offset:2px;}",
      ".ts{display:flex;align-items:center;gap:10px;background:#fff;border-radius:12px;padding:10px 13px;",
      "  box-shadow:0 8px 24px rgba(11,20,26,.16);animation:up .4s ease both;max-width:min(300px, calc(100vw - 36px));}",
      ".ts-t{border:0;background:none;padding:0;font:inherit;font-size:14px;font-weight:500;color:#111B21;cursor:pointer;text-align:start;}",
      ".ts-x{width:24px;height:24px;border:0;border-radius:50%;background:#F0F2F5;color:#54656F;font-size:11px;cursor:pointer;flex:none;padding:0;}",
      ".pn{width:min(92vw, 330px);border-radius:14px;overflow:hidden;background:#EFEAE2;box-shadow:0 12px 40px rgba(11,20,26,.28);}",
      ".hd{display:flex;align-items:center;gap:11px;padding:10px 13px;background:#008069;color:#fff;}",
      ".av{width:38px;height:38px;border-radius:50%;background:#fff;color:#2B2622;flex:none;display:flex;align-items:center;justify-content:center;",
      "  font:500 21px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;}",
      ".hd-t{flex:1;min-width:0;}",
      ".hd-n{font-size:15.5px;font-weight:600;line-height:1.2;}",
      ".hd-s{font-size:12.5px;opacity:.9;margin-top:2px;}",
      ".hd-x{width:32px;height:32px;border:0;border-radius:50%;background:transparent;color:#fff;font-size:17px;cursor:pointer;flex:none;padding:0;}",
      ".hd-x:hover{background:rgba(255,255,255,.16);}",
      ".ch{padding:16px 12px 14px;display:flex;flex-direction:column;align-items:flex-start;gap:6px;}",
      ".gr{max-width:85%;background:#fff;border-radius:0 10px 10px 10px;padding:7px 10px 6px;box-shadow:0 1px .5px rgba(11,20,26,.13);",
      "  font-size:14.5px;line-height:1.4;color:#111B21;white-space:pre-wrap;overflow-wrap:anywhere;}",
      "[dir='rtl'] .gr{border-radius:10px 0 10px 10px;}",
      ".gr-t{display:block;text-align:end;font-size:11px;color:#667781;margin-top:2px;}",
      ".nt{align-self:center;font-size:12.5px;color:#54656F;text-align:center;}",
      ".nt a{color:#008069;font-weight:600;}",
      ".nt[data-kind='err']{color:#B42318;}",
      ".cm{padding:6px 8px 8px;background:#F0F2F5;display:flex;align-items:flex-end;gap:6px;}",
      ".cm textarea{flex:1;min-width:0;min-height:44px;max-height:120px;box-sizing:border-box;border-radius:22px;border:0;background:#fff;",
      "  padding:11px 16px;font:inherit;font-size:16px;line-height:1.4;resize:none;color:#111B21;box-shadow:0 1px .5px rgba(11,20,26,.1);outline:none;}",
      "@media (min-width: 561px){.cm textarea{font-size:15px;}}",
      ".sd{width:44px;height:44px;flex:none;border:0;border-radius:50%;background:#00A884;color:#fff;cursor:pointer;",
      "  display:flex;align-items:center;justify-content:center;padding:0;}",
      ".sd:hover{background:#06CF9C;}",
      ".sd:disabled{opacity:.6;cursor:progress;}",
      ".sd svg{width:22px;height:22px;" + (rtl ? "transform:scaleX(-1);" : "") + "}",
      ".pw{display:flex;align-items:center;justify-content:center;gap:6px;padding:4px 0 8px;background:#F0F2F5;",
      "  font-size:11px;color:#667781;text-decoration:none;}",
      ".pw img{height:14px;width:auto;display:block;}",
      "@keyframes up{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}",
      "@media (prefers-reduced-motion: reduce){.ts{animation:none}}",
    ].join("\n");
    shadow.appendChild(style);

    var root = document.createElement("div");
    root.className = "wa";
    root.setAttribute("dir", rtl ? "rtl" : "ltr");
    root.setAttribute("lang", lang);
    shadow.appendChild(root);

    var panel = null;
    var teaser = null;
    var fab = document.createElement("button");
    fab.type = "button";
    fab.className = "fab";
    fab.setAttribute("data-act", "launcher");
    fab.setAttribute("data-look", "whatsapp");

    function paintFab(open) {
      fab.setAttribute("aria-expanded", open ? "true" : "false");
      fab.setAttribute("aria-label", open ? W.close : W.open);
      fab.innerHTML = open ? '<span class="x" aria-hidden="true">✕</span>' : WA_GLYPH;
    }

    function hideTeaser() {
      if (teaserTimer) { clearTimeout(teaserTimer); teaserTimer = null; }
      if (teaser && teaser.parentNode) teaser.parentNode.removeChild(teaser);
      teaser = null;
    }

    function closePanel() {
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
      panel = null;
      paintFab(false);
    }

    function openPanel() {
      hideTeaser();
      if (panel) return;
      panel = buildPanel();
      root.insertBefore(panel, root.firstChild);
      paintFab(true);
      var ta = panel.querySelector("textarea");
      try { ta.focus({ preventScroll: true }); } catch (e) {}
    }

    function buildPanel() {
      var pn = document.createElement("div");
      pn.className = "pn";
      pn.setAttribute("role", "dialog");
      pn.setAttribute("aria-label", W.title);
      pn.setAttribute("data-act", "wa-panel");

      var hd = document.createElement("div");
      hd.className = "hd";
      var av = document.createElement("span");
      av.className = "av";
      av.setAttribute("aria-hidden", "true");
      av.textContent = opts.initial || "";
      var tx = document.createElement("div");
      tx.className = "hd-t";
      var nm = document.createElement("div");
      nm.className = "hd-n";
      nm.textContent = W.title;
      var sb = document.createElement("div");
      sb.className = "hd-s";
      sb.textContent = W.sub;
      tx.appendChild(nm);
      tx.appendChild(sb);
      var x = document.createElement("button");
      x.type = "button";
      x.className = "hd-x";
      x.setAttribute("aria-label", W.close);
      x.setAttribute("data-act", "close");
      x.textContent = "✕";
      x.addEventListener("click", closePanel);
      hd.appendChild(av);
      hd.appendChild(tx);
      hd.appendChild(x);
      pn.appendChild(hd);

      // The greeting the business wrote (W1: ux.welcome.title). None, none shown.
      var ch = document.createElement("div");
      ch.className = "ch";
      var greeting = String((widget.ux && widget.ux.welcome && widget.ux.welcome.title) || "").trim();
      if (greeting) {
        var gr = document.createElement("div");
        gr.className = "gr";
        gr.setAttribute("data-act", "greeting");
        var gt = document.createElement("bdi");
        gt.textContent = greeting;
        var when = document.createElement("span");
        when.className = "gr-t";
        when.textContent = W.now;
        gr.appendChild(gt);
        gr.appendChild(when);
        ch.appendChild(gr);
      }
      var note = document.createElement("div");
      note.className = "nt";
      note.setAttribute("role", "status");
      note.hidden = true;
      ch.appendChild(note);
      pn.appendChild(ch);

      var cm = document.createElement("form");
      cm.className = "cm";
      var ta = document.createElement("textarea");
      ta.rows = 1;
      ta.setAttribute("dir", "auto");
      ta.setAttribute("placeholder", W.type);
      ta.setAttribute("aria-label", W.type);
      ta.setAttribute("maxlength", "500");
      var sd = document.createElement("button");
      sd.type = "submit";
      sd.className = "sd";
      sd.setAttribute("aria-label", W.send);
      sd.setAttribute("data-act", "wa-send");
      sd.innerHTML = WA_SEND;
      cm.appendChild(ta);
      cm.appendChild(sd);
      ta.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.shiftKey && !window.matchMedia("(max-width: 560px)").matches) {
          e.preventDefault();
          start();
        }
      });
      cm.addEventListener("submit", function (e) { e.preventDefault(); start(); });
      pn.appendChild(cm);

      var pw = document.createElement("a");
      pw.className = "pw";
      pw.href = "https://gotcha.co.il";
      pw.target = "_blank";
      pw.rel = "noopener";
      pw.setAttribute("dir", "ltr");
      pw.setAttribute("aria-label", "Powered by GOTCHA");
      var pwt = document.createElement("span");
      pwt.textContent = "Powered by";
      var pwl = document.createElement("img");
      pwl.src = opts.assets + "/widget/gotcha-line-dark.png";
      pwl.alt = "";
      pw.appendChild(pwt);
      pw.appendChild(pwl);
      pn.appendChild(pw);

      function say(kind, text, link) {
        note.hidden = false;
        note.setAttribute("data-kind", kind);
        note.textContent = text;
        if (link) {
          note.appendChild(document.createTextNode(" "));
          var a = document.createElement("a");
          a.href = link;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = W.openLink;
          note.appendChild(a);
          try { a.focus(); } catch (e) {}
        }
      }

      // The window opens inside the click and is pointed at wa.me once the
      // server answers: a window opened after an await is what popup
      // blockers block. Blocked anyway, the link is offered to tap.
      function start() {
        if (sd.disabled) return;
        var w = null;
        try { w = window.open("", "_blank"); } catch (e) { w = null; }
        sd.disabled = true;
        note.hidden = true;
        var text = ta.value.trim();
        Promise.resolve()
          .then(function () { return opts.start(text, lang); })
          .then(function (url) {
            if (!url) throw new Error("unavailable");
            if (w) {
              try { w.opener = null; } catch (e) {}
              w.location.href = url;
            }
            ta.value = "";
            say("ok", W.opening, w ? null : url);
          })
          .catch(function () {
            if (w) { try { w.close(); } catch (e) {} }
            say("err", W.failed);
          })
          .then(function () { sd.disabled = false; });
      }
      return pn;
    }

    fab.addEventListener("click", function () {
      if (panel) closePanel();
      else openPanel();
    });
    paintFab(false);
    root.appendChild(fab);

    // The teaser (W1: ux.proactive.message after its delay), once per visit.
    var teaserTimer = null;
    var cfg = widget.ux && widget.ux.proactive;
    var line = cfg && cfg.enabled ? String(cfg.message || "").trim() : "";
    var max = (cfg && Number(cfg.maxPerSession)) || 1;
    if (line && Number(session("popups") || 0) < max) {
      var seconds = Number(mobile && cfg.mobileDelaySeconds != null ? cfg.mobileDelaySeconds : cfg.delaySeconds) || 1;
      teaserTimer = setTimeout(function () {
        teaserTimer = null;
        if (panel) return;
        session("popups", String(Number(session("popups") || 0) + 1));
        teaser = document.createElement("div");
        teaser.className = "ts";
        teaser.setAttribute("role", "status");
        teaser.setAttribute("data-act", "popup");
        var t = document.createElement("button");
        t.type = "button";
        t.className = "ts-t";
        t.setAttribute("data-act", "popup-open");
        var tt = document.createElement("bdi");
        tt.textContent = line;
        t.appendChild(tt);
        t.addEventListener("click", openPanel);
        var tx = document.createElement("button");
        tx.type = "button";
        tx.className = "ts-x";
        tx.setAttribute("aria-label", W.dismiss);
        tx.setAttribute("data-act", "popup-close");
        tx.textContent = "✕";
        tx.addEventListener("click", hideTeaser);
        teaser.appendChild(t);
        teaser.appendChild(tx);
        root.insertBefore(teaser, fab);
      }, Math.max(900, seconds * 1000));
    }
    return fab;
  };
})();

window.__gotchaSiteMount = function (opts) {
  "use strict";

/* @launcher-core: inlined by scripts/widget/build-widget.mjs from scripts/widget/launcher-core.js. Edit there, then build. */
/*
 * The launcher and pop-up rules both storefront loaders draw by (widget
 * parity, Supervisor 16.12): the Shopify app embed's bootstrap and the code
 * snippet's gotcha-site. Each used to carry its own copy ("Mirrors
 * __gotchaLauncherPlace in gotcha-site.js, which this page never loads"),
 * and the copies drifted: the Shopify launcher ignored its size, its pop-up
 * waited for a second page view, and only the snippet's showed the deal.
 *
 * Inlined at build time, once per scope that uses it, as a private `LC`:
 * no extra request on the Shopify critical path, nothing new on the
 * merchant's window. ES5, no dependencies, like both files it lands in.
 */
var LC = (function () {
  "use strict";

  /**
   * The launcher's size (Omer, 08.12): ux.launcher.size in px, 44-96. Unset is
   * the design's own size: null, nothing, junk - and 48, the old default every
   * save used to write, which no merchant chose (Backend's prod count).
   */
  function size(L, unset) {
    var v = L && L.size;
    var n = Number(v);
    if (v == null || v === "" || !isFinite(n) || Math.round(n) === 48) return unset;
    return Math.max(44, Math.min(96, Math.round(n)));
  }

  /**
   * Where the launcher sits (Omer, 2026-11-24): the merchant's distance from
   * the chosen side and from the bottom, on a computer and on a phone, 0-200px.
   * The host carries them as --gotcha-side / --gotcha-bottom, and the size as
   * --gotcha-size: the chat bundle's panel and the pop-up read all three.
   */
  function place(host, L, side, mobile, defaultSide, sizePx) {
    L = L || {};
    function px(v, d) {
      var n = Number(v);
      return v != null && v !== "" && isFinite(n) ? Math.max(0, Math.min(200, Math.round(n))) : d;
    }
    var at = {
      side: px(mobile ? L.mobileOffsetSide : L.offsetSide, defaultSide),
      bottom: px(mobile ? L.mobileOffsetBottom : L.offsetBottom, 22),
    };
    host.style.setProperty(side, at.side + "px");
    host.style.setProperty("bottom", at.bottom + "px");
    host.style.setProperty(side === "left" ? "right" : "left", "auto");
    host.style.setProperty("--gotcha-side", at.side + "px");
    host.style.setProperty("--gotcha-bottom", at.bottom + "px");
    if (sizePx) host.style.setProperty("--gotcha-size", sizePx + "px");
    return at;
  }

  /**
   * The text colour that reads on the main colour: design 7's cream or its
   * ink, whichever contrasts more. Mirrors inkOn() in
   * frontend-v2/src/lib/brand-mark.ts (the preview) and the chat bundle.
   */
  function ink(hex) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
    if (!m) return "#FBF8F3";
    var lum = function (r, g, b) {
      var c = [r, g, b].map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    var l = lum(parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16));
    var cream = (lum(251, 248, 243) + 0.05) / (l + 0.05);
    var dark = (l + 0.05) / (lum(43, 38, 34) + 0.05);
    return cream >= dark ? "#FBF8F3" : "#2B2622";
  }

  /**
   * Whether the pop-up must wait for more page views first. Only the
   * page-views trigger counts them (Supervisor 16.12, the snippet's
   * behaviour): the server's default minPageViews is 2, and applied to every
   * trigger it kept a "time on page" pop-up off every shopper's first page.
   */
  function waitsForPageViews(cfg, visits) {
    if (!cfg || cfg.trigger !== "page_views") return false;
    var min = Number(cfg.minPageViews);
    return isFinite(min) && min > 1 && Number(visits) < min;
  }

  var DEAL_WORDS = {
    en: { deal: "Active deal", percentOff: "{n}% off", freeShipping: "Free shipping", code: "Coupon code {code}", until: "valid until {date}", nextDeal: "Next deal" },
    he: { deal: "מבצע פעיל", percentOff: "{n}% הנחה", freeShipping: "משלוח חינם", code: "קוד קופון {code}", until: "בתוקף עד {date}", nextDeal: "המבצע הבא" },
  };

  function dealSub(p, W, lang) {
    var sub = W.code.replace("{code}", String(p.code));
    var ends = p.expiresAt ? new Date(p.expiresAt) : null;
    if (ends && !isNaN(ends.getTime())) {
      var date = new Intl.DateTimeFormat(lang === "he" ? "he-IL" : "en-GB", { day: "numeric", month: "numeric" }).format(ends);
      sub += " · " + W.until.replace("{date}", date);
    }
    return sub;
  }

  /** One coupon (W9d) as a title and a line under it; null for one this cannot say. */
  function dealWords(p, lang) {
    var W = DEAL_WORDS[lang] || DEAL_WORDS.en;
    var amount = Number(p.amount);
    if (!p.code) return null;
    // Free shipping (Backend bd1fe183): said alone when the coupon takes nothing off.
    if (!isFinite(amount) || amount <= 0) {
      return p.freeShipping ? { title: W.freeShipping, sub: dealSub(p, W, lang) } : null;
    }
    var title;
    if (p.discountType === "percent") {
      title = W.percentOff.replace("{n}", String(Math.round(amount * 100) / 100));
    } else if (p.currency) {
      try {
        var sum = new Intl.NumberFormat(lang === "he" ? "he-IL" : "en-US", { style: "currency", currency: p.currency, maximumFractionDigits: 2 }).format(amount);
        title = W.percentOff.replace("{n}%", sum);
      } catch (e) { return null; }
    } else {
      return null;
    }
    if (p.freeShipping) title += " · " + W.freeShipping;
    return { title: title, sub: dealSub(p, W, lang) };
  }

  /**
   * The store's live coupons the merchant chose (W9d), one at a time, under
   * the pop-up's message. `null` when there are none it can say. `stop` ends
   * its turning; the caller calls it when the pop-up goes.
   */
  function dealStrip(promotions, lang, onOpen) {
    var W = DEAL_WORDS[lang] || DEAL_WORDS.en;
    var list = (promotions || []).map(function (p) { return p && dealWords(p, lang); }).filter(Boolean);
    if (!list.length) return null;
    var at = 0;
    var timer = null;
    var strip = document.createElement("div");
    strip.className = "deal";
    strip.setAttribute("data-act", "deals");
    var b = document.createElement("button");
    b.type = "button";
    b.className = "deal-b";
    var label = document.createElement("span");
    label.className = "deal-l";
    label.textContent = W.deal;
    var title = document.createElement("bdi");
    title.className = "deal-t";
    var sub = document.createElement("bdi");
    sub.className = "deal-s";
    b.appendChild(label);
    b.appendChild(title);
    b.appendChild(sub);
    b.addEventListener("click", function () { if (onOpen) onOpen(); });
    strip.appendChild(b);
    var dots = null;
    function paint() {
      title.textContent = list[at].title;
      sub.textContent = list[at].sub;
      if (dots) Array.prototype.forEach.call(dots.children, function (d, i) { d.setAttribute("data-on", i === at ? "1" : "0"); });
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    if (list.length > 1) {
      var col = document.createElement("span");
      col.className = "deal-c";
      var next = document.createElement("button");
      next.type = "button";
      next.className = "deal-n";
      next.setAttribute("aria-label", W.nextDeal);
      next.setAttribute("data-act", "deal-next");
      // Onward in reading order: left in Hebrew, right in English.
      next.innerHTML = lang === "he"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5"/><path d="m11 6-6 6 6 6"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';
      next.addEventListener("click", function () {
        at = (at + 1) % list.length;
        paint();
        // The visitor took over; the strip stops turning by itself.
        stop();
      });
      dots = document.createElement("span");
      dots.className = "deal-d";
      dots.setAttribute("aria-hidden", "true");
      list.forEach(function () { dots.appendChild(document.createElement("i")); });
      col.appendChild(next);
      col.appendChild(dots);
      strip.appendChild(col);
      var still = false;
      try { still = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
      if (!still) timer = setInterval(function () { at = (at + 1) % list.length; paint(); }, 4500);
    }
    paint();
    return { el: strip, stop: stop };
  }

  /** The deal strip's rules, for the pop-up's style sheet. */
  function dealCss(accent) {
    return [
      ".deal{display:flex;align-items:center;gap:10px;border-top:1px solid #EEE7DC;padding-top:10px;}",
      ".deal-b{flex:1;min-width:0;border:0;background:none;padding:0;font:inherit;text-align:start;color:#2B2622;",
      "  display:flex;flex-direction:column;gap:2px;cursor:pointer;}",
      ".deal-l{font-size:11.5px;color:#A8674F;}",
      ".deal-t{font-size:14px;font-weight:600;}",
      ".deal-s{font-size:12px;color:#8A7A6C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}",
      ".deal-c{display:flex;flex-direction:column;align-items:center;gap:6px;flex:none;}",
      ".deal-n{width:28px;height:28px;border-radius:8px;border:1px solid #E6DDD0;background:#fff;color:#2B2622;",
      "  display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;}",
      ".deal-n svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;}",
      ".deal-d{display:flex;gap:4px;}",
      ".deal-d i{width:5px;height:5px;border-radius:50%;background:#DDD3C6;}",
      ".deal-d i[data-on='1']{background:#2B2622;}",
      ".deal-b:focus-visible,.deal-n:focus-visible{outline:2px solid " + accent + ";outline-offset:2px;}",
    ].join("\n");
  }

  return { size: size, place: place, ink: ink, waitsForPageViews: waitsForPageViews, dealStrip: dealStrip, dealCss: dealCss };
})();
/* @launcher-core:end */

  var API = String(opts.api || "").replace(/\/+$/, "");
  var WIDGET_ID = String(opts.widgetId || "");
  if (!WIDGET_ID || window.__gotchaSiteMounted) return;
  window.__gotchaSiteMounted = true;

  var API_PATH = "/api/embedded-chat";
  var STORAGE_PREFIX = "cc_" + WIDGET_ID.slice(-12);

  // ── First-party storage only. No cookies, so nothing here is affected
  //    by third-party cookie blocking or a visitor's tracking settings.
  var store = {
    get: function (k) {
      try { return window.localStorage.getItem(STORAGE_PREFIX + "_" + k); } catch (e) { return null; }
    },
    set: function (k, v) {
      try { window.localStorage.setItem(STORAGE_PREFIX + "_" + k, v); } catch (e) {}
    },
    del: function (k) {
      try { window.localStorage.removeItem(STORAGE_PREFIX + "_" + k); } catch (e) {}
    },
  };

  function request(path, options) {
    return fetch(API + path, options).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) {
          var err = new Error(json.error || "request_failed");
          err.status = res.status;
          // A refusal's own data (the phone hand-off's 409 carries the code link).
          err.data = json.data;
          // And the whole body, as the Shopify bootstrap keeps it: the image
          // upload's 413 says its `max` and its 404 `error: "session"` at the top.
          err.body = json;
          throw err;
        }
        return json;
      });
    });
  }

  function post(path, body) {
    return request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      credentials: "omit",
    });
  }

  // ── The adapter ──────────────────────────────────────────────
  //
  // The bundle asks for the storefront's endpoints. This maps them onto
  // the ones this channel actually has. Anything the website widget has
  // no equivalent for resolves quietly rather than erroring: a missing
  // analytics endpoint must never break a conversation.

  function visitorId() {
    var existing = store.get("visitor");
    if (existing) return existing;
    var minted = "v_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    store.set("visitor", minted);
    return minted;
  }

  function normalizeMessages(raw) {
    return (raw || []).map(function (m) {
      return {
        id: m.id,
        direction: m.direction,
        body: m.body,
        messageType: m.messageType || "text",
        author: m.author || m.senderDisplayName || null,
        authorKind: m.direction === "INBOUND" ? "visitor" : m.authorKind || "ai",
        createdAt: m.createdAt || m.timestamp || new Date().toISOString(),
        // Product cards (W9b): the same shape as the storefront's.
        commerce: m.commerce || (m.metadata && m.metadata.commerce) || null,
        // An image either way (visitor images, 02.12): the bundle checks the url.
        mediaUrl: typeof m.mediaUrl === "string" ? m.mediaUrl : null,
        // A bot message's quick replies (03.12): the bundle checks each one.
        quickReplies: Array.isArray(m.quickReplies)
          ? m.quickReplies
          : m.metadata && Array.isArray(m.metadata.quickReplies) ? m.metadata.quickReplies : null,
      };
    });
  }

  // The visitor's proof that the conversation is theirs (from /init): the
  // server answers nothing for a conversation id alone.
  function loadMessages(conversationId) {
    var token = store.get("token") || "";
    return request(API_PATH + "/messages/" + encodeURIComponent(conversationId) + "?token=" + encodeURIComponent(token), {
      credentials: "omit",
    })
      .then(function (res) {
        var d = res.data || res;
        var messages = normalizeMessages(d.messages || d);
        // The conversation's state beside the list, when the server sends it
        // ({ data: [...], conversation: { isHandedOver } }). Only an explicit
        // true is "with a person"; an older answer reads as today.
        messages.handedOver = !!(res && res.conversation && res.conversation.isHandedOver === true);
        // Whether a bot answers this conversation (Backend ai 72b121289); passed
        // on only when the server says it, so an older answer changes nothing.
        var ai = res && res.conversation && res.conversation.aiReplies;
        if (typeof ai === "boolean") messages.aiReplies = ai;
        // The reply's phase (Backend feat/visitor-phase-1215): the poll sends it
        // beside `data`. Kept as sent - null ends a turn - and absent stays
        // absent, so the poll fallback draws "searching products" as the socket does.
        var has = Object.prototype.hasOwnProperty;
        if (res && has.call(res, "phase")) messages.phase = res.phase;
        else if (d && !Array.isArray(d) && has.call(d, "phase")) messages.phase = d.phase;
        return messages;
      })
      .catch(function () { return []; });
  }

  function adapterPost(fullPath, body) {
    var path = fullPath.indexOf(API_PATH) === 0 ? fullPath.slice(API_PATH.length) : fullPath;

    if (path === "/conversation") {
      // The bundle's "open or resume"; this channel calls it /init.
      return post(API_PATH + "/init", {
        widgetId: WIDGET_ID,
        visitorId: visitorId(),
        // Resume with the visitor's session token (the conversation id alone
        // never matched, so every page load used to start a new conversation).
        sessionToken: store.get("token") || undefined,
        pageUrl: window.location.href,
      }).then(function (res) {
        var d = (res && res.data) || {};
        if (!d.sessionId) throw new Error("unavailable");
        store.set("conversation", d.sessionId);
        if (d.sessionToken) store.set("token", d.sessionToken);
        // The bundle treats `session` as "we are ready to talk"; on this
        // channel the conversation id IS that token.
        store.set("session", d.sessionId);
        return loadMessages(d.sessionId).then(function (messages) {
          return {
            data: {
              conversationId: d.sessionId,
              status: "OPEN",
              isHandedOver: d.isHandedOver === true || messages.handedOver === true,
              // The read's word is the newer one; /init's when the read had none.
              aiReplies: typeof messages.aiReplies === "boolean" ? messages.aiReplies : typeof d.aiReplies === "boolean" ? d.aiReplies : undefined,
              messages: messages,
            },
          };
        });
      });
    }

    // Add to cart (W9c): the server checks the line against the store and
    // answers with the store's own add-to-cart link.
    if (path === "/cart/validate") {
      return post(API_PATH + "/cart/validate", {
        sessionId: store.get("conversation"),
        sessionToken: store.get("token"),
        productId: body && body.productId,
        variantId: body && body.variantId != null ? body.variantId : undefined,
        quantity: body && body.quantity,
      });
    }

    // Similar items (03.12): the server posts them into the conversation as a
    // product message and answers with it, read here like any other message.
    if (path === "/products/similar") {
      return post(API_PATH + "/products/similar", {
        sessionId: store.get("conversation"),
        sessionToken: store.get("token"),
        productId: body && body.productId,
      }).then(function (res) {
        var d = (res && res.data) || {};
        return { data: { message: d.message ? normalizeMessages([d.message])[0] : null, products: d.products || [] } };
      });
    }

    // The merchant's texts in the visitor's language (W10).
    if (path === "/texts") {
      return post(API_PATH + "/texts", { widgetId: WIDGET_ID, locale: body && body.locale });
    }

    if (path === "/message") {
      return post(API_PATH + "/message", {
        sessionId: store.get("conversation"),
        sessionToken: store.get("token"),
        visitorId: visitorId(),
        body: body && body.body,
        // A visitor's image: the url /upload gave for this conversation.
        mediaUrl: (body && body.mediaUrl) || undefined,
        messageType: (body && body.messageType) || undefined,
        // The page this message was written on (read now: a site can change
        // page without reloading the widget).
        context: pageContext(),
      });
    }

    // "Talk to a person" (2026-10-26): the server records the handover and
    // tells the team. It answers 403 when the merchant has not turned the
    // button on and 404 for a session that is not this visitor's; both
    // reject, and so does any answer that is not a handover, so the
    // visitor is never told "handed over" unless the server said so.
    if (path === "/handoff") {
      return post(API_PATH + "/handoff", {
        sessionId: store.get("conversation"),
        sessionToken: store.get("token"),
      }).then(function (res) {
        if (!(res && res.data && res.data.handedOver === true)) throw new Error("not_handed_over");
        return res;
      });
    }

    // /events, /lead and the cart endpoints have no equivalent
    // here. Resolving empty keeps the bundle's optional paths working
    // without inventing server behaviour that does not exist.
    return Promise.resolve({ data: {} });
  }

  function adapterGet(fullPath) {
    var path = fullPath.indexOf(API_PATH) === 0 ? fullPath.slice(API_PATH.length) : fullPath;
    var conversationId = store.get("conversation");
    if (path.indexOf("/messages") !== 0 || !conversationId) {
      return Promise.resolve({ data: { messages: [] } });
    }
    return loadMessages(conversationId).then(function (messages) {
      var data = { conversationId: conversationId, isHandedOver: messages.handedOver === true, aiReplies: messages.aiReplies, messages: messages };
      // Passed through only when the poll carried one: the chat reads a missing key as "no news".
      if (Object.prototype.hasOwnProperty.call(messages, "phase")) data.phase = messages.phase;
      return { data: data };
    });
  }

  // ── Boot ─────────────────────────────────────────────────────

  var host = null;
  var shadow = null;
  var app = null;
  var launcherButton = null;
  var launcherIcon = "";
  var launcherOpen = false;
  // The bubble carries the merchant's logo (once it has loaded).
  var launcherLogo = false;
  var startData = null;

  function setLauncherOpen(open) {
    launcherOpen = open;
    if (!launcherButton) return;
    var phone = window.matchMedia("(max-width: 560px)").matches;
    launcherButton.style.display = open && phone ? "none" : "";
    // Open, the bubble minimises the chat (design 7's chevron).
    launcherButton.innerHTML = open ? CHEVRON : launcherIcon;
    launcherButton.setAttribute("data-logo", launcherLogo && !open ? "1" : "0");
    launcherButton.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) hidePopup();
    decorateLauncher();
  }

  /**
   * The page the visitor is on, for the AI and the WhatsApp side to answer
   * about (Backend 2c32a9a1): a WooCommerce product page is
   * `body.single-product`; its id is the `postid-<id>` class (the AI
   * resolves by id first), and its slug the last segment of the path (or
   * `?product=` with plain permalinks), in any script, up to 120 characters.
   */
  function pageContext() {
    var path = window.location.pathname || "/";
    var body = document.body;
    var product = !!(body && body.classList && body.classList.contains("single-product"));
    var handle = null;
    var id = null;
    if (product) {
      var query = null;
      try { query = new URLSearchParams(window.location.search).get("product"); } catch (e) { query = null; }
      var segments = path.split("/").filter(Boolean);
      var slug = query || segments[segments.length - 1] || "";
      try { slug = decodeURIComponent(slug); } catch (e) {}
      slug = slug.trim().toLowerCase();
      if (slug && slug.length <= 120 && slug.indexOf("/") === -1) handle = slug;
      var m = /(?:^|\s)postid-(\d{1,12})(?:\s|$)/.exec(body.className || "");
      if (m) id = m[1];
    }
    var out = { pageType: product ? "product" : "page", productHandle: handle, path: path };
    if (id) out.productId = id;
    return out;
  }

  /**
   * The store's cart page, for "View cart" after a line is added (Omer,
   * 2026-10-25). The add link is the store's home with `?add-to-cart=`
   * (Backend's wooCartLine: storeUrl + "/"), so the cart is that path plus
   * "cart/": WooCommerce's default, a store in a subfolder included.
   */
  function wooCartPage(addLink) {
    try {
      var base = new URL(addLink.toString());
      base.search = "";
      base.hash = "";
      if (!/\/$/.test(base.pathname)) base.pathname += "/";
      return new URL("cart/", base).toString();
    } catch (e) { return null; }
  }

  /** The WhatsApp kind: the shared widget, with this channel's start (POST /whatsapp-start). */
  function mountWhatsapp(widget) {
    launcherButton = window.__gotchaWhatsappWidget({
      host: host,
      shadow: shadow,
      widget: widget,
      lang: langOf(widget),
      initial: initialOf(widget),
      assets: API,
      session: session,
      start: function (text, lang) {
        return post(API_PATH + "/whatsapp-start", {
          widgetId: WIDGET_ID,
          text: text || undefined,
          locale: lang,
          context: pageContext(),
        }).then(function (res) { return res && res.data && res.data.url; });
      },
    });
  }

  function mount(bootstrap) {
    host = document.createElement("div");
    host.id = "gotcha-chat-root";
    host.style.cssText = "position:fixed;z-index:2147483000;bottom:0;right:0;";
    document.body.appendChild(host);
    shadow = host.attachShadow({ mode: "open" });

    // The WhatsApp kind is WhatsApp's panel, not a chat on the site.
    if (bootstrap.widget.ux && bootstrap.widget.ux.kind === "whatsapp") {
      mountWhatsapp(bootstrap.widget);
      return;
    }

    app = window.__gotchaShopifyChatApp({
      api: API,
      assets: API,
      apiPath: API_PATH,
      context: (function () {
        var c = pageContext();
        return { pageType: c.pageType, productHandle: c.productHandle, locale: document.documentElement.lang || "en" };
      })(),
      availability: bootstrap.availability || "online",
      store: store,
      post: adapterPost,
      get: adapterGet,
      shadow: shadow,
      setUnread: function (n) { unreadCount = Number(n) || 0; paintBadge(); },
      // An open panel turns the launcher into its close (as in the design);
      // on a phone the panel fills the screen and has its own close, so the
      // launcher steps aside instead of sitting on the composer.
      onOpened: function () { setLauncherOpen(true); },
      onClosed: function () { setLauncherOpen(false); },
      widget: bootstrap.widget,
      // The socket instead of polling: this channel's visitor proves itself
      // with the session token from /init, and its pushed messages get the
      // same shape as polled ones.
      // Add to cart on the store (W9c): on the store's own host the link is
      // followed in place, so the visitor stays where they are and the line
      // lands in their cart; anywhere else the page goes to the store's link.
      // The cart page itself is not known, so none is offered.
      addToCart: function (line) {
        var target;
        try { target = new URL(line && line.cartUrl, window.location.href); } catch (e) { target = null; }
        if (!target || (target.protocol !== "https:" && target.protocol !== "http:")) return Promise.reject(new Error("unavailable"));
        if (target.origin === window.location.origin) {
          return fetch(target.toString(), { credentials: "same-origin", redirect: "follow" }).then(function (res) {
            if (!res.ok) throw new Error("unavailable");
            // WooCommerce themes refresh their mini-cart on this event.
            try { if (window.jQuery) window.jQuery(document.body).trigger("wc_fragment_refresh"); } catch (e) {}
            return { cartPage: wooCartPage(target) };
          });
        }
        try { window.top.location.href = target.toString(); } catch (e) { window.location.href = target.toString(); }
        return new Promise(function () {});
      },
      // Docked (design 7): the panel is the chat's place; the bubble and any
      // pop-up step aside until it is undocked.
      onDock: function (docked) {
        if (docked) hidePopup();
        if (launcherButton) launcherButton.style.display = docked ? "none" : "";
      },
      // "New conversation": this channel starts one when /init has no token.
      resetConversation: function () {
        store.del("conversation");
        store.del("token");
        store.del("session");
      },
      socketAuth: function () {
        return { webchatToken: store.get("token") || "", conversationId: store.get("conversation") || "" };
      },
      normalize: normalizeMessages,
      // "Continue on WhatsApp": the link (with the code) for this visitor's
      // conversation; `text` is the WhatsApp look's message to carry over.
      whatsappHandoff: function (opts) {
        return post(API_PATH + "/whatsapp-handoff", {
          sessionId: store.get("conversation"),
          sessionToken: store.get("token"),
          locale: opts && opts.locale,
          text: opts && opts.text,
          // "handover": the in-chat button after a hand-over (02.12).
          reason: (opts && opts.reason) || undefined,
        }).then(function (res) { return (res && res.data) || {}; });
      },
      // Visitor images (02.12): multipart to /upload with this visitor's proof.
      // Errors keep the route's status and body (413 carries `max`).
      upload: function (file) {
        var form = new FormData();
        form.append("file", file);
        form.append("sessionId", store.get("conversation") || "");
        form.append("sessionToken", store.get("token") || "");
        return request(API_PATH + "/upload", { method: "POST", body: form, credentials: "omit" });
      },
      // "phone" mode (2026-11-22): the visitor's number; the business's own
      // number writes to them in this same conversation. Errors keep the
      // route's code and status (`request`), so the form can say which.
      whatsappPhoneHandoff: function (opts) {
        return post(API_PATH + "/whatsapp-phone-handoff", {
          sessionId: store.get("conversation"),
          sessionToken: store.get("token"),
          phone: opts && opts.phone,
          locale: opts && opts.locale,
          text: opts && opts.text,
          consent: true,
          consentText: opts && opts.consentText,
        }).then(function (res) { return (res && res.data) || {}; });
      },
    });

    paintLauncher(bootstrap.widget);
  }

  // ── Language (the bundle's rule: the merchant's choice, else the page's) ──
  function langOf(widget) {
    var chosen = widget.appearance && widget.appearance.language;
    if (chosen === "he" || chosen === "en") return chosen;
    return /^he/i.test(String(document.documentElement.lang || "")) ? "he" : "en";
  }

  var WORDS = {
    en: {
      replies: "replies right away", close: "Close", resume: "Pick up where we left off?",
      cartWith: "We saw you added {product} to your cart. Any questions, or want to see what goes with it? I'm here.",
      cartWithout: "We saw you added something to your cart. Any questions? I'm here.",
    },
    he: {
      replies: "עונה מיד", close: "סגירה", resume: "רוצים להמשיך מאיפה שעצרנו?",
      cartWith: "ראינו שהוספתם את {product} לסל. יש שאלות, או שתרצו לראות עם מה זה הולך? אני כאן.",
      cartWithout: "ראינו שהוספתם מוצר לסל. יש שאלות? אני כאן.",
    },
  };

  /**
   * The business's name as a brand: the part before a tagline separator
   * ("Urban Supply - demo" -> "Urban Supply"). Mirrors brandName() in
   * frontend-v2/src/lib/brand-mark.ts, which draws the same mark in the
   * settings preview.
   */
  function brandName(widget) {
    var raw = String((widget.brand && widget.brand.name) || (widget.welcome && widget.welcome.assistantName) || "");
    var head = raw.split(/\s[-|·:\u2013\u2014]\s|\s*[|·]\s*/)[0] || raw;
    return head.trim().replace(/[\s\-|·:,;\u2013\u2014]+$/, "");
  }

  /** The brand's initial: the bubble's and the pop-up's mark (design 7, supervisor 2026-10-14). */
  function initialOf(widget) {
    // The server's (a whole grapheme, emoji and quotes skipped); the name's first letter before it shipped.
    if (widget.brand && widget.brand.initial) return String(widget.brand.initial);
    var name = brandName(widget);
    var letter = Array.from(name).filter(function (ch) { return /[\p{L}\p{N}]/u.test(ch); })[0] || "";
    return letter.toUpperCase();
  }

  /**
   * The merchant's one logo (Omer, 2026-10-25): the bubble, the pop-up and
   * the panel all draw appearance.logoUrl; a per-place image the legacy
   * editor wrote (ux.launcher.iconUrl, ux.welcome.avatarUrl) still wins
   * where it is set. Mirrors logoFor() in the chat bundle.
   */
  function logoOf(widget, override) {
    var pick = function (raw) {
      if (typeof raw !== "string" || !raw.trim()) return null;
      try {
        var u = new URL(raw, window.location.href);
        return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
      } catch (e) { return null; }
    };
    return pick(override) || pick(widget.appearance && widget.appearance.logoUrl);
  }

  /** Calls back once the image has loaded: the initial stays until then, and a dead link never replaces it. */
  function whenLoaded(url, done) {
    if (!url) return;
    var probe = new Image();
    probe.onload = function () { done(url); };
    probe.src = url;
  }

  var inkOn = LC.ink;

  var CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  var badge = null;
  var nudgeTyped = false;
  var unreadCount = 0;

  function paintBadge() {
    if (!badge) return;
    // A reply the visitor has not seen, or the pop-up waiting for them (design 7's "1").
    var n = unreadCount > 0 ? unreadCount : nudgeTyped && !launcherOpen ? 1 : 0;
    badge.textContent = n > 9 ? "9+" : n > 0 ? String(n) : "";
    badge.setAttribute("data-show", n > 0 && !launcherOpen ? "1" : "0");
  }

  /**
   * The launcher, drawn from the same config the storefront launcher uses
   * so the two are the same control with the same settings behind them.
   *
   * Design 7 ("GOTCHA Widgets on Store"): a 56px bubble in the main colour,
   * 22px from the bottom and the chosen side, carrying the brand's initial,
   * a pulsing green dot while someone answers, and a "1" when the pop-up is
   * waiting. Open, it is a chevron that minimises the chat.
   */
  function paintLauncher(widget) {
    var L = (widget.ux && widget.ux.launcher) || {};
    // The WhatsApp look: a round green launcher with the WhatsApp mark.
    var wa = !!(widget.ux && widget.ux.look === "whatsapp");
    if (wa) L = { size: L.size, position: L.position, mobilePosition: L.mobilePosition, offsetSide: L.offsetSide, offsetBottom: L.offsetBottom, mobileOffsetSide: L.mobileOffsetSide, mobileOffsetBottom: L.mobileOffsetBottom, shape: "circle", backgroundColor: "#25D366", iconColor: "#fff", shadow: 2 };
    var appearance = widget.appearance || {};
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var side = (mobile ? L.mobilePosition : L.position) === "left" ? "left" : "right";
    var accent = appearance.primaryColor || L.backgroundColor || "#2B2622";
    var online = startData && startData.availability !== "offline";

    // Design 7's place for both looks, 22px from the side and the bottom,
    // unless the merchant moved it (the pop-up and the panel follow).
    var size = LC.size(L, 56);
    LC.place(host, L, side, mobile, 22, size);

    var style = document.createElement("style");
    style.textContent = [
      ".ldr{position:relative;width:" + size + "px;height:" + size + "px;border-radius:50%;padding:0;border:0;cursor:pointer;",
      "  display:flex;align-items:center;justify-content:center;",
      // A pale main colour must not get pale text.
      "  background:" + (wa ? "#25D366" : accent) + ";color:" + (wa ? "#fff" : inkOn(accent)) + ";",
      "  box-shadow:0 1px 0 rgba(255,255,255,.12) inset,0 10px 28px rgba(43,38,34,.28);",
      "  transition:transform .2s ease;}",
      ".ldr:hover{transform:translateY(-2px);}",
      ".ldr:focus-visible{outline:3px solid " + (wa ? "#25D366" : accent) + ";outline-offset:3px;}",
      ".ldr svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none;}",
      ".ldr .chev{width:22px;height:22px;}",
      ".mark{font:500 " + Math.round(size * 0.43) + "px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;color:inherit;}",
      // A logo sits on white, as in the chat's disc: a merchant's mark is drawn for a light ground.
      ".ldr[data-logo='1']{background:#fff;}",
      ".ldr[data-logo='1'] .on{border-color:#fff;}",
      ".mark-img{display:block;max-width:" + Math.round(size * 0.6) + "px;max-height:" + Math.round(size * 0.6) + "px;object-fit:contain;}",
      // The online dot: someone is answering right now.
      ".on{position:absolute;top:3px;left:3px;width:11px;height:11px;border-radius:50%;box-sizing:border-box;",
      "  background:#5FA578;border:2px solid " + accent + ";}",
      ".on::after,.pav-on::after{content:'';position:absolute;inset:-2px;border-radius:50%;",
      "  background:rgba(80,190,100,.45);animation:pulse 1.8s ease-out infinite;pointer-events:none;}",
      "@keyframes pulse{0%{transform:scale(1);opacity:.9}70%{transform:scale(2.8);opacity:0}100%{transform:scale(2.8);opacity:0}}",
      ".bdg{position:absolute;top:-3px;right:-3px;min-width:20px;height:20px;box-sizing:border-box;border-radius:10px;",
      "  padding:0 5px;background:#C4552F;color:#fff;border:2px solid #FBF8F3;",
      "  font:700 11.5px/16px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;display:none;}",
      ".bdg[data-show='1']{display:block;}",

      // ── The pop-up (design 7): who is writing, typing, then the message ──
      // 12px above the launcher's top edge (90px at the default 22 and 56).
      ".pop{position:fixed;bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 12px);" + side + ":var(--gotcha-side, 22px);width:min(330px, calc(100vw - 44px));z-index:1;",
      "  font:400 14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;",
      "  color:#2B2622;animation:pin .35s cubic-bezier(.2,.75,.2,1);}",
      ".pop-c{position:relative;background:#fff;border-radius:" + (side === "right" ? "18px 18px 6px 18px" : "18px 18px 18px 6px") + ";",
      "  box-shadow:0 0 0 1px rgba(43,38,34,.07),0 20px 44px -12px rgba(43,38,34,.28);",
      "  padding:12px 12px 14px;display:flex;flex-direction:column;gap:10px;}",
      // The tail points at the bubble.
      ".pop-c::after{content:'';position:absolute;" + side + ":20px;bottom:-7px;width:16px;height:16px;background:#fff;",
      "  transform:rotate(45deg);border-radius:" + (side === "right" ? "0 0 4px 0" : "0 0 0 4px") + ";box-shadow:1px 1px 0 rgba(43,38,34,.07);}",
      ".pop-h{display:flex;align-items:center;gap:10px;}",
      ".pav{position:relative;width:32px;height:32px;border-radius:50%;flex:none;background:" + accent + ";color:" + inkOn(accent) + ";",
      "  display:flex;align-items:center;justify-content:center;",
      "  font:500 19px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;}",
      ".pav[data-logo='1']{background:#fff;box-shadow:0 0 0 1px #EEE7DC;}",
      ".pav img{display:block;max-width:22px;max-height:22px;object-fit:contain;}",
      ".pav-on{position:absolute;bottom:-1px;left:-1px;width:10px;height:10px;box-sizing:border-box;border-radius:50%;",
      "  background:#5FA578;border:2px solid #fff;}",
      ".pop-n{flex:1;min-width:0;display:flex;align-items:baseline;gap:8px;}",
      ".pop-n{flex-direction:column;align-items:flex-start;gap:1px;}",
      ".pop-nm{max-width:100%;font-size:14px;font-weight:600;color:#2B2622;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      ".pop-t{font-size:12px;color:#8A7A6C;}",
      // The store's live coupons the merchant chose (W9d): the shared core's rules.
      LC.dealCss(accent),
      ".pop-x{width:28px;height:28px;border-radius:8px;border:0;background:transparent;color:#8A7A6C;padding:0;",
      "  display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;}",
      ".pop-x:hover{background:#F3ECE2;}",
      ".pop-x svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;}",
      ".pop-x:focus-visible,.pop-m:focus-visible{outline:2px solid " + accent + ";outline-offset:2px;}",
      ".pop-ty{align-self:flex-start;margin-inline-start:42px;background:#F4EFE8;border-radius:16px;border-start-end-radius:4px;",
      "  padding:12px 14px;display:flex;align-items:center;gap:5px;}",
      ".pop-ty i{width:6px;height:6px;border-radius:50%;background:#A99C8E;animation:bounce 1.2s ease-in-out infinite;}",
      ".pop-ty i:nth-child(2){animation-delay:.15s}.pop-ty i:nth-child(3){animation-delay:.3s}",
      "@keyframes bounce{0%,60%,100%{transform:translateY(0);opacity:.45}30%{transform:translateY(-4px);opacity:1}}",
      ".pop-m{align-self:stretch;margin-inline-start:42px;border:0;text-align:start;background:#F4EFE8;",
      "  border-radius:16px;border-start-end-radius:4px;padding:10px 13px;font:inherit;font-size:14.5px;line-height:1.5;color:#2B2622;",
      "  display:flex;flex-direction:column;gap:3px;cursor:pointer;animation:pin .25s ease;}",
      ".pop-s{font-size:12.5px;color:#8A7A6C;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}",
      "@keyframes pin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}",
      "@media (prefers-reduced-motion: reduce){.ldr,.pop,.pop-m{transition:none;animation:none}.ldr:hover{transform:none}",
      "  .on::after,.pav-on::after{animation:none;opacity:0}.pop-ty i{animation:none;opacity:.6}}",
      "@media (forced-colors: active){.ldr{border:1px solid ButtonText;}}",
    ].join("\n");

    var button = document.createElement("button");
    button.className = "ldr";
    button.type = "button";
    button.setAttribute("data-act", "launcher");
    button.setAttribute("aria-label", (widget.welcome && widget.welcome.assistantName) || "Chat");
    button.setAttribute("aria-expanded", "false");
    if (wa) {
      button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" style="fill:currentColor;stroke:none"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.2.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>';
    } else {
      var mark = initialOf(widget);
      if (mark) {
        var span = document.createElement("span");
        span.className = "mark";
        span.setAttribute("dir", "ltr");
        span.setAttribute("aria-hidden", "true");
        span.textContent = mark;
        button.appendChild(span);
      } else {
        button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c5 0 9 3.36 9 7.5S17 18 12 18a10.7 10.7 0 0 1-3-.42L5 19l1.2-3.2A7.9 7.9 0 0 1 3 10.5C3 6.36 7 3 12 3z"/></svg>';
      }
    }
    launcherIcon = button.innerHTML;
    if (!wa) {
      whenLoaded(logoOf(widget, L.iconUrl), function (url) {
        var img = document.createElement("img");
        img.className = "mark-img";
        img.alt = "";
        img.src = url;
        launcherIcon = img.outerHTML;
        launcherLogo = true;
        if (launcherOpen) return;
        button.innerHTML = launcherIcon;
        button.setAttribute("data-logo", "1");
        decorateLauncher();
      });
    }
    button.addEventListener("click", function () {
      if (!app) return;
      if (launcherOpen && typeof app.close === "function") app.close();
      else app.open();
    });
    launcherButton = button;

    shadow.appendChild(style);
    shadow.appendChild(button);
    decorateLauncher(!wa && online);
    armPopup(widget, side, wa);
    armCartNudge(widget, wa);
  }

  /** The dot and the badge are children of the button: re-added after every repaint of its face. */
  var showDot = false;
  function decorateLauncher(dot) {
    if (dot != null) showDot = dot;
    if (!launcherButton) return;
    if (showDot && !launcherOpen) {
      var d = document.createElement("span");
      d.className = "on";
      d.setAttribute("aria-hidden", "true");
      launcherButton.appendChild(d);
    }
    badge = document.createElement("span");
    badge.className = "bdg";
    badge.setAttribute("aria-hidden", "true");
    badge.setAttribute("dir", "ltr");
    launcherButton.appendChild(badge);
    paintBadge();
  }

  // ── The pop-up ───────────────────────────────────────────────
  //
  // The message the merchant wrote, once per visit, after the time they
  // chose. Code-snippet sites had no pop-up at all, so the setting did
  // nothing there. Design 7: who is writing and "now", a moment of typing,
  // then the message - which opens the chat. A conversation already under
  // way is offered back instead ("Pick up where we left off?" and its last
  // line). Nothing is offered once the visitor has opened the chat.

  var popup = null;
  var popupTimer = null;

  function session(k, v) {
    try {
      if (v === undefined) return window.sessionStorage.getItem(STORAGE_PREFIX + "_" + k);
      window.sessionStorage.setItem(STORAGE_PREFIX + "_" + k, v);
    } catch (e) { return null; }
    return null;
  }

  function hidePopup() {
    if (popupTimer) { clearTimeout(popupTimer); popupTimer = null; }
    if (dealStop) { dealStop(); dealStop = null; }
    if (popup && popup.parentNode) popup.parentNode.removeChild(popup);
    popup = null;
    nudgeTyped = false;
    paintBadge();
  }

  // ── Add to cart (night item 5, Omer 2026-12-09) ─────────────────
  //
  // The store's own add-to-cart, seen from the page: Shopify's /cart/add and
  // /cart/add.js by fetch, XHR or a plain form, and WooCommerce's
  // added_to_cart. Every patch passes the call through untouched and swallows
  // its own errors: a nudge must never break a store's cart. A plain form
  // reloads the page, so it is remembered for this tab and said on the next
  // page if that comes within a minute.
  var CART_ADD = /\/cart\/add(\.js)?$/;
  var CART_NAME_MAX = 60;

  function cartPath(input) {
    try {
      var raw = typeof input === "string" ? input : (input && (input.url || input.href)) || "";
      return new URL(String(raw), window.location.href).pathname;
    } catch (e) { return ""; }
  }

  function cartName(raw) {
    var name = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
    if (!name) return null;
    return name.length > CART_NAME_MAX ? name.slice(0, CART_NAME_MAX - 1).trim() + "…" : name;
  }

  function cartItem(json) {
    var it = json && Array.isArray(json.items) && json.items.length ? json.items[0] : json;
    if (!it || typeof it !== "object") return { id: null, name: null };
    var id = it.product_id != null ? it.product_id : null;
    return { id: id == null ? null : String(id), name: cartName(it.product_title || it.title) };
  }

  /**
   * Every listener hears every add. The patches go in once per page, whoever
   * asks first (the snippet and the Shopify bootstrap can both be on a page):
   * a second patch would hear each add twice, a guard per listener none.
   */
  function watchCartAdds(onAdd) {
    var listeners = window.__gotchaCartListeners || (window.__gotchaCartListeners = []);
    var hooks = window.__gotchaCartHooks || (window.__gotchaCartHooks = {});
    listeners.push(onAdd);
    var fire = function (info) {
      var all = (window.__gotchaCartListeners || []).slice();
      for (var i = 0; i < all.length; i++) {
        try { all[i](info || { id: null, name: null }); } catch (e) {}
      }
    };

    if (typeof window.fetch === "function" && !window.fetch.__gotchaCart) {
      var realFetch = window.fetch;
      var patched = function (input) {
        var call = realFetch.apply(this, arguments);
        try {
          if (CART_ADD.test(cartPath(input))) {
            call.then(function (res) {
              if (!res || !res.ok) return;
              res.clone().json().then(function (j) { fire(cartItem(j)); }, function () { fire(null); });
            }, function () {});
          }
        } catch (e) {}
        return call;
      };
      patched.__gotchaCart = true;
      window.fetch = patched;
    }

    var X = window.XMLHttpRequest;
    if (X && X.prototype && !hooks.xhr) {
      hooks.xhr = true;
      var realOpen = X.prototype.open;
      var realSend = X.prototype.send;
      X.prototype.open = function (method, url) {
        try { this.__gotchaCartAdd = CART_ADD.test(cartPath(url)); } catch (e) {}
        return realOpen.apply(this, arguments);
      };
      X.prototype.send = function () {
        try {
          if (this.__gotchaCartAdd) {
            var x = this;
            x.addEventListener("load", function () {
              if (x.status < 200 || x.status >= 300) return;
              var j = null;
              try { j = JSON.parse(x.responseText); } catch (e) {}
              fire(cartItem(j));
            });
          }
        } catch (e) {}
        return realSend.apply(this, arguments);
      };
    }

    // A form that leaves the page: remembered, said on the next one.
    if (!hooks.submit) {
      hooks.submit = true;
      document.addEventListener("submit", function (e) {
        try {
          var form = e.target;
          if (!form || form.tagName !== "FORM") return;
          var woo = form.querySelector('[name="add-to-cart"]');
          if (!woo && !CART_ADD.test(cartPath(form.getAttribute("action") || ""))) return;
          var idEl = woo || form.querySelector('[name="product-id"]');
          var title = document.querySelector(".product_title, .product__title, h1");
          var og = document.querySelector('meta[property="og:title"]');
          var info = {
            id: idEl && idEl.value ? String(idEl.value) : null,
            name: cartName((title && title.textContent) || (og && og.getAttribute("content"))),
            at: Date.now(),
          };
          // Not a reload after all (the theme sends it itself)? The fetch is seen too, and
          // the same product is said once.
          window.sessionStorage.setItem("gotcha_cart_pending", JSON.stringify(info));
        } catch (err) {}
      }, true);
    }

    // What a form left on the page before this one.
    try {
      var left = JSON.parse(window.sessionStorage.getItem("gotcha_cart_pending") || "null");
      window.sessionStorage.removeItem("gotcha_cart_pending");
      if (left && Date.now() - Number(left.at) < 60000) {
        var once = { id: left.id || null, name: cartName(left.name) };
        setTimeout(function () { try { onAdd(once); } catch (e) {} }, 0);
      }
    } catch (e) {}

    // WooCommerce's own event, through its jQuery (often loaded after us).
    var hookWoo = function () {
      var $ = window.jQuery;
      if (hooks.woo || !$ || typeof $ !== "function") return;
      hooks.woo = true;
      $(document.body).on("added_to_cart", function (ev, fragments, hash, button) {
        var id = null;
        var name = null;
        try {
          if (button && button.data) {
            var raw = button.data("product_id");
            id = raw == null ? null : String(raw);
            var box = button.closest(".product");
            name = cartName(box.find(".woocommerce-loop-product__title, .product_title").first().text());
          }
        } catch (err) {}
        fire({ id: id, name: name });
      });
    };
    hookWoo();
    if (!hooks.woo) window.addEventListener("load", hookWoo, { once: true });
  }

  /** Once per product in this tab; a product with no id, once in all. True when already said. */
  function cartSaid(read, write, id) {
    var seen = [];
    try { seen = JSON.parse(read("cartNudged") || "[]") || []; } catch (e) { seen = []; }
    var key = id || "_";
    if (seen.indexOf(key) !== -1) return true;
    seen.push(key);
    if (seen.length > 30) seen = seen.slice(-30);
    write("cartNudged", JSON.stringify(seen));
    return false;
  }

  function cartLine(W, info) {
    // A function, so a name with "$&" in it is said as written.
    return info.name ? W.cartWith.replace("{product}", function () { return info.name; }) : W.cartWithout;
  }

  /** The chat's pop-up, with the cart's words, when the merchant turned it on (ux.cartNudge). */
  function armCartNudge(widget, wa) {
    if (wa || !(widget.ux && widget.ux.cartNudge && widget.ux.cartNudge.enabled)) return;
    watchCartAdds(function (info) {
      if (launcherOpen) return;
      if (cartSaid(session, session, info.id)) return;
      showPopup(widget, cartLine(WORDS[langOf(widget)], info), true);
    });
  }

  function armPopup(widget, side, wa) {
    var cfg = widget.ux && widget.ux.proactive;
    if (wa || !cfg || !cfg.enabled) return;
    var message = String(cfg.message || "").trim();
    if (!message) return;
    var max = Number(cfg.maxPerSession) || 1;
    if (Number(session("popups") || 0) >= max) return;
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var seconds = Number(mobile && cfg.mobileDelaySeconds != null ? cfg.mobileDelaySeconds : cfg.delaySeconds) || 1;
    // At least the moment the page needs to draw (design 7: never under 0.9s).
    popupTimer = setTimeout(function () { showPopup(widget, message); }, Math.max(900, seconds * 1000));
  }

  // The deal strip: the shared core's (scripts/widget/launcher-core.js).
  var dealStop = null;

  function showPopup(widget, message, cart) {
    if (!cart) popupTimer = null;
    if (launcherOpen) return;
    // The cart's words replace a teaser on screen; a teaser never replaces them.
    if (popup) {
      if (!cart) return;
      hidePopup();
    }
    // Only the merchant's teaser counts toward its once per visit.
    if (!cart) session("popups", String(Number(session("popups") || 0) + 1));
    var lang = langOf(widget);
    var W = WORDS[lang];
    var resuming = !cart && !!store.get("conversation");

    popup = document.createElement("div");
    popup.className = "pop";
    popup.setAttribute("role", "status");
    popup.setAttribute("aria-live", "polite");
    popup.setAttribute("dir", lang === "he" ? "rtl" : "ltr");
    popup.setAttribute("lang", lang);
    popup.setAttribute("data-act", "popup");
    var card = document.createElement("div");
    card.className = "pop-c";

    var head = document.createElement("div");
    head.className = "pop-h";
    var av = document.createElement("span");
    av.className = "pav";
    av.setAttribute("aria-hidden", "true");
    var face = document.createTextNode(initialOf(widget));
    av.appendChild(face);
    whenLoaded(logoOf(widget, widget.ux && widget.ux.welcome && widget.ux.welcome.avatarUrl), function (url) {
      var img = document.createElement("img");
      img.alt = "";
      img.src = url;
      if (face.parentNode) av.replaceChild(img, face);
      av.setAttribute("data-logo", "1");
    });
    if (startData && startData.availability !== "offline") {
      var dot = document.createElement("span");
      dot.className = "pav-on";
      av.appendChild(dot);
    }
    var names = document.createElement("span");
    names.className = "pop-n";
    var nm = document.createElement("bdi");
    nm.className = "pop-nm";
    nm.textContent = (widget.welcome && widget.welcome.assistantName) || brandName(widget);
    names.appendChild(nm);
    // "Replies right away" only while someone does.
    if (startData && startData.availability !== "offline") {
      var when = document.createElement("span");
      when.className = "pop-t";
      when.textContent = W.replies;
      names.appendChild(when);
    }
    var x = document.createElement("button");
    x.type = "button";
    x.className = "pop-x";
    x.setAttribute("aria-label", W.close);
    x.setAttribute("data-act", "popup-close");
    x.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    x.addEventListener("click", hidePopup);
    head.appendChild(av);
    head.appendChild(names);
    head.appendChild(x);
    card.appendChild(head);

    var typing = document.createElement("div");
    typing.className = "pop-ty";
    typing.setAttribute("aria-hidden", "true");
    typing.innerHTML = "<i></i><i></i><i></i>";
    card.appendChild(typing);
    popup.appendChild(card);
    shadow.appendChild(popup);

    var reveal = function (sub) {
      if (!popup) return;
      if (typing.parentNode) typing.parentNode.removeChild(typing);
      var msg = document.createElement("button");
      msg.type = "button";
      msg.className = "pop-m";
      msg.setAttribute("data-act", "popup-open");
      var text = document.createElement("bdi");
      text.textContent = resuming ? W.resume : message;
      msg.appendChild(text);
      if (sub) {
        var line = document.createElement("bdi");
        line.className = "pop-s";
        line.textContent = sub;
        msg.appendChild(line);
      }
      msg.addEventListener("click", function () {
        hidePopup();
        if (app) app.open();
      });
      card.appendChild(msg);
      // The "1" on the bubble is for a message the visitor has not read;
      // an offer to resume is not one.
      nudgeTyped = !resuming;
      paintBadge();
      var deals = cart ? null : LC.dealStrip(widget.promotions, lang, function () { hidePopup(); if (app) app.open(); });
      if (deals) { dealStop = deals.stop; card.appendChild(deals.el); }
    };

    var still = false;
    try { still = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
    var typed = new Promise(function (resolve) { setTimeout(resolve, still ? 0 : 1500); });
    var last = resuming
      ? loadMessages(store.get("conversation")).then(function (messages) {
          var m = messages.filter(function (it) { return it.body; }).pop();
          if (!m) return "";
          // A link in the line is said by its label, as in the chat itself.
          var line = String(m.body).split("\n")[0];
          var links = window.__gotchaLinks;
          return links ? links.plain(line, window.location.href, lang) : line;
        })
      : Promise.resolve("");
    Promise.all([typed, last]).then(function (r) { reveal(r[1]); }, function () { reveal(""); });
  }

  startData = opts.data;
  mount(opts.data);
};
