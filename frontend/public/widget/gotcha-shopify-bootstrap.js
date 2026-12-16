/**
 * GOTCHA Shopify Live Chat - bootstrap.
 *
 * This file is on the critical path of every storefront page, so it does
 * the minimum that has to happen there and nothing more:
 *
 *   1. read the page context the Liquid block published
 *   2. one POST to /bootstrap (branding + availability + session)
 *   3. draw the launcher inside a Shadow DOM host
 *   4. load the chat application ONLY when the shopper reaches for it
 *
 * The chat app - message list, product cards, carousel, cart flow - is a
 * separate file that most visitors never download. A merchant judges a
 * chat widget by what it costs them in Core Web Vitals long before they
 * judge it by its conversation quality.
 *
 * No dependencies. No bundler. The widget shares a page with an unknown
 * theme and an unknown set of other apps; shipping a framework here would
 * mean shipping a second copy of whatever the theme already loaded.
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

  var cfg = window.__gotchaShopifyChat;
  // Either identifier is enough to ASK. Neither is authority: the server
  // answers only if the request Origin belongs to the resolved store.
  // shopDomain is the App Store path; channelKey is recovery only.
  if (!cfg || (!cfg.shopDomain && !cfg.channelKey)) return;
  if (window.__gotchaShopifyChatLoaded) return;
  window.__gotchaShopifyChatLoaded = true;

  // Where GOTCHA lives. Prefer the explicit setting, but fall back to the
  // origin this very script was loaded from: whoever served the bootstrap
  // is by definition the deployment that owns this widget. That removes a
  // whole class of failure where a merchant (or a dev store) has the asset
  // host right and the API host wrong, and the two silently disagree.
  function originOfThisScript() {
    try {
      var el = document.currentScript;
      if (!el) {
        var all = document.getElementsByTagName("script");
        for (var i = all.length - 1; i >= 0; i--) {
          if (all[i].src && all[i].src.indexOf("gotcha-shopify-bootstrap") !== -1) { el = all[i]; break; }
        }
      }
      return el && el.src ? new URL(el.src, window.location.href).origin : "";
    } catch (e) {
      return "";
    }
  }

  var API = String(cfg.apiBase || originOfThisScript() || "").replace(/\/$/, "");
  var ASSETS = String(cfg.assetBase || "").replace(/\/$/, "");
  // Stamped by scripts/widget/build-widget.mjs. Content-hashed, so this
  // bootstrap can only ever load the exact bundle it was built against -
  // a hand-typed ?v= let four commits change the bundle without changing
  // its URL, and every cache kept serving the old one.
  var CHAT_BUNDLE = "gotcha-shopify-chat.58674c4d7024.js";
  // The shared WhatsApp widget (the WhatsApp kind), stamped the same way.
  var SITE_BUNDLE = "gotcha-site.ed2c48d5fbec.js";

  // The App Proxy subpath on the MERCHANT's domain. Must match `subpath`
  // and `prefix` in shopify.app.toml, or the request 404s and every
  // shopper stays anonymous.
  var PROXY_PATH = "/apps/" + (cfg.proxySubpath || "gotcha-chat");

  var IDENTITY = String(cfg.shopDomain || cfg.channelKey || "");
  var STORAGE_PREFIX = "gotcha_sfy_" + IDENTITY.slice(-12);

  // ── Storefront context (hints only; the server re-resolves truth) ──
  var context = {};
  try {
    var node = document.getElementById("gotcha-chat-context");
    if (node) context = JSON.parse(node.textContent || "{}");
  } catch (e) {
    context = {};
  }

  // ── First-party storage. No cookies at all, so nothing here is
  //    affected by third-party cookie blocking, ITP or a shopper's
  //    cross-site tracking preferences. ─────────────────────────────
  var store = {
    get: function (k) {
      try {
        return window.localStorage.getItem(STORAGE_PREFIX + "_" + k);
      } catch (e) {
        return null;
      }
    },
    set: function (k, v) {
      try {
        window.localStorage.setItem(STORAGE_PREFIX + "_" + k, v);
      } catch (e) {
        /* private mode - the session simply won't survive a reload */
      }
    },
    del: function (k) {
      try {
        window.localStorage.removeItem(STORAGE_PREFIX + "_" + k);
      } catch (e) {}
    },
  };

  function post(path, body, token) {
    var headers = { "Content-Type": "application/json" };
    if (token) headers["X-Visitor-Token"] = token;
    return fetch(API + path, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(body || {}),
      credentials: "omit",
      mode: "cors",
    }).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (json) {
          if (!res.ok) {
            var err = new Error(json.error || "request_failed");
            err.status = res.status;
            err.body = json;
            throw err;
          }
          return json;
        });
    });
  }

  /**
   * Visitor images (02.12): multipart to /api/shopify-chat/upload with the
   * visitor's token in the header, as the other routes take it. Errors keep
   * the status and the body (413 carries `max`).
   */
  function upload(file, token) {
    var form = new FormData();
    form.append("file", file);
    var headers = {};
    if (token) headers["X-Visitor-Token"] = token;
    return fetch(API + "/api/shopify-chat/upload", {
      method: "POST",
      headers: headers,
      body: form,
      credentials: "omit",
      mode: "cors",
    }).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (json) {
          if (!res.ok) {
            var err = new Error(json.error || "request_failed");
            err.status = res.status;
            err.body = json;
            throw err;
          }
          return json;
        });
    });
  }

  // ── Host element ────────────────────────────────────────────────
  //
  // One fixed-position host, one closed-ish shadow root. `all: initial`
  // on the host is what guarantees a theme's aggressive `* { }` rules
  // cannot reach in, and Shadow DOM guarantees our styles cannot leak
  // out and reflow the merchant's layout.
  var host = document.createElement("div");
  host.id = "gotcha-chat-root";
  host.setAttribute("data-gotcha", "chat");
  host.style.cssText = "all: initial; position: fixed; z-index: 2147483000;";
  var shadow = host.attachShadow({ mode: "open" });

  var state = {
    cfg: cfg,
    api: API,
    assets: ASSETS,
    context: context,
    store: store,
    post: post,
    upload: upload,
    shadow: shadow,
    host: host,
    session: null,
    widget: null,
    availability: "online",
    open: false,
    unread: 0,
  };

  // ── Launcher ────────────────────────────────────────────────────

  var launcherStyle = document.createElement("style");
  var launcher = document.createElement("button");
  // A stable hook for verification, for the same reason the close button
  // has one: matching on tag or class made an acceptance test click the
  // wrong control and report a pass.
  launcher.setAttribute("data-act", "launcher");
  var badge = document.createElement("span");

  var ICONS = {
    chat:
      '<path d="M12 3c5 0 9 3.36 9 7.5S17 18 12 18a10.7 10.7 0 0 1-3-.42L5 19l1.2-3.2A7.9 7.9 0 0 1 3 10.5C3 6.36 7 3 12 3Z"/>',
    sparkle:
      '<path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z"/>',
    bag:
      '<path d="M6 8h12l-1 12H7L6 8Zm3 0V6a3 3 0 1 1 6 0v2"/>',
    question:
      '<path d="M12 17h.01M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7"/>',
  };

  // ── Design 7 ("GOTCHA Widgets on Store") ─────────────────────────
  //
  // The same bubble and pop-up the code snippet draws (gotcha-site.js):
  // a 56px bubble (or the merchant's size, 44-96) in the main colour with the brand's initial and the
  // online dot, at the merchant's distance from the bottom and the chosen
  // side (22px unless set; LC.place, the shared core); the pop-up says
  // who is writing, types, then shows the merchant's message. The legacy
  // launcher shape, shadow, label and custom icon are no longer read
  // (supervisor-approved, 2026-10-14). Its size is read again: ux.launcher.size
  // (Omer 08.12, which the snippet already honoured; Supervisor 16.12, parity).

  var WORDS = {
    en: {
      replies: "replies right away", close: "Close", open: "Open chat", minimise: "Minimise",
      cartWith: "We saw you added {product} to your cart. Any questions, or want to see what goes with it? I'm here.",
      cartWithout: "We saw you added something to your cart. Any questions? I'm here.",
    },
    he: {
      replies: "עונה מיד", close: "סגירה", open: "פתיחת הצ׳אט", minimise: "מזעור",
      cartWith: "ראינו שהוספתם את {product} לסל. יש שאלות, או שתרצו לראות עם מה זה הולך? אני כאן.",
      cartWithout: "ראינו שהוספתם מוצר לסל. יש שאלות? אני כאן.",
    },
  };

  function langOf(widget) {
    var chosen = widget && widget.appearance && widget.appearance.language;
    if (chosen === "he" || chosen === "en") return chosen;
    return /^he/i.test(String(context.locale || document.documentElement.lang || "")) ? "he" : "en";
  }

  // The ink on the main colour: the shared core's (scripts/widget/launcher-core.js).
  var inkOn = LC.ink;

  /** The server's initial (widget.brand), else the name's first letter or digit. */
  function brandInitial(widget) {
    if (widget.brand && widget.brand.initial) return String(widget.brand.initial);
    var name = String((widget.brand && widget.brand.name) || (widget.welcome && widget.welcome.assistantName) || "");
    var letter = Array.from(name).filter(function (ch) { return /[\p{L}\p{N}]/u.test(ch); })[0] || "";
    return letter.toUpperCase();
  }

  /** The merchant's one logo, else a per-place image legacy wrote. Mirrors logoOf() in gotcha-site.js. */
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

  var WA_GLYPH = '<svg viewBox="0 0 24 24" aria-hidden="true" style="fill:currentColor;stroke:none"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.2.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>';
  var CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  var launcherFace = "";
  var launcherLogo = false;
  var showDot = false;
  var teaserTyped = false;
  var launcherSide = "right";

  /** The face, the dot and the badge: repainted whenever the chat opens or closes. */
  function paintFace() {
    launcher.innerHTML = state.open ? CHEVRON : launcherFace;
    launcher.setAttribute("data-logo", launcherLogo && !state.open ? "1" : "0");
    if (showDot && !state.open) {
      var d = document.createElement("span");
      d.className = "on";
      d.setAttribute("aria-hidden", "true");
      launcher.appendChild(d);
    }
    launcher.appendChild(badge);
    paintBadge();
  }

  /** A reply the shopper has not seen, or the pop-up waiting for them (design 7's "1"). */
  function paintBadge() {
    var n = state.unread > 0 ? state.unread : teaserTyped && !state.open ? 1 : 0;
    badge.textContent = n > 9 ? "9+" : n > 0 ? String(n) : "";
    badge.setAttribute("data-show", n > 0 && !state.open ? "1" : "0");
  }


  function paintLauncher(widget) {
    var a = widget.appearance || {};
    var L = (widget.ux && widget.ux.launcher) || null;
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var wa = !!(widget.ux && widget.ux.look === "whatsapp");
    var side = (L ? (mobile ? L.mobilePosition : L.position) : a.launcherPosition) === "left" ? "left" : "right";
    var accent = a.primaryColor || (L && L.backgroundColor) || "#2B2622";
    var bg = wa ? "#25D366" : accent;
    var fg = wa ? "#fff" : inkOn(accent);
    launcherSide = side;
    showDot = !wa && state.availability !== "offline";

    // The merchant's place and size (ux.launcher), through the shared core: the
    // host carries --gotcha-side/-bottom/-size, which the chat's panel reads.
    var size = LC.size(L, 56);
    LC.place(host, L, side, mobile, 22, size);

    launcherStyle.textContent = [
      ":host { all: initial; }",
      ".ldr{position:relative;width:" + size + "px;height:" + size + "px;border-radius:50%;padding:0;border:0;cursor:pointer;",
      "  display:flex;align-items:center;justify-content:center;background:" + bg + ";color:" + fg + ";",
      "  box-shadow:0 1px 0 rgba(255,255,255,.12) inset,0 10px 28px rgba(43,38,34,.28);transition:transform .2s ease;}",
      ".ldr:hover{transform:translateY(-2px);}",
      ".ldr:focus-visible{outline:3px solid " + bg + ";outline-offset:3px;}",
      ".ldr svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none;}",
      ".ldr .chev{width:22px;height:22px;}",
      ".ldr[data-busy='1']{cursor:progress;}",
      ".mark{font:500 " + Math.round(size * 0.43) + "px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;color:inherit;}",
      // A logo sits on white, as in the chat's disc.
      ".ldr[data-logo='1']{background:#fff;}",
      ".ldr[data-logo='1'] .on{border-color:#fff;}",
      ".mark-img{display:block;max-width:" + Math.round(size * 0.6) + "px;max-height:" + Math.round(size * 0.6) + "px;object-fit:contain;}",
      ".on{position:absolute;top:3px;left:3px;width:11px;height:11px;border-radius:50%;box-sizing:border-box;",
      "  background:#5FA578;border:2px solid " + accent + ";}",
      ".on::after,.pav-on::after{content:'';position:absolute;inset:-2px;border-radius:50%;",
      "  background:rgba(80,190,100,.45);animation:pulse 1.8s ease-out infinite;pointer-events:none;}",
      "@keyframes pulse{0%{transform:scale(1);opacity:.9}70%{transform:scale(2.8);opacity:0}100%{transform:scale(2.8);opacity:0}}",
      ".bdg{position:absolute;top:-3px;right:-3px;min-width:20px;height:20px;box-sizing:border-box;border-radius:10px;",
      "  padding:0 5px;background:#C4552F;color:#fff;border:2px solid #FBF8F3;",
      "  font:700 11.5px/16px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;display:none;}",
      ".bdg[data-show='1']{display:block;}",
      // The pop-up, above the bubble on its side (it moves with the host).
      ".pop{position:absolute;bottom:" + (size + 12) + "px;" + side + ":0;width:min(330px, calc(100vw - 44px));",
      "  font:400 14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;",
      "  color:#2B2622;animation:pin .35s cubic-bezier(.2,.75,.2,1);}",
      ".pop-c{position:relative;background:#fff;border-radius:" + (side === "right" ? "18px 18px 6px 18px" : "18px 18px 18px 6px") + ";",
      "  box-shadow:0 0 0 1px rgba(43,38,34,.07),0 20px 44px -12px rgba(43,38,34,.28);",
      "  padding:12px 12px 14px;display:flex;flex-direction:column;gap:10px;}",
      ".pop-c::after{content:'';position:absolute;" + side + ":20px;bottom:-7px;width:16px;height:16px;background:#fff;",
      "  transform:rotate(45deg);border-radius:" + (side === "right" ? "0 0 4px 0" : "0 0 0 4px") + ";box-shadow:1px 1px 0 rgba(43,38,34,.07);}",
      ".pop-h{display:flex;align-items:center;gap:10px;}",
      ".pav{position:relative;width:32px;height:32px;border-radius:50%;flex:none;background:" + accent + ";color:" + inkOn(accent) + ";",
      "  display:flex;align-items:center;justify-content:center;font:500 19px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;}",
      ".pav[data-logo='1']{background:#fff;box-shadow:0 0 0 1px #EEE7DC;}",
      ".pav img{display:block;max-width:22px;max-height:22px;object-fit:contain;}",
      ".pav-on{position:absolute;bottom:-1px;left:-1px;width:10px;height:10px;box-sizing:border-box;border-radius:50%;",
      "  background:#5FA578;border:2px solid #fff;}",
      ".pop-n{flex:1;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:1px;}",
      ".pop-nm{max-width:100%;font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
      ".pop-t{font-size:12px;color:#8A7A6C;}",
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
      "  cursor:pointer;animation:pin .25s ease;}",
      "@keyframes pin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}",
      // The store's live coupons the merchant chose (W9d): the shared core's rules.
      LC.dealCss(accent),
      "@media (prefers-reduced-motion: reduce){.ldr,.pop,.pop-m{transition:none;animation:none}.ldr:hover{transform:none}",
      "  .on::after,.pav-on::after{animation:none;opacity:0}.pop-ty i{animation:none;opacity:.6}}",
      "@media (forced-colors: active){.ldr{border:1px solid ButtonText;}}",
    ].join("\n");

    launcher.className = "ldr";
    launcher.type = "button";
    launcher.setAttribute("aria-haspopup", "dialog");
    launcher.setAttribute("aria-expanded", "false");
    launcher.setAttribute("aria-label", (widget.welcome && widget.welcome.assistantName) || WORDS[langOf(widget)].open);
    if (wa) {
      launcherFace = WA_GLYPH;
    } else {
      var initial = brandInitial(widget);
      launcherFace = initial
        ? '<span class="mark" dir="ltr" aria-hidden="true">' + escapeAttr(initial) + "</span>"
        : '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS.chat + "</svg>";
      var L = (widget.ux && widget.ux.launcher) || {};
      whenLoaded(logoOf(widget, L.iconUrl), function (url) {
        launcherFace = '<img class="mark-img" alt="" src="' + escapeAttr(url) + '">';
        launcherLogo = true;
        paintFace();
      });
    }
    badge.className = "bdg";
    badge.setAttribute("aria-hidden", "true");
    // "9+" is a count, not prose: it stays left to right.
    badge.setAttribute("dir", "ltr");
    paintFace();
  }

  /**
   * Safe, read-only view of widget state for debugging a live storefront.
   *
   * Exposed always because a widget that misbehaves does so in
   * production, on a merchant's store, where a build flag helps nobody.
   * It carries no tenant id, no channel id, no session token, no message
   * content and no AI configuration - only what somebody staring at a
   * stuck widget needs.
   */
  window.__GOTCHA_CHAT_DEBUG__ = function () {
    var info = {
      bootstrapBundle: CHAT_BUNDLE,
      bootstrapSrc: (document.currentScript && document.currentScript.src) || "(async)",
      instances: document.querySelectorAll("#gotcha-chat-root").length,
      open: !!state.open,
      closedByVisitor: closedByVisitor(),
      teaserVisible: !!teaserEl,
      teaserTimerActive: !!teaserTimer,
      unread: state.unread || 0,
      userInteracted: userInteracted,
      visitorMuted: visitorMuted(),
      availability: state.availability || null,
      appLoaded: !!app,
    };
    try { if (app && app.debugState) info.app = app.debugState(); } catch (e) { info.app = "unavailable"; }
    return info;
  };

  // ── Proactive teaser ─────────────────────────────────────────
  //
  // Every rule below is a reason NOT to interrupt somebody, which is why
  // they are all checked before any reason to. The defaults are off, and
  // when a merchant turns it on it is a teaser they can ignore rather
  // than a panel that takes over their screen.
  //
  // Mirrors shouldShowTeaser() in @chatcenter/shared - same reason as the
  // sound rules: no bundler here, so the logic is duplicated on purpose
  // and tested on both sides.

  // Set the moment the shopper clicks X, and never cleared for the life
  // of this page view. The launcher can still reopen - that is the
  // shopper asking - but nothing automatic may.
  var visitorClosed = false;
  function closedByVisitor() {
    if (visitorClosed) return true;
    // The app owns the authoritative flag once it is loaded.
    try { return !!(app && app.closedByVisitor && app.closedByVisitor()); } catch (e) { return false; }
  }

  var teaserEl = null;
  var teaserTimer = null;
  var teaserShown = false;

  function pStore(key, fallback) {
    try { var v = window.localStorage.getItem("gotcha_sfy_p_" + key); return v === null ? fallback : v; }
    catch (e) { return fallback; }
  }
  function pSet(key, value) {
    try { window.localStorage.setItem("gotcha_sfy_p_" + key, String(value)); } catch (e) {}
  }
  function sStore(key, fallback) {
    try { var v = window.sessionStorage.getItem("gotcha_sfy_p_" + key); return v === null ? fallback : v; }
    catch (e) { return fallback; }
  }
  function sSet(key, value) {
    try { window.sessionStorage.setItem("gotcha_sfy_p_" + key, String(value)); } catch (e) {}
  }

  function teaserAllowed(cfg) {
    if (!cfg || !cfg.enabled) return false;
    if (state.open) return false;
    // A shopper who closed the panel has answered the question the teaser
    // exists to ask. Nothing auto-opens or re-offers for this page view.
    if (closedByVisitor()) return false;
    // Somebody already talking to us is not somebody to interrupt.
    if (state.store.get("conversation")) return false;
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    if (mobile ? !cfg.mobileEnabled : !cfg.desktopEnabled) return false;
    if (cfg.respectBusinessHours && state.availability === "offline") return false;
    if (Number(sStore("session", 0)) >= cfg.maxPerSession) return false;
    if (Number(pStore("ever", 0)) >= cfg.maxPerVisitor) return false;

    var visits = Number(pStore("visits", 0));
    if (cfg.firstVisitOnly && visits > 1) return false;
    if (cfg.returningVisitorOnly && visits <= 1) return false;

    var dismissed = Number(pStore("dismissed", 0));
    if (dismissed && Date.now() - dismissed < cfg.cooldownHours * 3600000) return false;

    var path = location.pathname || "/";
    for (var i = 0; i < cfg.excludeUrls.length; i++) if (path.indexOf(cfg.excludeUrls[i]) === 0) return false;
    if (cfg.includeUrls.length) {
      var included = false;
      for (var j = 0; j < cfg.includeUrls.length; j++) if (path.indexOf(cfg.includeUrls[j]) === 0) included = true;
      if (!included) return false;
    }
    // Only the page-views trigger waits for page views (the shared core).
    if (LC.waitsForPageViews(cfg, visits)) return false;
    return true;
  }

  function showTeaser(cfg) {
    if (teaserShown || !teaserAllowed(cfg)) return;
    teaserShown = true;
    sSet("session", Number(sStore("session", 0)) + 1);
    pSet("ever", Number(pStore("ever", 0)) + 1);

    if (cfg.autoOpen) { openChat(); return; }
    drawTeaser(cfg.message, {
      deals: true,
      // A dismissal is a decision, and it is remembered for the cooldown.
      onDismiss: function () { pSet("dismissed", Date.now()); },
      onTap: null,
    });
    if (cfg.playSound) state.playSound("proactive");
  }

  /**
   * The pop-up itself, for the merchant's teaser and for the cart's words (night item 5).
   * `onDismiss` and `onTap` run before it closes; a tap opens the chat.
   */
  function drawTeaser(message, opts) {
    if (teaserEl) hideTeaser();
    // Design 7's pop-up: who is writing, a moment of typing, then the
    // merchant's message, which opens the chat. The legacy title and action
    // button are not drawn: Settings writes neither.
    var widget = state.widget;
    var W = WORDS[langOf(widget)];
    var online = state.availability !== "offline";
    teaserEl = document.createElement("div");
    teaserEl.className = "pop";
    teaserEl.setAttribute("data-act", "popup");
    teaserEl.setAttribute("dir", langOf(widget) === "he" ? "rtl" : "ltr");
    var card = document.createElement("div");
    card.className = "pop-c";
    var head = document.createElement("div");
    head.className = "pop-h";
    var av = document.createElement("span");
    av.className = "pav";
    av.setAttribute("aria-hidden", "true");
    var face = document.createTextNode(brandInitial(widget));
    av.appendChild(face);
    whenLoaded(logoOf(widget, widget.ux && widget.ux.welcome && widget.ux.welcome.avatarUrl), function (url) {
      var img = document.createElement("img");
      img.alt = "";
      img.src = url;
      if (face.parentNode) av.replaceChild(img, face);
      av.setAttribute("data-logo", "1");
    });
    if (online) {
      var dot = document.createElement("span");
      dot.className = "pav-on";
      av.appendChild(dot);
    }
    var names = document.createElement("span");
    names.className = "pop-n";
    var nm = document.createElement("bdi");
    nm.className = "pop-nm";
    nm.textContent = (widget.welcome && widget.welcome.assistantName) || (widget.brand && widget.brand.name) || "";
    names.appendChild(nm);
    if (online) {
      var when = document.createElement("span");
      when.className = "pop-t";
      when.textContent = W.replies;
      names.appendChild(when);
    }
    var dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "pop-x";
    dismiss.setAttribute("aria-label", W.close);
    dismiss.setAttribute("data-act", "popup-close");
    dismiss.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    dismiss.addEventListener("click", function () {
      if (opts.onDismiss) opts.onDismiss();
      hideTeaser();
    });
    head.appendChild(av);
    head.appendChild(names);
    head.appendChild(dismiss);
    card.appendChild(head);
    var typing = document.createElement("div");
    typing.className = "pop-ty";
    typing.setAttribute("aria-hidden", "true");
    typing.innerHTML = "<i></i><i></i><i></i>";
    card.appendChild(typing);
    teaserEl.appendChild(card);
    teaserEl.setAttribute("role", "status");
    shadow.appendChild(teaserEl);
    var shown = teaserEl;
    var still = false;
    try { still = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
    setTimeout(function () {
      if (teaserEl !== shown) return;
      if (typing.parentNode) typing.parentNode.removeChild(typing);
      var msg = document.createElement("button");
      msg.type = "button";
      msg.className = "pop-m";
      msg.setAttribute("data-act", "popup-open");
      var text = document.createElement("bdi");
      text.textContent = message;
      msg.appendChild(text);
      msg.addEventListener("click", function () {
        if (opts.onTap) opts.onTap();
        hideTeaser();
        openChat();
      });
      card.appendChild(msg);
      // The deal, as the code snippet's pop-up draws it: only under the merchant's own message.
      var deals = opts.deals ? LC.dealStrip(widget.promotions, langOf(widget), function () { hideTeaser(); openChat(); }) : null;
      if (deals) { dealStop = deals.stop; card.appendChild(deals.el); }
      teaserTyped = true;
      paintBadge();
    }, still ? 0 : 1500);
  }

  var dealStop = null;
  function hideTeaser() {
    if (dealStop) { dealStop(); dealStop = null; }
    if (teaserEl && teaserEl.parentNode) teaserEl.parentNode.removeChild(teaserEl);
    teaserEl = null;
    teaserTyped = false;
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

  function cartEvent(name, info) {
    post("/api/shopify-chat/events", {
      events: [{ name: name, pageType: context.pageType || null, productId: info.id || null }],
    }, state.session).catch(function () {});
  }

  /** The pop-up with the cart's words, when the merchant turned it on (ux.cartNudge). */
  function armCartNudge(widget) {
    if (!(widget && widget.ux && widget.ux.cartNudge && widget.ux.cartNudge.enabled)) return;
    watchCartAdds(function (info) {
      if (state.open) return;
      if (cartSaid(function (k) { return sStore(k, null); }, sSet, info.id)) return;
      drawTeaser(cartLine(WORDS[langOf(widget)], info), {
        onDismiss: null,
        onTap: function () { cartEvent("cart_nudge_tapped", info); },
      });
      cartEvent("cart_nudge_shown", info);
    });
  }

  function armTeaser(widget) {
    var cfg = widget && widget.ux && widget.ux.proactive;
    if (!cfg || !cfg.enabled) return;

    pSet("visits", Number(pStore("visits", 0)) + 1);
    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var delay = (mobile ? cfg.mobileDelaySeconds : cfg.delaySeconds) * 1000;

    if (cfg.trigger === "scroll_depth") {
      var onScroll = function () {
        var h = document.documentElement;
        var pct = ((h.scrollTop || document.body.scrollTop) / ((h.scrollHeight || 1) - h.clientHeight)) * 100;
        if (pct >= cfg.scrollPercent) {
          window.removeEventListener("scroll", onScroll);
          showTeaser(cfg);
        }
      };
      window.addEventListener("scroll", onScroll, { passive: true });
      return;
    }
    if (cfg.trigger === "exit_intent") {
      if (mobile) return; // there is no pointer to leave the viewport
      var onLeave = function (e) {
        if (e.clientY <= 0) { document.removeEventListener("mouseout", onLeave); showTeaser(cfg); }
      };
      document.addEventListener("mouseout", onLeave);
      return;
    }
    if (cfg.trigger === "custom_event") {
      window.addEventListener(cfg.customEvent, function () { showTeaser(cfg); }, { once: true });
      return;
    }
    if (cfg.trigger === "product_page" && state.context.pageType !== "product") return;
    if (cfg.trigger === "cart_page" && state.context.pageType !== "cart") return;

    if (cfg.trigger === "page_views") {
      // Depth of visit, not time on one page. A shopper who has looked at
      // several pages is browsing; one who just landed is not.
      if (Number(pStore("visits", 0)) < cfg.minPageViews) return;
    }

    if (cfg.trigger === "repeat_product_views") {
      // The signal is comparison shopping: the same product returned to,
      // or several products looked at in one session.
      if (state.context.pageType !== "product" || !state.context.productHandle) return;
      var seen = [];
      try { seen = JSON.parse(pStore("seenProducts", "[]")) || []; } catch (e) { seen = []; }
      var handle = String(state.context.productHandle);
      var repeat = seen.indexOf(handle) !== -1;
      if (!repeat) seen.push(handle);
      // Bounded: this lives in storage on a shopper's device.
      if (seen.length > 20) seen = seen.slice(-20);
      pSet("seenProducts", JSON.stringify(seen));
      if (!repeat && seen.length < cfg.minPageViews) return;
    }

    if (cfg.trigger === "inactivity") {
      // Fires only after the shopper has gone QUIET for the delay, and
      // the clock restarts every time they do something. Someone reading
      // a page is not stuck; someone who has stopped moving might be.
      var idle = null;
      var restart = function () {
        if (idle) clearTimeout(idle);
        idle = setTimeout(function () { stopWatching(); showTeaser(cfg); }, delay);
      };
      var events = ["pointermove", "pointerdown", "keydown", "scroll", "touchstart"];
      var stopWatching = function () {
        if (idle) clearTimeout(idle);
        for (var i = 0; i < events.length; i++) window.removeEventListener(events[i], restart);
      };
      for (var k = 0; k < events.length; k++) window.addEventListener(events[k], restart, { passive: true });
      restart();
      teaserTimer = null;
      return;
    }

    // time_on_page and the page-type triggers: wait, then offer.
    teaserTimer = setTimeout(function () { showTeaser(cfg); }, delay);
  }

  // ── Sound ────────────────────────────────────────────────────
  //
  // Synthesised, not downloaded. Two short tones from an oscillator cost
  // nothing to ship, cannot fail to load, need no CSP allowance and
  // involve no third-party host - and a notification chime is a beep, so
  // there is nothing a sample file would buy us.
  //
  // Browsers refuse audio until a real gesture, so the context is created
  // lazily on the first one and every call before that is dropped rather
  // than logging an error on the merchant's storefront.
  var audioCtx = null;
  var userInteracted = false;

  function markInteracted() {
    if (userInteracted) return;
    userInteracted = true;
    // Resume a context that was created suspended (Safari, Chrome).
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume().catch(function () {});
  }
  ["pointerdown", "keydown", "touchstart"].forEach(function (evt) {
    window.addEventListener(evt, markInteracted, { once: true, passive: true, capture: true });
  });

  var TONES = {
    subtle: { outgoing: [520, 0.06], incoming_ai: [660, 0.09], incoming_human: [740, 0.09], proactive: [600, 0.10], handoff: [820, 0.10], error: [300, 0.12] },
    classic: { outgoing: [660, 0.07], incoming_ai: [880, 0.11], incoming_human: [990, 0.11], proactive: [780, 0.12], handoff: [1040, 0.12], error: [260, 0.14] },
  };

  function visitorMuted() {
    try { return window.localStorage.getItem("gotcha_sfy_muted") === "1"; } catch (e) { return false; }
  }
  state.visitorMuted = visitorMuted;
  state.setVisitorMuted = function (muted) {
    try { window.localStorage.setItem("gotcha_sfy_muted", muted ? "1" : "0"); } catch (e) {}
  };

  /**
   * Play one short tone for an event, if every rule says yes.
   *
   * Mirrors shouldPlaySound() in @chatcenter/shared, which is the source
   * of truth for the server and the settings preview. The widget ships
   * without a bundler so it cannot import it; the rules are duplicated
   * deliberately and tested on both sides.
   */
  state.playSound = function (event, opts) {
    opts = opts || {};
    var cfg = state.widget && state.widget.ux && state.widget.ux.sounds;
    if (!cfg || !cfg.enabled) return false;
    if (visitorMuted()) return false;
    if (!userInteracted) return false;
    if (opts.fromHistory) return false;
    if (event === "outgoing" && opts.sendFailed) return false;

    var per = {
      outgoing: cfg.outgoing, incoming_ai: cfg.incomingAi, incoming_human: cfg.incomingHuman,
      proactive: cfg.proactive, handoff: cfg.handoff, error: cfg.error,
    };
    if (!per[event]) return false;

    var incoming = event === "incoming_ai" || event === "incoming_human" || event === "handoff";
    if (incoming && !state.open && !cfg.playWhenClosed) return false;
    if (!document.hidden && !cfg.playWhenTabActive) return false;

    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(function () {});
      var pack = TONES[cfg.pack] || TONES.subtle;
      var spec = pack[event] || pack.incoming_ai;
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = spec[0];
      // Never looped, always short, and eased out so it does not click.
      var vol = Math.max(0, Math.min(1, (cfg.volume || 0) / 100)) * 0.25;
      gain.gain.setValueAtTime(0, audioCtx.currentTime);
      gain.gain.linearRampToValueAtTime(vol, audioCtx.currentTime + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + spec[1]);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + spec[1] + 0.02);
      return true;
    } catch (e) {
      return false;
    }
  };

  function escapeAttr(v) {
    return String(v).replace(/"/g, "&quot;").replace(/</g, "&lt;");
  }

  state.setUnread = function (n) {
    state.unread = n;
    paintBadge();
    launcher.setAttribute(
      "aria-label",
      n > 0 ? n + " new message" + (n === 1 ? "" : "s") + " from the store" : "Open chat",
    );
  };

  // ── Lazy app load ───────────────────────────────────────────────

  var appPromise = null;
  function loadApp() {
    if (appPromise) return appPromise;
    appPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      // Our files are UTF-8; a page still in windows-1255 would read them as that without this.
      s.charset = "utf-8";
      s.src = ASSETS + "/widget/" + CHAT_BUNDLE;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = function () {
        if (window.__gotchaShopifyChatApp) resolve(window.__gotchaShopifyChatApp);
        else reject(new Error("app_missing"));
      };
      s.onerror = function () {
        reject(new Error("app_failed"));
      };
      document.head.appendChild(s);
    });
    return appPromise;
  }

  var app = null;
  function openChat() {
    launcher.setAttribute("aria-expanded", "true");
    launcher.setAttribute("data-busy", "1");
    loadApp()
      .then(function (factory) {
        if (!app) app = factory(state);
        state.open = true;
        app.open();
      })
      .catch(function () {
        // A failed app load must not leave a dead button. Surface it
        // where the shopper is looking rather than only in the console.
        launcher.setAttribute("aria-expanded", "false");
        launcher.title = "Chat is unavailable right now. Please try again.";
      })
      .then(function () {
        launcher.removeAttribute("data-busy");
      });
  }

  state.onClosed = function () {
    state.open = false;
    visitorClosed = true;
    hideTeaser();
    if (teaserTimer) { clearTimeout(teaserTimer); teaserTimer = null; }
    launcher.setAttribute("aria-expanded", "false");
    launcher.style.display = "";
    paintFace();
    try {
      launcher.focus();
    } catch (e) {}
  };
  state.onOpened = function () {
    // On phones the panel is full height; leaving a floating button on
    // top of it steals a tap target and covers content. A merchant can
    // opt out if their layout wants the button to stay.
    var L = state.widget && state.widget.ux && state.widget.ux.launcher;
    var hide = L ? L.hideOnMobileWhenOpen : true;
    if (hide && window.matchMedia("(max-width: 560px)").matches) launcher.style.display = "none";
    // Open, the bubble minimises the chat (design 7's chevron).
    state.open = true;
    paintFace();
  };
  // "New conversation" (Backend 2c32a9a1): forget the conversation here;
  // the panel's next /conversation goes with {fresh: true}, and the old one
  // stays open in the inbox.
  state.resetConversation = function () {
    store.del("conversation");
  };
  // Docked (design 7): the panel is the chat's place; the bubble and the
  // pop-up step aside until it is undocked.
  state.onDock = function (docked) {
    if (docked) hideTeaser();
    launcher.style.display = docked ? "none" : "";
  };

  launcher.addEventListener("click", function () {
    if (state.open) {
      if (app && typeof app.close === "function") app.close();
      return;
    }
    // Opening the chat answers the teaser's question; leaving it up
    // would talk over the panel the shopper just asked for.
    hideTeaser();
    if (teaserTimer) { clearTimeout(teaserTimer); teaserTimer = null; }
    openChat();
  });

  // ── Go ──────────────────────────────────────────────────────────

  /**
   * Ask Shopify who is chatting, through the App Proxy.
   *
   * This goes to the MERCHANT's own origin, not ours - same-origin, no
   * CORS, no cookies of ours involved. Shopify then calls us with a
   * signature only it can produce, which is the whole reason the answer
   * can be believed. Liquid's `customer.id` reaches us through this same
   * browser and so proves nothing.
   *
   * Everything about this is best-effort. A merchant who has not set up
   * the proxy, an older theme, a network blip: all resolve to "we do not
   * know who this is", and the widget carries on anonymously. Identity is
   * a bonus, never a prerequisite for chatting.
   */
  function fetchIdentity() {
    if (!window.fetch) return Promise.resolve(null);
    return new Promise(function (resolve) {
      // Never let this hold up the widget. A proxy that hangs must cost
      // the shopper nothing.
      var settled = false;
      var done = function (v) { if (!settled) { settled = true; resolve(v); } };
      setTimeout(function () { done(null); }, 2500);

      window
        .fetch(PROXY_PATH + "/identity", {
          method: "GET",
          credentials: "same-origin",
          headers: { accept: "application/json" },
        })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (body) {
          var data = body && body.data;
          done(data && data.identified && data.identityToken ? data.identityToken : null);
        })
        .catch(function () { done(null); });
    });
  }

  function start() {
    var existingToken = store.get("session");
    fetchIdentity().then(function (identityToken) {
    post("/api/shopify-chat/bootstrap", {
      shopDomain: cfg.shopDomain || undefined,
      publicKey: cfg.channelKey || undefined,
      context: context,
      themeId: context.themeId ? String(context.themeId) : null,
      sessionToken: existingToken || undefined,
      identityToken: identityToken || undefined,
    })
      .then(function (res) {
        var data = res.data || {};
        state.session = data.session && data.session.token;
        state.widget = data.widget;
        state.availability = data.availability || "online";
        if (!state.session || !state.widget) return;
        // One site chat (2026-12-16): the first GOTCHA chat to mount on a page owns it. A theme that still
        // carries the web chat snippet too gets one chat, not two. Claimed only once this chat's server said yes,
        // so a switched-off loader never keeps the other one out.
        if (window.__gotchaSiteChat && window.__gotchaSiteChat !== "shopify") return;
        window.__gotchaSiteChat = "shopify";
        store.set("session", state.session);

        // The WhatsApp kind: WhatsApp's panel, shared with the code snippet
        // (gotcha-site.js) - no chat on the storefront.
        if (state.widget.ux && state.widget.ux.kind === "whatsapp") {
          mountWhatsapp(state.widget);
          return;
        }

        paintLauncher(state.widget);
        shadow.appendChild(launcherStyle);
        shadow.appendChild(launcher);
        document.body.appendChild(host);
        armTeaser(state.widget);
        armCartNudge(state.widget);

        // Open-on-load is a merchant preference, not an override of a
        // shopper's decision: if they already closed it on this page
        // view, it stays closed.
        var behavior = state.widget.ux && state.widget.ux.behavior;
        if (behavior && behavior.openOnLoad && !closedByVisitor()) openChat();

        // A returning shopper with an open conversation gets the app
        // warmed in idle time so an agent's reply can raise the unread
        // badge without a poll loop. Everyone else pays nothing.
        if (store.get("conversation")) {
          idle(function () {
            loadApp()
              .then(function (factory) {
                if (!app) app = factory(state);
                app.watchInBackground();
              })
              .catch(function () {});
          });
        }

        if (cfg.openOnLoad) openChat();
      })
      .catch(function (err) {
        // Every refusal - disabled channel, wrong origin, plan without
        // the feature - looks identical here on purpose. The storefront
        // simply renders no widget.
        if (err && err.status !== 403) {
          console.warn("[gotcha-chat] bootstrap failed:", err.message);
        }
      });
    });
  }

  function mountWhatsapp(widget) {
    document.body.appendChild(host);
    var s = document.createElement("script");
    // Our files are UTF-8; a page still in windows-1255 would read them as that without this.
    s.charset = "utf-8";
    s.src = ASSETS + "/widget/" + SITE_BUNDLE;
    s.async = true;
    s.crossOrigin = "anonymous";
    s.onload = function () {
      if (typeof window.__gotchaWhatsappWidget !== "function") return;
      window.__gotchaWhatsappWidget({
        host: host,
        shadow: shadow,
        widget: widget,
        lang: langOf(widget),
        initial: brandInitial(widget),
        assets: ASSETS,
        session: function (k, v) {
          if (v === undefined) return sStore(k, null);
          sSet(k, v);
          return null;
        },
        start: function (text, lang) {
          return post("/api/shopify-chat/whatsapp-start", {
            text: text || undefined,
            locale: lang,
            context: {
              pageType: context.pageType || "other",
              productHandle: context.productHandle || null,
              path: window.location.pathname,
            },
          }, state.session).then(function (res) { return res && res.data && res.data.url; });
        },
      });
    };
    document.head.appendChild(s);
  }

  function idle(fn) {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(fn, { timeout: 4000 });
    } else {
      setTimeout(fn, 1500);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
