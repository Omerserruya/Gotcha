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
