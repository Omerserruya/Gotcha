/**
 * GOTCHA Shopify Live Chat - chat application.
 *
 * Loaded lazily by the bootstrap, so nothing in this file is on the
 * critical path of a storefront page.
 *
 * Two rules run through the whole file:
 *
 *   1. Nothing dynamic is ever written as HTML. Every value that came
 *      from a server, a merchant or a shopper goes in via `textContent`.
 *      Markup is built from element factories. There is no innerHTML
 *      interpolation anywhere below, which is what makes "message HTML is
 *      sanitized" true by construction rather than by a filter someone
 *      has to remember to call.
 *   2. Nothing about money or stock is believed from local state. Prices
 *      shown come from the server's snapshot; Add to Cart re-validates
 *      server-side and only then touches the theme's own cart.
 *   3. Direction is a property of a MESSAGE, not of the widget. See the
 *      bidi module immediately below.
 */

/**
 * Bidi: per-message direction, in ES5, on a storefront page.
 *
 * This is a deliberate restatement of
 * `packages/shared/src/lib/text-direction.ts`. The widget ships without a
 * bundler and cannot import the workspace package, so the rules live
 * twice - and `frontend/src/components/shopify/__tests__/widget-rtl-parity.test.ts`
 * runs both implementations over the same table and fails on the first
 * disagreement. Change one, change the other.
 *
 * Kept as its own module rather than folded into the app factory so the
 * parity test can reach it without booting a widget.
 */
window.__gotchaBidi = (function () {
  "use strict";

  var RTL_LANGUAGES = [
    "he", "iw", "ar", "fa", "prs", "ur", "ps", "sd", "ug", "ckb", "ku",
    "yi", "ji", "dv", "arc", "syr",
    "he-il", "ar-sa", "ar-ae", "ar-eg", "fa-ir", "ur-pk",
  ];

  var STRONG_RTL = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u07C0-\u07FF\u0800-\u083F\u0840-\u085F\u0860-\u086F\u08A0-\u08FF\uFB1D-\uFB4F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
  var STRONG_LTR = /[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u1E00-\u1EFF\u2C60-\u2C7F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/g;

  var RTL_SHARE_THRESHOLD = 0.3;

  // Runs with no direction of their own. A Hebrew sentence does not
  // become English by quoting a product URL.
  var ATOMS = [
    /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi,
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    /\+\d[\d\s\-().]{6,}\d/g,
    /*
     * ★ A NUMBER WITH ITS OWN PUNCTUATION (Omer, demo2 15.12): "09:30-22:00"
     *   inside Hebrew drew as "00:22-30:09". Times, ranges of them, dates
     *   ("16.12-20.12"), prices with their sign and their ranges
     *   ("₪199-₪299", "199₪"), phone and order numbers ("050-1234567",
     *   "#10482"). It starts and ends on a digit or a currency sign, so the
     *   sentence keeps its own comma and full stop; a bare "17" is left as
     *   text (segmentBidiText).
     */
    /#?[$₪€£¥₹]?\d(?:[\d.,:\/]*\d)?(?:\s?[-\u2013\u2014]\s?[$₪€£¥₹]?\d(?:[\d.,:\/]*\d)?)*(?:\s?[$₪€£¥₹]|\s?(?:USD|ILS|EUR|GBP|JPY|AED|SAR|INR|NIS)\b)?/g,
    /(?:[$₪€£¥₹]\s?\d[\d.,]*|\b\d[\d.,]*\s?(?:USD|ILS|EUR|GBP|JPY|AED|SAR|INR|NIS)\b|\b(?:USD|ILS|EUR|GBP|JPY|AED|SAR|INR|NIS)\s?\d[\d.,]*)/gi,
    /\b[A-Z0-9]{2,}(?:[-_/][A-Z0-9]+)+\b/g,
  ];

  function stripNeutralAtoms(text) {
    var out = String(text == null ? "" : text);
    for (var i = 0; i < ATOMS.length; i++) {
      out = out.replace(new RegExp(ATOMS[i].source, ATOMS[i].flags), " ");
    }
    return out;
  }

  function countStrong(text) {
    var clean = stripNeutralAtoms(text);
    var rtl = (clean.match(STRONG_RTL) || []).length;
    var ltr = (clean.match(STRONG_LTR) || []).length;
    var total = rtl + ltr;
    return { rtl: rtl, ltr: ltr, rtlShare: total === 0 ? 0 : rtl / total };
  }

  /** "rtl" | "ltr" | null. Null means "this text has no opinion". */
  function detectScriptDirection(text) {
    var c = countStrong(text);
    if (c.rtl === 0 && c.ltr === 0) return null;
    if (c.rtl === 0) return "ltr";
    if (c.ltr === 0) return "rtl";
    return c.rtlShare >= RTL_SHARE_THRESHOLD ? "rtl" : "ltr";
  }

  function isRtlLocale(locale) {
    if (typeof locale !== "string") return false;
    var tag = locale.trim().toLowerCase().replace(/_/g, "-");
    if (!tag) return false;
    if (RTL_LANGUAGES.indexOf(tag) !== -1) return true;
    return RTL_LANGUAGES.indexOf(tag.split("-")[0]) !== -1;
  }

  function directionForLocale(locale) {
    if (typeof locale !== "string" || !locale.trim()) return null;
    return isRtlLocale(locale) ? "rtl" : "ltr";
  }

  /**
   * The priority chain: explicit metadata, then this message's own
   * script, then the conversation, then the store, then LTR.
   */
  function resolveMessageDirection(input) {
    var i = input || {};
    if (i.override === "rtl" || i.override === "ltr") {
      return { direction: i.override, source: "override" };
    }
    var fromContent = directionForLocale(i.contentLocale);
    if (fromContent) return { direction: fromContent, source: "content_locale" };

    var fromScript = detectScriptDirection(i.text);
    if (fromScript) return { direction: fromScript, source: "script" };

    var fromConversation = directionForLocale(i.conversationLocale);
    if (fromConversation) return { direction: fromConversation, source: "conversation_locale" };

    var fromWidget = directionForLocale(i.widgetLocale);
    if (fromWidget) return { direction: fromWidget, source: "widget_locale" };

    return { direction: "ltr", source: "default" };
  }

  /**
   * Split prose from the atoms that must sit inside a <bdi>. Without this
   * a URL's trailing full stop migrates to the wrong end of the link and
   * "$120.00" shows its dollar sign on the right.
   */
  function segmentBidiText(text) {
    var src = String(text == null ? "" : text);
    if (!src) return [];
    var sources = [];
    for (var i = 0; i < ATOMS.length; i++) sources.push("(?:" + ATOMS[i].source + ")");
    var combined = new RegExp(sources.join("|"), "gi");

    var out = [];
    var cursor = 0;
    var m;
    while ((m = combined.exec(src)) !== null) {
      // A bare number has nothing to reorder: it stays in the words around it.
      if (/^\d+$/.test(m[0])) { if (m[0].length === 0) combined.lastIndex++; continue; }
      if (m.index > cursor) out.push({ text: src.slice(cursor, m.index), kind: "text" });
      out.push({ text: m[0], kind: "isolate" });
      cursor = m.index + m[0].length;
      if (m[0].length === 0) combined.lastIndex++;
    }
    if (cursor < src.length) out.push({ text: src.slice(cursor), kind: "text" });
    return out;
  }

  function needsBidiIsolation(text) {
    var segs = segmentBidiText(text);
    for (var i = 0; i < segs.length; i++) if (segs[i].kind === "isolate") return true;
    return false;
  }

  return {
    RTL_SHARE_THRESHOLD: RTL_SHARE_THRESHOLD,
    stripNeutralAtoms: stripNeutralAtoms,
    countStrongCharacters: countStrong,
    detectScriptDirection: detectScriptDirection,
    isRtlLocale: isRtlLocale,
    directionForLocale: directionForLocale,
    resolveMessageDirection: resolveMessageDirection,
    segmentBidiText: segmentBidiText,
    needsBidiIsolation: needsBidiIsolation,
  };
})();

/**
 * Links in a reply, said in a few words (Omer, 2026-11-24).
 *
 * A product URL with a Hebrew slug, percent-encoded, plus the commerce tags
 * (utm_*, gc) runs to about 200 characters of noise. In the text a visitor
 * reads it as a short label instead: a page of this store's products by
 * the product's own name, from its slug ("ביצים אורגניות 12 יחידות"), or
 * "View product" when the slug is no name; any other link as its host and
 * path, decoded and cut short ("smoovee-ltd.com/mattress/king", Omer
 * 29.11: readable, never a raw URL run). The href is
 * the URL exactly as the reply sent it, so the tags still arrive. The query
 * string is never drawn. A model's markdown [label](url) reads as its label.
 *
 * Its own module, like the bidi one, so tests reach it without a widget,
 * and so the code snippet's pop-up (gotcha-site.js) says a link the same way.
 * Nothing here writes HTML: it returns parts, the caller builds elements.
 */
window.__gotchaLinks = (function () {
  "use strict";

  var WORDS = { en: "View product", he: "לצפייה במוצר" };

  // A markdown link (a label, then a target that may hold bracket pairs;
  // one that is not http(s) reads as its label alone), or a bare URL.
  var LINK = /\[([^\[\]\n]{1,2000})\]\(\s*([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)\s*\)|(?:https?:\/\/|www\.)[^\s<>"'\[\]]+/gi;
  // Punctuation that ends the sentence, not the URL.
  var TRAIL = /[.,;:!?…"'»׳״\]}>]/;
  var PRODUCT_PATH = /(?:^|\/)(?:products?|product-page)\/[^\/]/i;
  // A label longer than this is cut, with an ellipsis (the bubble also clips).
  var MAX_LABEL = 40;
  // A letter in the scripts our stores write in: a slug that has none is an id.
  var LETTER = /[A-Za-z\u00C0-\u024F\u0590-\u05FF\u0600-\u06FF]/;

  function trimUrl(raw) {
    var url = raw;
    var tail = "";
    for (;;) {
      var c = url.charAt(url.length - 1);
      var unbalanced = c === ")" && url.split("(").length < url.split(")").length;
      if (!c || !(TRAIL.test(c) || unbalanced)) break;
      tail = c + tail;
      url = url.slice(0, -1);
    }
    return { url: url, tail: tail };
  }

  /** The URL a click opens, as sent (a bare www. gets https); null when not http(s). */
  function hrefOf(raw) {
    var full = /^www\./i.test(raw) ? "https://" + raw : raw;
    try {
      var u = new URL(full);
      return u.protocol === "https:" || u.protocol === "http:" ? full : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Which store a URL names: the host lowercased, one leading www. off (kept
   * when what is left has no dot), the scheme's default port dropped by URL.
   * The rule frontend-v2's Woo connect page and the server compare with.
   */
  function storeHostKey(raw) {
    var s = String(raw == null ? "" : raw).trim();
    var full = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "https://" + s;
    try {
      var u = new URL(full);
      if (u.protocol !== "https:" && u.protocol !== "http:") return "";
      var h = u.host.toLowerCase();
      var rest = h.slice(4);
      return h.indexOf("www.") === 0 && rest.indexOf(".") !== -1 ? rest : h;
    } catch (e) {
      return "";
    }
  }

  /** A page of products on the store the visitor is on. */
  function isProductPage(href, pageUrl) {
    var key = storeHostKey(href);
    if (!key || key !== storeHostKey(pageUrl)) return false;
    try {
      return PRODUCT_PATH.test(new URL(href).pathname);
    } catch (e) {
      return false;
    }
  }

  /** The site's host, as people write it: no www., no port, no path. */
  function hostLabel(href) {
    try {
      var h = new URL(href).hostname.toLowerCase();
      var rest = h.slice(4);
      return h.indexOf("www.") === 0 && rest.indexOf(".") !== -1 ? rest : h;
    } catch (e) {
      return "";
    }
  }

  function decoded(s) {
    try {
      return decodeURIComponent(s);
    } catch (e) {
      return s;
    }
  }

  function shorten(s) {
    return s.length > MAX_LABEL ? s.slice(0, MAX_LABEL - 1).replace(/\s+$/, "") + "\u2026" : s;
  }

  /** A product page's own name, from the last part of its path; null when that is no name. */
  function productName(href) {
    try {
      var parts = new URL(href).pathname.split("/").filter(Boolean);
      var name = decoded(parts[parts.length - 1] || "")
        .replace(/[-_+]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return LETTER.test(name) ? shorten(name) : null;
    } catch (e) {
      return null;
    }
  }

  /** Any other link: its host and path, decoded, no query, cut short. */
  function readableUrl(href) {
    var host = hostLabel(href);
    try {
      var path = decoded(new URL(href).pathname).replace(/\/+$/, "");
      return shorten(host + path);
    } catch (e) {
      return host;
    }
  }

  /**
   * Text and links, in order. A link part: { kind: "link", href, label,
   * product, given }. `label` is null for a product page (the caller says it
   * in its language); `given` when the label is the model's own words.
   * A markdown link whose URL cannot be opened stays as its label alone.
   */
  function split(text, pageUrl) {
    var src = String(text == null ? "" : text);
    var out = [];
    var cursor = 0;
    var re = new RegExp(LINK.source, LINK.flags);
    var m;
    function pushText(t) {
      if (!t) return;
      var last = out[out.length - 1];
      if (last && last.kind === "text") last.text += t;
      else out.push({ kind: "text", text: t });
    }
    while ((m = re.exec(src)) !== null) {
      pushText(src.slice(cursor, m.index));
      var given = m[1] != null ? m[1].trim() : "";
      var raw = m[1] != null ? m[2] : m[0];
      var tail = "";
      if (m[1] == null) {
        var t = trimUrl(raw);
        raw = t.url;
        tail = t.tail;
      }
      var href = raw ? hrefOf(raw) : null;
      if (!href) {
        pushText(given || m[0]);
      } else {
        if (/^(?:https?:\/\/|www\.)/i.test(given)) given = "";
        var product = !given && isProductPage(href, pageUrl);
        out.push({
          kind: "link",
          href: href,
          label: given || (product ? productName(href) : readableUrl(href)),
          product: product,
          given: !!given,
        });
      }
      pushText(tail);
      cursor = m.index + m[0].length;
    }
    pushText(src.slice(cursor));
    return out;
  }

  function productLabel(lang) {
    return WORDS[lang === "he" ? "he" : "en"];
  }

  /** The text as a visitor reads it, links said by their labels (the pop-up's one line). */
  function plain(text, pageUrl, lang) {
    return split(text, pageUrl)
      .map(function (p) {
        return p.kind === "text" ? p.text : p.label || productLabel(lang);
      })
      .join("");
  }

  return {
    split: split,
    plain: plain,
    productLabel: productLabel,
    storeHostKey: storeHostKey,
  };
})();

window.__gotchaShopifyChatApp = function (boot) {
  "use strict";

  var API = boot.api;
  var ASSETS = boot.assets;
  var shadow = boot.shadow;
  var store = boot.store;
  var widget = boot.widget;
  var appearance = widget.appearance;
  var welcome = widget.welcome;
  var features = widget.features;

  var STRINGS = {
    en: {
      online: "Online",
      offline: "Away",
      close: "Close chat",
      replies: "Replies right away",
      minimise: "Minimise",
      newChat: "New conversation",
      dock: "Dock to the side of the screen",
      undock: "Undock",
      continueWa: "Continue on WhatsApp",
      waTitle: "Chat with us",
      waSub: "Write here and we'll continue on WhatsApp.",
      waPlaceholder: "Type a message",
      waOpening: "Continuing on WhatsApp",
      waOpenLink: "Open WhatsApp",
      waPhoneAsk: "Leave your number and we'll get back to you on WhatsApp",
      waPhoneLabel: "WhatsApp number",
      waPhoneConsent: "By sending, you agree to receive a WhatsApp message from {business} about this conversation.",
      waPhoneSend: "Send",
      waPhoneSending: "Sending…",
      waPhoneCancel: "Cancel",
      waPhoneSent: "We've sent you a WhatsApp message. You can continue there.",
      waPhoneInvalid: "That number doesn't look right. Check it and try again.",
      waPhoneRateLimited: "Several requests were sent in a row. Try again in a few minutes.",
      waPhoneFailed: "We couldn't send the message. Try again in a moment.",
      waHandoverLine: "You can continue this conversation with a human agent on WhatsApp.",
      waHandoverBtn: "Continue with an agent on WhatsApp",
      waNudgeLine: "Prefer WhatsApp? You can continue the conversation there.",
      waNudgeGo: "Continue on WhatsApp",
      waNudgeNo: "No thanks",
      imgAttach: "Attach an image",
      imgCaption: "Add a caption (optional)",
      imgRemove: "Remove the image",
      imgAlt: "Image",
      vidAlt: "Video",
      imgSending: "Sending the image…",
      imgTooBig: "The image is too large. You can send up to {max} MB.",
      imgType: "Hmm… we only take images here (JPG, PNG, WEBP or GIF)",
      imgRetry: "Send again",
      mute: "Mute chat sounds",
      unmute: "Unmute chat sounds",
      placeholder: "Write a message…",
      send: "Send",
      startConversation: "Start the conversation",
      showMore: "Show {n} more",
      connecting: "Connecting…",
      reconnecting: "Reconnecting…",
      waitingAi: "Typing…",
      // What the bot is doing right now (visitor:phase; Omer, 15.12). "working": a phase this widget does not know, or none.
      phase: {
        thinking: "Thinking it over…", searching_products: "Looking for products…", checking_order: "Checking your order…",
        looking_at_picture: "Looking at your picture…", watching_video: "Watching your video…", reading_knowledge: "Checking the store's info…",
        writing: "Writing a reply…", handing_over: "Passing you to the team…", working: "On it…",
      },
      waitingAgent: "Connecting you with someone from the team…",
      agentJoined: "A team member has joined.",
      talkToHuman: "Talk to a person",
      failed: "Something went wrong. Try again.",
      retry: "Try again",
      rateLimited: "You are sending messages very quickly. Please wait a moment.",
      ended: "This conversation has ended.",
      addToCart: "Add to cart",
      adding: "Adding…",
      added: "Added to cart",
      // Reasons an Add to Cart can fail that the SERVER names by code
      // rather than by sentence. Everything the server does send a
      // sentence for (out of stock, option gone, subscription-only) is
      // shown in the shopper's language as the server wrote it.
      cartDisabled: "Add to cart is switched off for this store right now.",
      cartSessionExpired: "This chat session has expired. Refresh the page and try again.",
      cartStoreBusy: "The store did not answer. Please try again in a moment.",
      notForSale: "This product isn't for sale right now.",
      outOfStock: "This one is sold out.",
      chooseVariantFirst: "Choose an option first.",
      variantGone: "That option isn't available anymore.",
      // Before a price that is the lowest of several (priceFrom); wording approved by Omer 12-09.
      priceFrom: "From",
      chooseOnPage: "Opening the product page to choose the options.",
      viewProduct: "View product",
      viewCart: "View cart",
      keepShopping: "Keep shopping",
      soldOut: "Sold out",
      priceOnSite: "Current price on the site",
      discount: "{n}% off",
      similarItems: "Similar items",
      similarFailed: "Couldn’t load similar items. Try again.",
      unavailable: "Unavailable",
      notPublished: "Not published",
      chooseOption: "Choose an option",
      // A carousel card's way into the options; the line under a single card's chips.
      openSize: "Choose a size", openColour: "Choose a colour", openOption: "Choose an option",
      pickSizeColour: "Pick a size and colour", pickSize: "Pick a size", pickColour: "Pick a colour", pickOption: "Pick an option",
      quantity: "Quantity",
      poweredBy: "Powered by GOTCHA",
      poweredByLead: "Powered by",
      name: "Name",
      email: "Email",
      message: "Message",
      submit: "Send message",
      submitted: "Thanks. We will get back to you.",
      consent: "I agree to be contacted about this enquiry.",
      previous: "Previous products",
      next: "More products",
      you: "You",
    },
    he: {
      online: "זמינים",
      offline: "לא זמינים",
      close: "סגירת הצ׳אט",
      replies: "עונה מיד",
      minimise: "מזעור",
      newChat: "שיחה חדשה",
      dock: "הצמדה לצד המסך",
      undock: "ביטול ההצמדה",
      continueWa: "המשך בוואטסאפ",
      waTitle: "דברו איתנו",
      waSub: "כתבו כאן ונמשיך בוואטסאפ.",
      waPlaceholder: "הקלידו הודעה",
      waOpening: "ממשיכים בוואטסאפ",
      waOpenLink: "פתיחת וואטסאפ",
      waPhoneAsk: "השאירו מספר ונחזור אליכם בוואטסאפ",
      waPhoneLabel: "מספר וואטסאפ",
      waPhoneConsent: "בשליחה אתם מסכימים לקבל מ‑{business} הודעה בוואטסאפ על השיחה הזו.",
      waPhoneSend: "שליחה",
      waPhoneSending: "שולחים…",
      waPhoneCancel: "ביטול",
      waPhoneSent: "שלחנו לכם הודעה בוואטסאפ. אפשר להמשיך משם.",
      waPhoneInvalid: "המספר לא נראה תקין. בדקו ונסו שוב.",
      waPhoneRateLimited: "נשלחו כמה בקשות ברצף. נסו שוב בעוד כמה דקות.",
      waPhoneFailed: "לא הצלחנו לשלוח את ההודעה. נסו שוב בעוד רגע.",
      waHandoverLine: "אפשר להמשיך את השיחה עם נציג אנושי בוואטסאפ.",
      waHandoverBtn: "להמשך עם נציג בוואטסאפ",
      waNudgeLine: "נוח לכם יותר בוואטסאפ? אפשר להמשיך שם את השיחה.",
      waNudgeGo: "המשך בוואטסאפ",
      waNudgeNo: "לא תודה",
      imgAttach: "צירוף תמונה",
      imgCaption: "הוסיפו כיתוב (לא חובה)",
      imgRemove: "הסרת התמונה",
      imgAlt: "תמונה",
      vidAlt: "וידאו",
      imgSending: "שולחים את התמונה…",
      imgTooBig: "התמונה גדולה מדי. אפשר לשלוח עד {max} MB.",
      imgType: "אממ… אנחנו מקבלים כאן רק תמונות (JPG, PNG, WEBP או GIF)",
      imgRetry: "שליחה מחדש",
      mute: "השתקת צלילי הצ׳אט",
      unmute: "ביטול השתקה",
      placeholder: "כתבו הודעה…",
      send: "שליחה",
      startConversation: "אפשר להתחיל",
      showMore: "עוד {n}",
      connecting: "מתחברים…",
      reconnecting: "מתחברים מחדש…",
      waitingAi: "מקליד/ה…",
      phase: {
        thinking: "חושבים על זה…", searching_products: "מחפשים מוצרים…", checking_order: "בודקים את ההזמנה…",
        looking_at_picture: "מסתכלים על התמונה…", watching_video: "צופים בסרטון…", reading_knowledge: "בודקים במידע של החנות…",
        writing: "כותבים תשובה…", handing_over: "מעבירים לצוות…", working: "עובדים על זה…",
      },
      waitingAgent: "מחברים אתכם לנציג…",
      agentJoined: "נציג הצטרף לשיחה.",
      talkToHuman: "לדבר עם נציג",
      failed: "משהו השתבש. אפשר לנסות שוב.",
      retry: "לנסות שוב",
      rateLimited: "ההודעות נשלחות מהר מדי. רגע אחד.",
      ended: "השיחה הסתיימה.",
      addToCart: "הוספה לסל",
      adding: "מוסיפים…",
      added: "נוסף לסל",
      cartDisabled: "ההוספה לסל כבויה בחנות הזו כרגע.",
      cartSessionExpired: "החיבור לצ׳אט פג. רעננו את הדף ונסו שוב.",
      cartStoreBusy: "החנות לא הגיבה. אפשר לנסות שוב עוד רגע.",
      notForSale: "המוצר הזה לא למכירה כרגע.",
      outOfStock: "המוצר הזה אזל מהמלאי.",
      chooseVariantFirst: "צריך לבחור אפשרות קודם.",
      variantGone: "האפשרות הזו כבר לא זמינה.",
      // Before a price that is the lowest of several (priceFrom); wording approved by Omer 12-09.
      priceFrom: "החל מ־",
      chooseOnPage: "פותחים את דף המוצר כדי לבחור אפשרויות.",
      viewProduct: "למוצר",
      viewCart: "לסל הקניות",
      keepShopping: "להמשיך לגלוש",
      soldOut: "אזל מהמלאי",
      priceOnSite: "למחיר העדכני באתר",
      discount: "{n}% הנחה",
      similarItems: "פריטים דומים",
      similarFailed: "לא הצלחנו לטעון פריטים דומים. נסו שוב.",
      unavailable: "לא זמין",
      notPublished: "לא מפורסם",
      chooseOption: "בחרו אפשרות",
      openSize: "בחירת מידה", openColour: "בחירת צבע", openOption: "בחירת אפשרות",
      pickSizeColour: "בחרו מידה וצבע", pickSize: "בחרו מידה", pickColour: "בחרו צבע", pickOption: "בחרו אפשרות",
      quantity: "כמות",
      poweredBy: "מופעל על ידי GOTCHA",
      poweredByLead: "מופעל על ידי",
      name: "שם",
      email: "אימייל",
      message: "הודעה",
      submit: "שליחת הודעה",
      submitted: "תודה, נחזור אליכם.",
      consent: "אני מאשר/ת שתיצרו איתי קשר בנוגע לפנייה.",
      previous: "מוצרים קודמים",
      next: "עוד מוצרים",
      you: "את/ה",
    },
  };

  // Language: the merchant's explicit choice wins; "auto" follows the
  // storefront's own locale, because the shopper already chose that.
  var lang =
    appearance.language !== "auto"
      ? appearance.language
      : /^he/i.test(String(boot.context.locale || document.documentElement.lang || ""))
        ? "he"
        : "en";
  var T = STRINGS[lang] || STRINGS.en;

  // ── Look and "Continue on WhatsApp" (website widget, stage B) ──
  // The look is the merchant's choice; the handoff exists only when the
  // server says its number can take it AND the host page gave us a way to
  // ask for the link (the code snippet does; a host without it never shows
  // the button rather than showing one that cannot work).
  var LOOK = widget.ux && widget.ux.look === "whatsapp" ? "whatsapp" : "gotcha";
  //
  // ★★ ONE MODE, THE SERVER'S (Omer, 2026-11-22): `features.waHandoffMode`
  // "phone" - the business is ready (an approved template and a payment
  // method at Meta): the visitor leaves a number and the BUSINESS's own
  // number writes to them, in its name. "code" - today's wa.me link with the
  // one-time code. "off" - nothing. No mode at all is an older server:
  // today's behaviour from `features.whatsappHandoff`, unchanged.
  // Phone needs the business's name for its consent line, and a host that
  // can send the number; without either it never draws the form.
  var WA_MODE = (function () {
    var m = widget.features && widget.features.waHandoffMode;
    // "both" (Omer, 02.12): the number form AND the code link beside it.
    if (m === "phone" || m === "both" || m === "code" || m === "off") return m;
    return widget.features && widget.features.whatsappHandoff ? "code" : "off";
  })();
  var BUSINESS = String((widget.brand && widget.brand.name) || "").trim();
  var WA_PHONE = (WA_MODE === "phone" || WA_MODE === "both") && !!BUSINESS && typeof boot.whatsappPhoneHandoff === "function";
  // A "phone" host that cannot send a number (an older host page, the settings
  // preview) keeps today's link rather than losing WhatsApp altogether.
  var WA_ON =
    WA_PHONE ||
    ((WA_MODE === "code" || WA_MODE === "phone" || WA_MODE === "both") && typeof boot.whatsappHandoff === "function");
  // "both": the form carries the code link too, so the visitor chooses.
  var WA_BOTH = WA_PHONE && WA_MODE === "both" && typeof boot.whatsappHandoff === "function";
  // ★★ Visitor images (Omer, 02.12; Backend): only when the server says it
  // takes them (`features.visitorImages`, its own size and types) AND the host
  // page can upload. An older server or host shows no button that cannot work.
  // The WhatsApp look sends everything to WhatsApp, so it has none.
  var IMG = (function () {
    var v = widget.features && widget.features.visitorImages;
    if (!v || typeof boot.upload !== "function" || (LOOK === "whatsapp" && WA_ON)) return null;
    var max = Number(v.maxBytes);
    var types = Array.isArray(v.types) ? v.types.filter(function (t) { return /^image\/[a-z0-9.+-]+$/i.test(String(t)); }) : [];
    if (!(max > 0) || !types.length) return null;
    return { maxBytes: max, types: types };
  })();
  // The nudge to WhatsApp after a few turns: the server's switch, off when absent.
  var WA_NUDGE = (function () {
    var n = widget.features && widget.features.waNudge;
    var turns = n && Number(n.afterTurns);
    return WA_ON && LOOK === "gotcha" && turns >= 1 && turns <= 20 ? turns : 0;
  })();
  var BIDI = window.__gotchaBidi;
  var LINKS = window.__gotchaLinks;

  // The merchant's explicit choice, or "auto". Passed to every per-message
  // resolution so one setting still governs the whole widget when a
  // merchant has made a decision.
  var dirOverride = appearance.direction === "rtl" || appearance.direction === "ltr"
    ? appearance.direction
    : "auto";

  // The PANEL's direction: chrome, layout and the direction a shopper
  // starts typing in. Individual bubbles resolve their own.
  var dir = BIDI.resolveMessageDirection({
    override: dirOverride,
    conversationLocale: lang,
    widgetLocale: boot.context.locale || document.documentElement.lang || null,
  }).direction;

  /**
   * Direction of ONE message. The storefront locale is the last resort,
   * so a Hebrew shopper's "👍" stays on the Hebrew side and an English
   * agent reply inside the same conversation still reads left to right.
   */
  function dirOf(text, contentLocale) {
    return BIDI.resolveMessageDirection({
      override: dirOverride,
      contentLocale: contentLocale || null,
      text: text,
      conversationLocale: lang,
      widgetLocale: boot.context.locale || null,
    }).direction;
  }

  // ── State ───────────────────────────────────────────────────────

  var S = {
    phase: "welcome", // welcome | connecting | active | offline_form | failed
    connection: "idle", // idle | connecting | live | polling | reconnecting
    messages: [],
    pending: [], // optimistic sends awaiting their server echo
    conversationId: store.get("conversation"),
    awaitingReply: false,
    // The running turn's latest step { turnId, phase, seq } (visitor:phase), or null.
    // (Not `phase`: that is the panel's own welcome | active | offline_form.)
    botPhase: null,
    // This turn looked for products: card skeletons wait where the cards will land.
    botSearched: false,
    // Whether a bot answers this conversation (Backend 02.12, ai 72b121289):
    // false while a person or team holds it, or nobody was routed. Absent = true.
    aiReplies: true,
    handedOver: false,
    ended: false,
    rateLimited: false,
    error: null,
    opened: false,
    lastCursor: null,
    unread: 0,
    waLink: null, // the WhatsApp link after a handoff, kept in the chat
    waForm: null, // leave-your-number: { text, phone, busy, error, sent }
    draft: null, // the image about to be sent: { file, preview } (visitor images)
    imgError: null, // why the chosen image cannot go, said under the composer
    nudgeOff: false, // the WhatsApp nudge was answered (either way)
    docked: false,
  };

  var socket = null;
  var pollTimer = null;
  var els = {};
  var shownProducts = {};

  // ── DOM helpers (no innerHTML for dynamic content, ever) ────────

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function attr(node, map) {
    Object.keys(map).forEach(function (k) {
      if (map[k] == null) node.removeAttribute(k);
      else node.setAttribute(k, String(map[k]));
    });
    return node;
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }
  function on(node, evt, fn) {
    node.addEventListener(evt, fn);
    return node;
  }

  /**
   * Write text into a node with its own direction, isolating the atoms
   * that the bidi algorithm otherwise mangles.
   *
   * Still no innerHTML: <bdi> elements are built with createElement and
   * filled with textContent, so rule 1 at the top of this file holds.
   * <bdi> is used rather than a CSS `unicode-bidi` span because it
   * isolates natively, needs no stylesheet to be correct, and degrades to
   * an inline element on anything that has not implemented it.
   */
  function setDirectedText(node, text, contentLocale) {
    var value = text == null ? "" : String(text);
    var d = dirOf(value, contentLocale);
    attr(node, { dir: d });
    clear(node);
    var segments = BIDI.segmentBidiText(value);
    if (segments.length <= 1) {
      node.textContent = value;
      return node;
    }
    return appendIsolated(node, segments);
  }

  function appendIsolated(node, segments) {
    segments.forEach(function (seg) {
      if (seg.kind === "isolate") {
        var bdi = document.createElement("bdi");
        // A URL, a price or a part code is always read left to right,
        // whatever it is embedded in.
        bdi.setAttribute("dir", "ltr");
        // A short number run is one word: "16.12-20.12" broke at its dash across two lines.
        if (seg.text.length <= 24 && /^[#+$₪€£¥₹\d]/.test(seg.text)) bdi.className = "nw";
        bdi.textContent = seg.text;
        node.appendChild(bdi);
      } else {
        node.appendChild(document.createTextNode(seg.text));
      }
    });
    return node;
  }

  /**
   * An element whose content is ALWAYS left to right regardless of the
   * surrounding prose: prices, timestamps, counts, part codes. Rendered
   * as a <bdi> so it cannot leak its direction into the sentence around
   * it.
   */
  function ltrAtom(className, text) {
    var bdi = document.createElement("bdi");
    if (className) bdi.className = className;
    bdi.setAttribute("dir", "ltr");
    bdi.textContent = text == null ? "" : String(text);
    return bdi;
  }

  /** A text node with its own resolved direction. */
  function directedEl(tag, className, text, contentLocale) {
    var node = el(tag, className);
    setDirectedText(node, text, contentLocale);
    return node;
  }

  /**
   * A reply's text with its links said in a few words (window.__gotchaLinks).
   * The direction comes from the words the reply wrote, its own link labels
   * included, never from a host we put there. Each link sits in its own
   * <bdi>, so "smoovee-ltd.com" inside a Hebrew line keeps its order and
   * the sentence around it keeps its own.
   */
  function linkedEl(tag, className, text, contentLocale) {
    var parts = LINKS.split(text, window.location.href);
    var linked = parts.some(function (p) { return p.kind === "link"; });
    // No link left (a markdown link to a javascript: target is its label
    // alone): the text as it reads, never the raw markdown.
    if (!linked) {
      return directedEl(tag, className, parts.map(function (p) { return p.text; }).join(""), contentLocale);
    }
    var node = el(tag, className);
    var words = parts
      .map(function (p) { return p.kind === "text" ? p.text : p.given ? p.label : " "; })
      .join("");
    attr(node, { dir: dirOf(words, contentLocale) });
    parts.forEach(function (p) {
      if (p.kind === "text") {
        appendIsolated(node, BIDI.segmentBidiText(p.text));
        return;
      }
      var label = p.label || LINKS.productLabel(lang);
      var a = el("a", "ulk", label);
      // This store's page opens in place, like a card's "View product";
      // another site opens beside the chat.
      attr(a, p.product
        ? { href: p.href, target: "_top", rel: "noopener" }
        : { href: p.href, target: "_blank", rel: "noopener noreferrer" });
      attr(a, { dir: p.product || p.given ? dirOf(label) : "ltr" });
      var iso = document.createElement("bdi");
      iso.appendChild(a);
      node.appendChild(iso);
    });
    return node;
  }

  /**
   * Only https URLs on hosts we expect are allowed to become an href or
   * a src. A product link is server-built, but this is the last gate
   * before a URL reaches the DOM and it costs nothing.
   */
  function safeUrl(raw) {
    if (typeof raw !== "string") return null;
    try {
      var u = new URL(raw, window.location.origin);
      return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
    } catch (e) {
      return null;
    }
  }

  function money(amount, currency) {
    if (amount == null) return "";
    var n = Number(amount);
    if (!isFinite(n)) return "";
    try {
      return new Intl.NumberFormat(lang === "he" ? "he-IL" : "en-US", {
        style: "currency",
        currency: currency || "USD",
        minimumFractionDigits: n % 1 === 0 ? 0 : 2,
      }).format(n);
    } catch (e) {
      return n.toFixed(2) + " " + (currency || "");
    }
  }

  /**
   * The text colour that reads on the main colour: design 7's cream or its
   * ink, whichever contrasts more. Mirrors inkOn() in chatcenter-widget.js
   * and frontend-v2/src/lib/brand-mark.ts. The stored contrastColor is not
   * used for it: Settings never writes it, so it stays #ffffff on a pale
   * colour.
   */
  /**
   * The main colour as TEXT on the light panel, when it reads there (WCAG
   * 4.5:1 against the panel); else design 7's ink. A pale brand (Urban
   * Supply's beige, dev 03.12) drew "פריטים דומים" nearly invisible.
   */
  function brandAsText(hex) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
    if (!m) return "#2B2622";
    var lum = function (r, g, b) {
      var c = [r, g, b].map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    var l = lum(parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16));
    return (lum(253, 252, 250) + 0.05) / (l + 0.05) >= 4.5 ? "#" + m[1] + m[2] + m[3] : "#2B2622";
  }

  function inkOn(hex) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
    if (!m) return "#FBF8F3";
    var lum = function (r, g, b) {
      var c = [r, g, b].map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    var l = lum(parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16));
    var cream = (lum(251, 248, 243) + 0.05) / (l + 0.05);
    var ink = (l + 0.05) / (lum(43, 38, 34) + 0.05);
    return cream >= ink ? "#FBF8F3" : "#2B2622";
  }

  /*
   * ★ THE AI'S NAME (Supervisor, 15.12): the AI employee's name when one is set, otherwise the
   *   store's name; never the English default a channel is created with ("Store Assistant"),
   *   which read as English in a Hebrew widget. The server sends that default as every AI
   *   reply's author and as welcome.assistantName until the merchant names it.
   */
  var DEFAULT_AI_NAME = "Store Assistant";
  function aiName(raw) {
    var named = String(raw || "").trim();
    if (named && named !== DEFAULT_AI_NAME) return named;
    var set = String(welcome.assistantName || "").trim();
    if (set && set !== DEFAULT_AI_NAME) return set;
    return String((widget.brand && widget.brand.name) || "").trim();
  }

  /** The brand's initial: the server's (widget.brand), else the assistant name's first letter or digit. */
  function brandInitial() {
    if (widget.brand && widget.brand.initial) return String(widget.brand.initial);
    var name = String((widget.brand && widget.brand.name) || aiName("") || "");
    var letter = Array.from(name).filter(function (ch) { return /[\p{L}\p{N}]/u.test(ch); })[0] || "";
    return letter.toUpperCase();
  }

  /** The disc's wordmark: the brand up to 16 letters of whole words (frontend-v2 brandMark().logo). */
  function brandWordmark() {
    var raw = String((widget.brand && widget.brand.name) || aiName("") || "");
    var head = (raw.split(/\s[-|·:\u2013\u2014]\s|\s*[|·]\s*/)[0] || raw).trim().toUpperCase();
    var logo = "";
    head.split(/\s+/).some(function (word) {
      if (logo && (logo + " " + word).length > 16) return true;
      logo = logo ? logo + " " + word : word;
      return false;
    });
    return logo.replace(/[\s\-|·:,;\u2013\u2014]+$/, "");
  }

  /**
   * The merchant's one logo (Omer, 2026-10-25): the welcome disc, the
   * header and the site's bubble all draw appearance.logoUrl. A per-place
   * image the legacy editor wrote (ux.welcome.avatarUrl) still wins where
   * it is set. An empty string is no logo, never the page's own address.
   */
  function logoFor(override) {
    var pick = function (raw) { return typeof raw === "string" && raw.trim() ? safeUrl(raw) : null; };
    return pick(override) || pick(appearance.logoUrl);
  }

  // ── Styles ──────────────────────────────────────────────────────

  var radius = Math.max(0, Math.min(28, Number(appearance.cornerRadius) || 20));
  var brand = appearance.primaryColor;
  // Text ON the main colour: the ink that reads there (inkOn), never the
  // stored contrastColor. Settings never writes that, so it stayed #ffffff
  // and a pale brand drew white on beige in the WhatsApp look (03.12).
  var onBrand = inkOn(brand);
  // The main colour at an opacity, for the scrollbar's thumb: "#abc" and "#aabbcc" take a hex alpha;
  // anything else (a name, rgb()) a neutral slate, never an invalid colour that drops the rule.
  function brandAt(alpha) {
    var c = String(brand || "").trim();
    var a = ("0" + Math.round(alpha * 255).toString(16)).slice(-2);
    if (/^#[0-9a-f]{6}$/i.test(c)) return c + a;
    if (/^#[0-9a-f]{3}$/i.test(c)) return "#" + c[1] + c[1] + c[2] + c[2] + c[3] + c[3] + a;
    return "rgba(100,116,139," + alpha + ")";
  }
  var side = appearance.launcherPosition === "left" ? "left" : "right";

  // A function, not a constant: the direction it lays out in changes when
  // the conversation turns out to be in another language (W10).
  function buildCss() { return [
    // `el.hidden = true` only hides anything because of the UA stylesheet's
    // `[hidden]{display:none}` - the weakest rule there is. Every element
    // below that sets its own `display` (the panel is `display:flex`) beat
    // it, so the close button ran, state flipped to closed, analytics
    // fired, and the panel stayed on screen looking exactly like a dead
    // button. Shadow DOM has no UA sheet of its own to fall back on, so
    // this has to be declared here, once, ahead of everything.
    // ONE source of truth for whether the panel is on screen.
    //
    // `el.hidden` alone was not enough: it works only through the UA
    // stylesheet's `[hidden]{display:none}`, the weakest rule there is,
    // and `.panel` sets `display:flex`, which beat it. A shadow root has
    // no UA sheet of its own to fall back on, so the close button ran,
    // state flipped, analytics fired, and the panel stayed on screen.
    //
    // Now the CLOSED state owns `display:none` explicitly and the OPEN
    // state owns the layout, so no future cascade rule can make a closed
    // panel visible. `[hidden]` is kept as a belt-and-braces second
    // signal and for assistive technology.
    "[hidden]{display:none!important;}",
    ".panel[data-state='closed']{display:none!important;}",

    // ── Layout by STATE, not by hiding things ad hoc ──
    //
    // WELCOME gives the whole panel to the brand: no conversation header
    // at all, hero flush against the top edge. CONVERSATION swaps in a
    // compact header, because by then the shopper knows where they are
    // and the messages need the room.
    // …but only when there IS a hero to give it to. Every rule below is
    // scoped to [data-hero='1'] for that reason: with the hero switched off
    // (or its media missing) hiding the header left a bare white strip with
    // the title jammed against the top edge, and the close button - restyled
    // white for legibility over a photograph - invisible on it.
    ".panel[data-view='welcome'][data-hero='1'] .hd{display:none;}",
    // The gap above the hero was .wel's own padding-top surviving the
    // hero's negative margin. In welcome the hero owns the top edge.
    ".panel[data-view='welcome'][data-hero='1'] .bd{padding-top:0;}",
    ".panel[data-view='welcome'][data-hero='1'] .wel{padding-top:0;}",
    ".panel[data-view='welcome'][data-hero='1'] .hero{margin-top:0;border-radius:" + radius + "px " + radius + "px 0 0;}",

    // One close button for both states, moved rather than duplicated, so
    // there is a single handler and a single data-act="close".
    // Positioning lives with the rest of the .x rule further down; two
    // `.x` blocks in one stylesheet is how `position:absolute` here lost
    // to `position:relative` there and put a 44px hole above the hero.
    // Over the hero it needs its own contrast: a merchant's photograph
    // can be any colour, and the way out must be legible on all of them.
    // Over a photograph the chip needs its own contrast, because a
    // merchant's hero can be any colour and the way out must be legible on
    // all of them. Everywhere else it stays a quiet neutral.
    ".panel[data-view='welcome'][data-hero='1'] .x{color:#fff;}",
    ".panel[data-view='welcome'][data-hero='1'] .x::before{background:rgba(15,23,42,.32);",
    "  backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);}",
    ".panel[data-view='welcome'][data-hero='1'] .x:hover::before{background:rgba(15,23,42,.46);}",
    ".panel[data-view='welcome'][data-hero='1'] .x:active::before{transform:scale(.92);}",
    // ── Welcome hero ──
    // Bleeds to the panel edges by cancelling the body's padding, so the
    // media touches the sides instead of floating in a gutter.
    ".hero{position:relative;margin:calc(var(--pad) * -1) calc(var(--pad) * -1) 0;overflow:hidden;background:#eef2f7;}",
    ".hero-m{display:block;width:100%;height:100%;}",
    // The fade is what makes the media belong to the panel rather than
    // sit on top of it: media dissolves into the chat surface.
    ".hero-fd{position:absolute;left:0;right:0;bottom:0;pointer-events:none;}",
    ".hero-ov{position:absolute;inset:0;pointer-events:none;}",
    // The avatar hangs below the media's bottom edge. z-index keeps it
    // above the fade, and the ring separates it from any busy image.
    // Attached to the hero, not floating below it: a 3px ring, a soft
    // shadow, and no bottom margin of its own - the .wel gap owns the
    // distance to the title so there is only one number to tune.
    ".wel-av{display:block;border-radius:50%;object-fit:cover;position:relative;z-index:2;",
    "  background:#fff;border:3px solid #fff;box-shadow:0 3px 10px rgba(15,23,42,.14);margin-bottom:0;}",
    "@media (prefers-reduced-motion: reduce){.hero-m{animation:none!important}}",
    // ── The spacing scale ──
    //
    // Every gap in the welcome screen is one of these. The widget was
    // built with margins chosen per-rule - 18px here, 14px there, a -8px
    // correction to undo one of them - and the sum was a panel that felt
    // loose at the top and ran out of room at the bottom. One scale means
    // tightening the layout is a change to five numbers, not fifty.
    ":host,.panel{",
    "  --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:20px;",
    // The body's horizontal padding, referenced by anything that needs to
    // bleed to the panel edge (the hero) or line up with it.
    "  --pad:16px;",
    "}",
    ".panel{",
    // Above the launcher, wherever the host put it (--gotcha-*, from
    // ux.launcher; unset is 80px up and 16px in, as before).
    "  position:fixed;bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 2px);" + side + ":max(0px, calc(var(--gotcha-side, 22px) - 6px));width:392px;",
    // Never wider than the viewport, whatever the theme is doing. A
    // storefront with its own horizontal overflow must not be able to
    // drag the widget wider and make its own bug worse.
    "  max-width:min(392px, calc(100vw - 32px));",
    "  height:min(640px, calc(100vh - 120px));",
    "  background:#fff;color:#0f172a;border-radius:" + radius + "px;",
    "  box-shadow:0 24px 60px rgba(15,23,42,.22),0 2px 8px rgba(15,23,42,.08);",
    "  display:flex;flex-direction:column;overflow:hidden;",
    "  font:400 15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;",
    "  animation:rise .22s cubic-bezier(.2,.8,.3,1);",
    "}",
    // A welcome screen is short by design, and a card that reserves the
    // full 640px for it ends in a band of empty white above the composer.
    // Hug the content; the max-height keeps a long question list scrolling
    // rather than growing off the screen.
    "@media (min-width: 561px){",
    // The floor matters as much as the ceiling. Hugging the content is right
    // WITH a hero; without one the same rule collapsed the card to about half
    // its height, which reads as a broken widget rather than a short one - and
    // sent merchants looking for a blank placeholder image to prop it open.
    "  .panel[data-view='welcome']{height:auto;min-height:min(430px, calc(100vh - 120px));",
    "    max-height:min(640px, calc(100vh - 120px));}",
    "}",
    "@keyframes rise{from{opacity:0;transform:translateY(12px) scale(.985)}to{opacity:1;transform:none}}",
    "@media (prefers-reduced-motion: reduce){.panel{animation:none}}",
    // Phones: a floating card wastes the screen and fights the keyboard.
    "@media (max-width: 560px){",
    // width:auto, driven by the insets - `width:100%` resolves against a
    // containing block that a wide page can inflate, which is how the
    // panel ends up 12px past the screen on a theme that already
    // overflows.
    "  .panel{inset:0;width:auto;max-width:100vw;height:100%;border-radius:0;",
    "    height:100dvh;padding-bottom:env(safe-area-inset-bottom);}",
    "}",
    // Compact by design: 16px padding around a 40px avatar made a 72px
    // header, which is a lot of a 640px panel spent on saying who you are
    // already talking to. 44px visual height, 30px avatar.
    // LOGICAL padding, not physical. The inline-END reservation is what
    // keeps the header's own controls clear of the absolutely-positioned
    // close button - and in RTL that corner is on the left, so a hardcoded
    // `padding-right` left the mute button sitting under the close button.
    ".hd{display:flex;align-items:center;gap:10px;",
    "  padding-block:6px;padding-inline:14px 56px;",
    // border-box, or min-height:44 becomes 44 + padding + border = 57.
    "  box-sizing:border-box;border-bottom:1px solid #eef1f5;min-height:44px;max-height:48px;flex:0 0 auto;}",
    ".hd-tx{min-width:0;line-height:1.2;}",
    ".hd-av{width:30px;height:30px;border-radius:9px;object-fit:cover;background:" + brand + ";flex:0 0 auto;}",
    ".hd-mono{display:flex;align-items:center;justify-content:center;color:" + onBrand + ";font-weight:650;font-size:14px;}",
    ".hd-tx{flex:1 1 auto;min-width:0;}",
    ".hd-nm{font-weight:650;font-size:14px;line-height:1.25;letter-spacing:-.01em;",
    "  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
    ".hd-st{display:flex;align-items:center;gap:5px;font-size:11.5px;line-height:1.2;color:#64748b;margin-top:1px;}",
    ".dot{width:7px;height:7px;border-radius:4px;background:#16a34a;flex:0 0 auto;}",
    ".dot[data-off='1']{background:#cbd5e1;}",
    // 44x44 is the accessibility floor for a touch target, and this one
    // is the shopper's way out of the widget - the last control that
    // should be fiddly on a phone. The icon stays visually small; the
    // hit area does not.
    // 44x44 is the accessibility floor and this is the shopper's way out,
    // so the TARGET never shrinks. What shrinks is the part you can see:
    // a 30px chip drawn behind the icon. Making the visible control the
    // same size as the touch target is what made the X the loudest thing
    // in the hero.
    // The close button and the mute button LOOK the same and SIT
    // differently. Sharing one class made them share `position:absolute`
    // too, which stacked the mute button exactly on top of the close
    // button. The look is shared here; the placement is not.
    ".x,.mute{width:44px;height:44px;min-width:44px;min-height:44px;border:0;background:transparent;",
    "  color:#64748b;cursor:pointer;display:flex;align-items:center;justify-content:center;",
    "  position:relative;pointer-events:auto;-webkit-tap-highlight-color:transparent;}",
    ".x::before,.mute::before{content:'';position:absolute;width:30px;height:30px;border-radius:50%;",
    "  background:rgba(15,23,42,.06);transition:background .15s,transform .15s;}",
    ".x svg,.mute svg{position:relative;width:15px;height:15px;fill:none;stroke:currentColor;",
    "  stroke-width:2.1;stroke-linecap:round;pointer-events:none;}",
    ".x:hover::before,.mute:hover::before{background:rgba(15,23,42,.12);}",
    ".x:hover,.mute:hover{color:#0f172a;}",
    ".x:active::before,.mute:active::before{transform:scale(.92);}",
    ".x:focus-visible,.mute:focus-visible{outline:none;}",
    ".x:focus-visible::before,.mute:focus-visible::before{outline:2px solid " + brand + ";outline-offset:3px;}",
    "@media (prefers-reduced-motion: reduce){.x::before,.mute::before{transition:none}}",
    // ONLY the close button leaves the flow. It is a child of the panel so
    // that it survives the header being hidden in the welcome view, which
    // also means it must not occupy a row of that column.
    ".x{position:absolute;top:var(--s2);" + (dir === "rtl" ? "left" : "right") + ":var(--s2);z-index:6;}",
    // The mute button stays a normal item of the header row, ahead of the
    // padding that reserves the close button's corner.
    ".mute{flex:0 0 auto;}",

    // The only scrolling region. The extra bottom padding is what lets
    // the LAST suggested question clear the composer instead of sitting
    // permanently underneath it.
    // The ONLY scrolling region. The composer is a flex sibling below it,
    // never an overlay, so nothing here can be trapped behind it.
    ".bd{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;",
    "  padding:var(--pad) var(--pad) var(--s4);scroll-behavior:smooth;overscroll-behavior:contain;}",
    "@media (prefers-reduced-motion: reduce){.bd{scroll-behavior:auto}}",
    /*
     * ★ The message list's scrollbar (Omer, 15.12): the thumb only, thin and rounded, in the main
     *   colour at half strength; no track, no gutter look. Chrome and Safari draw the 6px
     *   ::-webkit-scrollbar. Firefox has no such pseudo-element: scrollbar-width/-color there, and
     *   only there, because Chrome lets the standard pair override the 6px bar with its own.
     *   Phones and overlay-scrollbar systems lay it over the text; a classic desktop scrollbar
     *   keeps its 6px (CSS cannot make it overlay).
     */
    ".bd::-webkit-scrollbar{width:6px;height:6px;background:transparent;}",
    ".bd::-webkit-scrollbar-track{background:transparent;}",
    ".bd::-webkit-scrollbar-thumb{background:" + brandAt(0.5) + ";border-radius:99px;}",
    ".bd::-webkit-scrollbar-thumb:hover{background:" + brandAt(0.6) + ";}",
    ".bd::-webkit-scrollbar-button{display:none;}",
    "@supports not selector(::-webkit-scrollbar){.bd{scrollbar-width:thin;scrollbar-color:" + brandAt(0.5) + " transparent;}}",

    // Welcome
    // One gap between blocks, and a tighter one inside the title/subtitle
    // pair so they read as a unit. The old sheet used a -8px margin on the
    // subtitle to claw back a gap it had just declared.
    ".wel{display:flex;flex-direction:column;gap:var(--s3);padding:var(--s2) 0 0;}",
    ".wel-lg{width:52px;height:52px;border-radius:14px;object-fit:contain;background:#f8fafc;}",
    ".wel-cp{display:flex;flex-direction:column;gap:var(--s1);}",
    ".wel-h{font-size:21px;line-height:1.25;font-weight:670;letter-spacing:-.015em;margin:0;}",
    // Measure, not just size: a subtitle that runs the full panel width is
    // harder to scan than one that breaks where a person would.
    ".wel-s{font-size:14px;line-height:1.45;color:#5b6b7f;margin:0;max-width:34ch;}",
    ".wel[data-align='center'] .wel-s{margin-left:auto;margin-right:auto;}",
    ".sug{display:flex;flex-direction:column;gap:var(--s1);}",
    // Compact: 9px of padding and a 1.35 line-height instead of 12px and
    // the panel default. Three questions now cost what two used to.
    // `start`, resolved against the chip's OWN dir: a Hebrew suggestion
    // and an English one in the same list each read from their own edge.
    ".sug-b{text-align:start;border:1px solid #e8edf3;background:#fff;",
    "  border-radius:11px;padding:9px 12px;font:inherit;font-size:13.5px;line-height:1.35;",
    "  color:#1e293b;cursor:pointer;min-height:38px;display:flex;align-items:center;",
    "  transition:border-color .15s,background .15s,color .15s;}",
    // The accent earns its place on interaction rather than sitting on
    // every border at rest.
    ".sug-b:hover{border-color:" + brand + ";background:" + brand + "0b;color:#0f172a;}",
    ".sug-b:active{background:" + brand + "16;}",
    ".sug-b:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    "@media (prefers-reduced-motion: reduce){.sug-b{transition:none}}",
    // Quick replies under the latest bot message: the same chips, in a row
    // that wraps from the bot's own side.
    ".qr{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-start;}",
    ".qr-b{min-height:34px;padding:7px 12px;max-width:100%;overflow-wrap:anywhere;}",
    // §5 More than three questions collapses behind a quiet toggle rather
    // than turning the welcome screen into a list.
    // Follows the copy's alignment rather than picking its own, and stays
    // quiet: it is an escape hatch for the curious, not a call to action.
    // `flex-start` in a COLUMN flex container already resolves against
    // the writing direction, so flipping it by hand was a double flip:
    // in RTL the toggle landed on the left, opposite the questions it
    // belongs to.
    ".sug-more{align-self:flex-start;background:none;border:0;",
    "  padding:var(--s1) var(--s2);margin:0;font:inherit;font-size:12.5px;font-weight:500;color:#64748b;",
    "  cursor:pointer;border-radius:8px;}",
    ".wel[data-align='center'] .sug-more{align-self:center;}",
    ".sug-more:hover{color:" + brandAsText(brand) + ";}",
    ".sug-more:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;border-radius:6px;}",

    // Messages
    ".msgs{display:flex;flex-direction:column;gap:10px;}",
    ".row{display:flex;flex-direction:column;max-width:100%;}",
    ".row[data-me='1']{align-items:flex-end;}",
    ".row[data-me='0']{align-items:flex-start;}",
    // `text-align:start` resolves against the element's OWN dir, which is
    // the message's, not the panel's. The two explicit rules below are
    // not redundancy: they are what makes the intent readable in devtools
    // when a bubble disagrees with the widget around it.
    ".bub{max-width:84%;padding:10px 13px;border-radius:16px;font-size:14.5px;white-space:pre-wrap;word-break:break-word;text-align:start;}",
    ".bub[dir='rtl']{text-align:right;}",
    ".bub[dir='ltr']{text-align:left;}",
    // A URL, price or part code inside prose of the other direction. The
    // isolation is <bdi>'s own; this only stops a long link from forcing
    // the bubble wider than the panel.
    ".bub bdi,.card-ti bdi{unicode-bidi:isolate;overflow-wrap:anywhere;}",
    ".bub bdi.nw{white-space:nowrap;overflow-wrap:normal;}",
    // A link's label is a few words: never split across lines (a host
    // broken at its hyphen read "-smoovee" / "ltd.com"), cut short if wider than the bubble.
    ".bub a.ulk{color:inherit;text-decoration:underline;text-underline-offset:2px;white-space:nowrap;",
    "  display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom;}",
    ".row[data-me='1'] .bub{background:" + brand + ";color:" + onBrand + ";border-bottom-" + (dir === "rtl" ? "left" : "right") + "-radius:6px;}",
    ".row[data-me='0'] .bub{background:#f1f5f9;color:#0f172a;border-bottom-" + (dir === "rtl" ? "right" : "left") + "-radius:6px;}",
    ".who{font-size:11.5px;color:#94a3b8;margin:0 4px 3px;text-align:start;}",
    ".mst{font-size:11px;color:#94a3b8;margin:3px 4px 0;text-align:start;}",
    /*
     * ★ WAITING AND ARRIVING (Omer, 15.12): while a reply is on its way, a
     *   two-line skeleton where it will land; the reply fades in over it. A
     *   soft band sweeps the grey lines; with reduced motion they stand still.
     */
    ".skb{display:flex;flex-direction:column;gap:7px;width:min(78%,260px);padding:12px 14px;background:#f1f5f9;border-radius:16px;}",
    ".skl{display:block;height:9px;border-radius:5px;background:linear-gradient(90deg,#e2e8f0 0%,#e2e8f0 35%,#f8fafc 50%,#e2e8f0 65%,#e2e8f0 100%);background-size:300% 100%;animation:skw 1.6s linear infinite;}",
    ".skl:nth-child(1){width:92%}.skl:nth-child(2){width:58%}",
    "@keyframes skw{from{background-position:100% 0}to{background-position:0 0}}",
    ".row[data-in='1']{animation:fin .18s ease-out both;}",
    // The card shapes: the card's own size, a 4:5 picture, a title line and the button.
    // The carousel the cards land as (demo2 15.12: these stacked, each taller than a card): a row of
    // 200px shapes, a square picture, the title line and the button where the real ones sit.
    ".row.skc-row{flex-direction:row;align-items:flex-start;gap:10px;overflow:hidden;padding:2px 2px 8px;}",
    ".skc{flex:0 0 200px;width:200px;box-sizing:border-box;display:flex;flex-direction:column;border:1px solid #e6eaf0;border-radius:12px;overflow:hidden;}",
    ".skc .skl{margin:0;width:auto;}",
    ".skc .skc-im{aspect-ratio:1/1;height:auto;border-radius:0;}",
    ".skc .skc-ti{height:14px;margin:10px 10px 0;width:60%;border-radius:4px;}",
    ".skc .skc-bt{height:36px;margin:12px 10px 10px;border-radius:6px;}",
    // A soft dark band runs across grey words, like a wave.
    ".onit{padding:2px 4px;}",
    ".onit-t{font-size:13.5px;font-weight:500;color:#64748b;background:linear-gradient(90deg,#94a3b8 0%,#94a3b8 35%,#0f172a 50%,#94a3b8 65%,#94a3b8 100%);background-size:300% 100%;" +
      "-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:skw 1.6s linear infinite;}",
    // The wave runs the way the words read.
    ".onit[dir='rtl'] .onit-t{animation-direction:reverse;}",
    "@media (prefers-reduced-motion: reduce){.onit-t{animation:none;background:none;-webkit-text-fill-color:currentColor;}}",
    "@keyframes fin{from{opacity:0}to{opacity:1}}",
    "@media (prefers-reduced-motion: reduce){.skl{animation:none}.row[data-in='1']{animation:none}}",
    ".note{font-size:12.5px;color:#64748b;text-align:center;padding:8px 12px;}",

    // Product cards
    // ★ The card (Omer, 15.12): 230 wide alone, 200 in a carousel; a square picture; one row; one 36px button.
    // A single card a bit bigger than a carousel card's 200 (Omer, demo2 15.12: 230 with a tall picture
    // was too big; the 55% rule came out 200 on every column). 220, never wider than the column.
    ".card{box-sizing:border-box;border:1px solid #e6eaf0;border-radius:12px;overflow:hidden;background:#fff;width:220px;max-width:100%;}",
    ".card-top{display:flex;flex-direction:column;}",
    ".card-mw{position:relative;display:block;width:100%;line-height:0;}",
    ".card-lk{display:block;color:inherit;text-decoration:none;}",
    "a.card-lk:focus-visible{outline:2px solid " + brand + ";outline-offset:-2px;}",
    "a.card-ti{color:inherit;text-decoration:none;}",
    "a.card-ti:hover{text-decoration:underline;text-underline-offset:2px;}",
    "a.card-ti:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;border-radius:3px;}",
    // Badges on the top corners (the discount at the start, sold out at the end); "similar" owns the bottom-left.
    // On a photograph: its own ground, whatever the picture is.
    ".card-mw .card-tag{position:absolute;top:4px;inset-inline-end:4px;line-height:1.35;background:rgba(255,255,255,.94);color:#334155;box-shadow:0 1px 3px rgba(15,23,42,.16);}",
    /*
     * Frosted glass over the picture (Omer, 15.12): a translucent white chip that blurs and lifts
     * what is behind it, a 1px light inner edge and a soft shadow so it reads on light and dark
     * photos, the icon dark at 80%. Without backdrop-filter, a plainer 80% white.
     */
    ".card-sim{position:absolute;left:6px;bottom:6px;width:30px;height:30px;border-radius:50%;border:0;padding:0;cursor:pointer;" +
      "display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.8);color:rgba(15,23,42,.8);" +
      "box-shadow:inset 0 0 0 1px rgba(255,255,255,.6),0 1px 4px rgba(15,23,42,.14);}",
    "@supports ((-webkit-backdrop-filter:blur(1px)) or (backdrop-filter:blur(1px))){" +
      ".card-sim{background:rgba(255,255,255,.45);-webkit-backdrop-filter:blur(10px) saturate(160%);backdrop-filter:blur(10px) saturate(160%);}" +
      ".card-sim:hover{background:rgba(255,255,255,.62);}}",
    ".card-sim svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}",
    ".card-sim .spk{fill:currentColor;stroke:none;}",
    ".card-sim:hover{background:rgba(255,255,255,.92);}",
    ".card-sim:disabled{cursor:default;opacity:.6;}",
    ".card-sim:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    // On the picture's leading corner, the way the card reads; its words in
    // the widget's direction ("20% הנחה" reads number first in both).
    ".card-off{position:absolute;top:4px;inset-inline-start:4px;max-width:calc(100% - 8px);box-sizing:border-box;" +
      "font-size:11px;font-weight:650;line-height:1.35;padding:2px 6px;border-radius:999px;" +
      "background:#b91c1c;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;}",
    ".card-im{display:block;width:100%;height:auto;aspect-ratio:1/1;object-fit:cover;background:#f1f5f9;}",
    ".card-in{display:flex;align-items:baseline;gap:8px;padding:8px 10px 0;}",
    ".card-ti{flex:1 1 auto;min-width:0;font-weight:500;font-size:14px;line-height:1.35;text-align:start;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}",
    ".card-pr{flex:0 0 auto;display:flex;align-items:baseline;gap:5px;flex-wrap:nowrap;font-size:14px;}",
    ".card .pr{font-size:14px;}",
    ".card .pr-was{font-size:11.5px;}",
    ".card .opts{padding:8px 10px 0;gap:8px;}",
    ".card .acts{padding:8px 10px 10px;}",
    ".card .btn-p{height:36px;padding:0 10px;border-radius:6px;display:flex;align-items:center;justify-content:center;text-decoration:none;}",
    ".pr{font-weight:650;font-size:15px;}",
    ".pr-was{font-size:12.5px;color:#94a3b8;text-decoration:line-through;}",
    ".pr-site{font-size:13px;font-weight:600;color:" + (brand || "#0f172a") + ";text-decoration:underline;text-underline-offset:2px;}",
    ".tag{display:inline-block;font-size:11px;font-weight:600;padding:2px 7px;border-radius:999px;}",
    ".tag-out{background:#f1f5f9;color:#64748b;}",
    ".tag-dr{background:#fef3c7;color:#92400e;}",
    ".opts{padding:0 12px 10px;display:flex;flex-direction:column;gap:7px;}",
    // Chips that read as choices: a firmer edge, and firmer still while one is needed.
    ".pr-from-g{display:inline-flex;align-items:baseline;gap:4px;}",
    ".pr-from{font-size:12.5px;color:#475569;}",
    // One row per option (Omer, 09.12): colour as dots, the rest as selects (15.12); a value nothing in stock has is struck.
    ".opts[data-grid='1']{gap:12px;}",
    ".og{display:flex;flex-direction:column;gap:7px;}",
    // A 26px colour inside its ring.
    ".sw{position:relative;box-sizing:border-box;width:32px;height:32px;border-radius:50%;border:2px solid transparent;padding:1px;background:#fff;cursor:pointer;}",
    ".sw-none{background:repeating-linear-gradient(45deg,#eef0f3 0 4px,#dde2e8 4px 8px);}",
    ".sw-more{flex:0 0 auto;box-sizing:border-box;width:28px;height:28px;margin:2px;border-radius:50%;border:1px solid #cbd5e1;background:#fff;color:#334155;font:inherit;font-size:11px;font-weight:650;cursor:pointer;padding:0;}",
    ".sw-more:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".sw-c{display:block;width:100%;height:100%;border-radius:50%;box-shadow:inset 0 0 0 1px rgba(15,23,42,.18);}",
    ".sw[aria-pressed='true']{border-color:" + brand + ";}",
    ".sw:disabled{opacity:.4;cursor:not-allowed;}",
    /*
     * ★ COLOUR IS ALWAYS SWATCHES, SIZE IS ALWAYS A SELECT (Omer, 15.12): one
     *   row of round dots that scrolls sideways (a value with no colour is a
     *   small word in the same row); every other option a native select.
     */
    ".sws{display:flex;flex-wrap:nowrap;align-items:center;gap:4px;overflow-x:auto;padding:3px;margin:-3px;scrollbar-width:none;}",
    ".sws::-webkit-scrollbar{display:none;}",
    ".sws .sw{flex:0 0 auto;}",
    ".sws[data-more='1']{-webkit-mask-image:linear-gradient(to " + (dir === "rtl" ? "left" : "right") + ",#000 calc(100% - 28px),transparent);mask-image:linear-gradient(to " + (dir === "rtl" ? "left" : "right") + ",#000 calc(100% - 28px),transparent);}",
    ".sw-t{flex:0 0 auto;height:30px;border:1px solid #cbd5e1;background:#fff;border-radius:999px;padding:0 10px;font:inherit;font-size:12px;color:#0f172a;cursor:pointer;white-space:nowrap;}",
    ".sw-t[aria-pressed='true']{border-color:" + brand + ";box-shadow:inset 0 0 0 1px " + brand + ";}",
    ".sw-t:disabled{opacity:.4;cursor:not-allowed;text-decoration:line-through;}",
    ".sw:focus-visible,.sw-t:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".sel{position:relative;display:block;}",
    // 16px: iOS zooms the page into any smaller field it focuses.
    ".sel-s{-webkit-appearance:none;appearance:none;display:block;width:100%;height:36px;box-sizing:border-box;margin:0;border:1px solid #cbd5e1;border-radius:10px;background:#fff;color:#0f172a;font:inherit;font-size:16px;padding:0 12px;padding-inline-end:34px;cursor:pointer;}",
    ".sel-s[data-empty='1']{color:#475569;}",
    ".sel::after{content:'';position:absolute;inset-inline-end:14px;top:50%;width:7px;height:7px;margin-top:-6px;border-right:1.6px solid #475569;border-bottom:1.6px solid #475569;transform:rotate(45deg);pointer-events:none;}",
    ".sel-s:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".opts[data-need='1'] .sel-s{border-color:#94a3b8;}",
    ".sw:disabled::after{content:'';position:absolute;left:3px;right:3px;top:50%;height:2px;margin-top:-1px;background:#475569;transform:rotate(-45deg);}",
    ".sw:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".qty{display:flex;align-items:center;gap:8px;padding:0 12px 10px;}",
    ".qty-b{width:28px;height:28px;border-radius:8px;border:1px solid #e2e8f0;background:#fff;cursor:pointer;font:inherit;color:#0f172a;}",
    ".qty-b:disabled{opacity:.4;cursor:not-allowed;}",
    ".qty-v{min-width:22px;text-align:center;font-size:14px;font-variant-numeric:tabular-nums;}",
    ".acts{display:flex;gap:8px;padding:0 12px 12px;}",
    // border-box: an <a> is content-box by default, so "View product" at
    // width:100% overflowed its card by its padding and lost its edge.
    ".btn{box-sizing:border-box;flex:1 1 0;min-width:0;border-radius:11px;padding:9px 10px;font:inherit;font-size:13.5px;font-weight:600;",
    "  cursor:pointer;text-align:center;text-decoration:none;border:1px solid transparent;white-space:nowrap;",
    "  overflow:hidden;text-overflow:ellipsis;}",
    ".btn-p{background:" + brand + ";color:" + onBrand + ";}",
    // A disabled primary button must not still look like the thing to
    // press. Neutral outline reads as "not yet", which is the truth: the
    // shopper has a size to choose first.
    ".btn-p:disabled{background:#fff;color:#94a3b8;border-color:#e2e8f0;cursor:not-allowed;}",
    ".btn-s{background:#fff;color:#0f172a;border-color:#e2e8f0;}",
    ".btn-s:hover{border-color:#cbd5e1;}",
    // The third, quietest button: words in the accent, no box, its own row.
    // "Similar items" failed: what went wrong, under the card; the button on the picture asks again.
    ".sim-err{font-size:12px;color:#b91c1c;padding:0 10px 10px;text-align:start;}",
    ".btn:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".cart-ok{display:flex;align-items:center;gap:6px;font-size:12.5px;color:#15803d;padding:0 12px 12px;}",
    ".cart-err{font-size:12.5px;color:#b91c1c;padding:0 12px 12px;}",

    // Carousel
    // Full width: cards sized as halves of a shrink-to-fit strip collapse to their minimum.
    ".car{position:relative;width:100%;max-width:100%;}",
    // No scrollbar on the strip (Omer, 15.12): touch, the trackpad, the arrows and the keys move it.
    ".car-tr{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 8px;",
    "  scrollbar-width:none;-webkit-overflow-scrolling:touch;}",
    ".car-tr::-webkit-scrollbar{display:none;}",
    // Two whole cards share the strip (Omer, 2026-10-25): a 186px card
    // peeking past the end edge cut a Latin title's START in Hebrew
    // ("…tton Trench") and read as broken. A third is a scroll away, said
    // by the arrows and the fade.
    ".car-tr>*{box-sizing:border-box;flex:0 0 200px;max-width:200px;scroll-snap-align:start;}",
    ".car-tr .card{width:200px;max-width:100%;}",
    // A carousel item is a shortlist entry, not a product page. Two lines
    // of reasoning is enough to choose between three shoes; more turns
    // the strip into a wall and buries the actions below the fold.
    // padding-bottom would reveal a sliver of the clamped third line -
    // `overflow:hidden` clips at the PADDING box, not the content box.
    // Stacked, full-width actions. Side by side at 186px both labels get
    // ellipsised into "Add to …" and "View pr.", which is worse than
    // taking a second row.
    ".car-tr .acts{padding:8px 10px 10px;flex-direction:column;gap:6px;}",
    ".car-tr .btn{font-size:12.5px;padding:8px 8px;flex:0 0 auto;width:100%;}",
    // Right-edge fade: without it a scrollable strip looks like a clipped
    // one, and shoppers do not swipe what they cannot tell is swipeable.
    // Only while there is more to scroll to: over a whole last card it is a smudge.
    ".car[data-more='1']::after{content:'';position:absolute;top:0;bottom:14px;" + (dir === "rtl" ? "left" : "right") + ":0;",
    "  width:26px;pointer-events:none;background:linear-gradient(to " + (dir === "rtl" ? "left" : "right") + ",rgba(255,255,255,0),#fff);}",
    ".car-nav{display:flex;gap:6px;justify-content:flex-end;padding:0 2px;}",
    ".car-n{width:28px;height:28px;border-radius:8px;border:1px solid #e2e8f0;background:#fff;cursor:pointer;color:#475569;}",
    ".car-n:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".car[data-scroll='0'] .car-nav{display:none;}",

    // Composer
    // A one-line composer by default. It was 115px of a 640px panel -
    // more than the hero is allowed now - mostly padding around an empty
    // textarea.
    ".ft{border-top:1px solid #f0f3f7;padding:var(--s2) var(--s3);",
    "  padding-bottom:calc(var(--s2) + env(safe-area-inset-bottom));background:#fff;flex:0 0 auto;}",
    ".cmp{display:flex;align-items:flex-end;gap:var(--s2);}",
    // border-box, or min-height:38 becomes 38 + padding + border = 56 -
    // the same trap that made a "44px" header measure 57.
    ".ta{flex:1 1 auto;box-sizing:border-box;resize:none;border:1px solid #e4e9f0;border-radius:11px;padding:8px 12px;",
    "  font:inherit;font-size:16px;line-height:1.4;max-height:104px;min-height:38px;color:#0f172a;background:#fff;",
    "  transition:border-color .15s,box-shadow .15s;}",
    "@media (min-width: 561px){.ta{font-size:14px;}}",
    // `start`, not `left`: with dir="auto" the caret begins on the side
    // the shopper's language starts from, and the placeholder sits there
    // waiting for it.
    ".ta{text-align:start;}",
    ".ta::placeholder{color:#9aa7b8;text-align:start;}",
    ".ta:focus{outline:none;border-color:" + brand + ";box-shadow:0 0 0 3px " + brand + "1f;}",
    "@media (prefers-reduced-motion: reduce){.ta{transition:none}}",
    ".snd{width:38px;height:38px;flex:0 0 auto;border-radius:10px;border:0;background:" + brand + ";",
    "  color:" + onBrand + ";cursor:pointer;display:flex;align-items:center;justify-content:center;",
    "  transition:opacity .15s,transform .15s;}",
    ".snd:disabled{opacity:.35;cursor:not-allowed;}",
    ".snd:not(:disabled):active{transform:scale(.94);}",
    ".snd:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".snd svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}",
    "@media (prefers-reduced-motion: reduce){.snd{transition:none}}",
    // §8 The footer states who is answering and offers a person. Neither
    // needs height: this row is now 15px plus its gap.
    ".sub{display:flex;align-items:center;justify-content:space-between;gap:var(--s2);margin-top:var(--s1);}",
    ".lnk{background:none;border:0;padding:0;font:inherit;font-size:11.5px;color:#64748b;cursor:pointer;",
    "  text-decoration:none;border-bottom:1px solid #cbd5e1;line-height:1.25;}",
    ".lnk:hover{color:" + brandAsText(brand) + ";border-bottom-color:" + brandAsText(brand) + ";}",
    ".lnk:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".pw{font-size:10.5px;color:#a3aec0;line-height:1.25;}",
    ".banner{font-size:12.5px;padding:8px 14px;text-align:center;}",
    ".banner[data-kind='warn']{background:#fef3c7;color:#92400e;}",
    ".banner[data-kind='err']{background:#fee2e2;color:#b91c1c;}",
    ".banner[data-kind='info']{background:#f1f5f9;color:#475569;}",

    // Offline form
    ".form{display:flex;flex-direction:column;gap:10px;padding:4px 2px;}",
    ".fl{font-size:12.5px;color:#475569;}",
    ".fi{border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px;font:inherit;font-size:16px;color:#0f172a;}",
    "@media (min-width: 561px){.fi{font-size:14.5px;}}",
    ".fi:focus{outline:none;border-color:" + brand + ";box-shadow:0 0 0 3px " + brand + "22;}",
    ".cbx{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;color:#475569;}",

    ".sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;}",

    // Respect a shopper's contrast + forced-colors preferences.
    "@media (prefers-contrast: more){",
    "  .bub,.card,.sel-s,.sw-more,.ta,.fi,.sug-b{border:1px solid #0f172a;}",
    "  .hd-st,.who,.mst,.pw,.note{color:#334155;}",
    "}",
    "@media (forced-colors: active){",
    "  .panel,.card,.bub{border:1px solid CanvasText;}",
    "  .btn-p,.snd{border:1px solid ButtonText;}",
    "}",

    // ── "Continue on WhatsApp" in the GOTCHA look: a chip beside close ──
    ".wa{position:absolute;top:var(--s2);" + (dir === "rtl" ? "left" : "right") + ":calc(var(--s2) + 40px);z-index:6;",
    "  width:32px;height:32px;border-radius:50%;border:0;background:#25D366;color:#fff;cursor:pointer;",
    "  display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(15,23,42,.18);}",
    ".wa svg{width:18px;height:18px;fill:currentColor;}",
    ".wa:focus-visible{outline:2px solid #25D366;outline-offset:3px;}",
    ".att{width:38px;height:38px;flex:0 0 auto;border-radius:10px;border:1px solid #e4e9f0;background:#fff;color:#475569;cursor:pointer;display:flex;align-items:center;justify-content:center;}",
    ".att:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".att svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}",
    ".att{font-size:0;}",
    ".rty{margin:4px 2px 0;width:32px;height:32px;border-radius:50%;border:1px solid #cbd5e1;background:#fff;color:#b91c1c;cursor:pointer;display:flex;align-items:center;justify-content:center;}",
    ".rty svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;}",
    ".rty:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".drf{display:flex;align-items:center;gap:8px;margin:0 0 var(--s2);}",
    ".drf[hidden]{display:none;}",
    ".drf img{width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid #e2e8f0;}",
    ".drf button{font:inherit;font-size:12.5px;border:0;background:none;color:#475569;text-decoration:underline;cursor:pointer;padding:4px;}",
    ".img-err{margin:0 0 var(--s2);font-size:12.5px;color:#b91c1c;text-align:start;}",
    ".img-err[hidden]{display:none;}",
    ".pic{display:block;max-width:70%;max-height:240px;border-radius:14px;border:1px solid #e2e8f0;object-fit:cover;background:#f1f5f9;}",
    ".vid{display:block;width:100%;max-width:280px;max-height:320px;border-radius:14px;background:#0f172a;}",
    ".wa-other{display:inline-block;margin-top:8px;font-size:13px;}",
    ".row .pic + .bub{margin-top:4px;}",
    ".wa-ho{align-self:stretch;margin:var(--s2) 0;padding:12px;border:1px solid #e2e8f0;border-radius:12px;background:#fff;display:flex;flex-direction:column;gap:8px;font-size:13px;color:#0f172a;text-align:start;}",
    ".wa-ho .wa-acts{display:flex;gap:8px;flex-wrap:wrap;}",
    ".wa-ho .wa-acts button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;}",
    ".wa-ho .wa-acts button.go{background:#008069;border-color:#008069;color:#fff;font-weight:600;}",
    ".wa-note{align-self:center;margin:var(--s2) 0;font-size:12.5px;color:#475569;text-align:center;}",
    ".wa-note a{color:#008069;font-weight:600;}",
    ".wa-form{align-self:stretch;margin:var(--s2) 0;padding:12px;border:1px solid #e2e8f0;border-radius:12px;background:#fff;display:flex;flex-direction:column;gap:8px;font-size:13px;color:#0f172a;}",
    ".wa-form label{display:flex;flex-direction:column;gap:4px;font-weight:600;}",
    ".wa-form input{font:inherit;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;direction:ltr;text-align:start;}",
    ".wa-form .wa-consent{font-size:12px;color:#475569;margin:0;}",
    ".wa-form .wa-err{font-size:12px;color:#b91c1c;margin:0;}",
    ".wa-form .wa-acts{display:flex;gap:8px;}",
    ".wa-form .wa-acts button{font:inherit;padding:7px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;cursor:pointer;}",
    ".wa-form .wa-acts button[data-act=wa-send]{background:#008069;border-color:#008069;color:#fff;font-weight:600;}",
    ".wa-form .wa-acts button:disabled{opacity:.6;cursor:default;}",

    // ── The WhatsApp look ──
    // A green header in every view (no hero), the beige chat surface,
    // WhatsApp's bubbles, a pill composer and a round green send.
    ".panel[data-look='whatsapp'] .hero,.panel[data-look='whatsapp'] .wel-av,.panel[data-look='whatsapp'] .wel-lg,.panel[data-look='whatsapp'] .wa{display:none!important;}",
    ".panel[data-look='whatsapp'] .hd{display:flex!important;background:#008069;color:#fff;border-bottom:0;}",
    ".panel[data-look='whatsapp'] .hd-nm{color:#fff;}",
    ".panel[data-look='whatsapp'] .hd-st{color:rgba(255,255,255,.88);}",
    ".panel[data-look='whatsapp'] .hd-st .dot{display:none;}",
    ".panel[data-look='whatsapp'] .hd-av{border-radius:50%;background:#fff;}",
    ".panel[data-look='whatsapp'] .hd-mono{color:#008069;}",
    // WhatsApp opens on the greeting alone; the visitor writes their own question.
    ".panel[data-look='whatsapp'] .sug{display:none!important;}",
    ".panel[data-look='whatsapp'] .x{color:#fff;}",
    ".panel[data-look='whatsapp'] .x::before{background:transparent;}",
    ".panel[data-look='whatsapp']{--pbg:248,246,242;background:rgb(var(--pbg));}",
    ".panel[data-look='whatsapp'] .bd{background:transparent;padding-top:var(--s4)!important;}",
    ".panel[data-look='whatsapp'] .wel{padding-top:0!important;}",
    ".panel[data-look='whatsapp'] .wel-h{display:inline-block;background:#fff;color:#111b21;font-size:14.5px;font-weight:400;",
    "  padding:8px 12px;border-radius:8px;box-shadow:0 1px .5px rgba(11,20,26,.13);margin:0;}",
    ".panel[data-look='whatsapp'] .bub{border-radius:8px;box-shadow:0 1px .5px rgba(11,20,26,.13);}",
    ".panel[data-look='whatsapp'] .row[data-me='0'] .bub{background:#fff;color:#111b21;}",
    ".panel[data-look='whatsapp'] .row[data-me='1'] .bub{background:#D9FDD3;color:#111b21;}",
    ".panel[data-look='whatsapp'] .ta{border-radius:22px;border-color:transparent;background:#fff;}",
    ".panel[data-look='whatsapp'] .ft{background:transparent;}",
    ".panel[data-look='whatsapp'] .snd{border-radius:50%;background:#00a884;color:#fff;}",
    // On a desktop the WhatsApp panel hugs the conversation, as WhatsApp's own
    // web widget does, and grows (then scrolls) with it.
    "@media (min-width: 561px){.panel[data-look='whatsapp'],.panel[data-look='whatsapp'][data-view='welcome']{height:auto;min-height:0;max-height:min(640px, calc(100vh - 120px));}",
    "  .panel[data-look='whatsapp'] .bd{min-height:96px;}}",
    // The greeting is a bubble on the business's side, not a full-width title.
    ".panel[data-look='whatsapp'] .wel,.panel[data-look='whatsapp'] .wel-cp{align-items:flex-start;}",
    ".panel[data-look='whatsapp'] .wel-h{max-width:84%;}",

    // ── Design 7 ("GOTCHA Widgets on Store"): the chat widget ──
    //
    // Fixed geometry (supervisor-approved): 400 × min(680), radius 22, 96px
    // up and 22px in from the bubble's side, on #FBF8F3. The legacy editor's
    // corner radius, hero height, fade and avatar size are not read.
    "@media (min-width: 561px){",
    // 18px above the launcher's top edge and on its side line (96px and
    // 22px at the default place and size); a raised or larger launcher
    // shortens the panel.
    "  .panel[data-look='gotcha']{bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 18px);" + side + ":var(--gotcha-side, 22px);width:400px;max-width:min(400px, calc(100vw - 44px));",
    "    height:min(680px, calc(100vh - var(--gotcha-size, 56px) - 42px - var(--gotcha-bottom, 22px)));border-radius:22px;",
    "    box-shadow:0 0 0 1px rgba(43,38,34,.08),0 2px 4px rgba(43,38,34,.04),0 28px 64px -12px rgba(43,38,34,.30);}",
    "  .panel[data-look='gotcha'][data-view='welcome']{height:min(680px, calc(100vh - var(--gotcha-size, 56px) - 42px - var(--gotcha-bottom, 22px)));min-height:0;max-height:none;}",
    "}",
    ".panel[data-look='gotcha']{--pbg:253,252,250;background:rgb(var(--pbg));color:#2B2622;font:400 15px/1.5 Heebo,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;}",
    // Header (the conversation): a 38px avatar with the initial and the dot,
    // the name and who answers, then the tools.
    ".panel[data-look='gotcha'] .hd{min-height:62px;max-height:none;gap:11px;padding-block:12px;padding-inline:18px var(--tools, 56px);",
    "  border-bottom:1px solid #EEE7DC;background:rgb(var(--pbg));}",
    ".panel[data-look='gotcha'] .hd-av{position:relative;width:38px;height:38px;border-radius:50%;background:" + brand + ";color:" + inkOn(brand) + ";",
    "  display:flex;align-items:center;justify-content:center;overflow:visible;",
    "  font:500 22px/1 'Cormorant Garamond',Georgia,'Times New Roman',serif;}",
    // A logo sits on white, as on the disc: a merchant's mark is drawn for a light ground.
    ".panel[data-look='gotcha'] .hd-av[data-logo]{background:#fff;box-shadow:0 0 0 1px #EEE7DC;}",
    ".panel[data-look='gotcha'] .hd-av img{max-width:26px;max-height:26px;object-fit:contain;}",
    ".panel[data-look='gotcha'] .hd-dot{position:absolute;bottom:0;left:0;width:11px;height:11px;box-sizing:border-box;border-radius:50%;",
    "  background:#5FA578;border:2px solid rgb(var(--pbg));}",
    ".panel[data-look='gotcha'] .hd-nm{font-size:15.5px;font-weight:600;line-height:1.2;letter-spacing:-.005em;color:#2B2622;}",
    ".panel[data-look='gotcha'] .hd-st{font-size:12.5px;color:#8A7A6C;margin-top:2px;}",
    ".panel[data-look='gotcha'] .hd-st .dot{display:none;}",
    // The tools: WhatsApp, a new conversation, mute, minimise. On the cover
    // they are glass circles; in the header, quiet squares.
    ".panel[data-look='gotcha'] .tools{position:absolute;z-index:6;display:flex;gap:6px;top:15px;" + (dir === "rtl" ? "left" : "right") + ":12px;}",
    ".panel[data-look='gotcha'] .tl{position:relative;width:32px;height:32px;border-radius:9px;border:0;background:transparent;color:#5A4E45;",
    "  display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;transition:background .15s ease;}",
    ".panel[data-look='gotcha'] .tl:hover{background:#F1EAE0;}",
    ".panel[data-look='gotcha'] .tl:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".panel[data-look='gotcha'] .tl svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;}",
    ".panel[data-look='gotcha'] .tl[data-act='whatsapp'] svg{fill:#25D366;stroke:none;}",
    ".panel[data-look='gotcha'][data-view='welcome'] .tools{top:12px;}",
    ".panel[data-look='gotcha'][data-view='welcome'] .tl{width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.78);color:#2B2622;",
    "  box-shadow:0 2px 8px rgba(43,38,34,.08);}",
    ".panel[data-look='gotcha'][data-view='welcome'] .tl:hover{background:#fff;}",
    ".panel[data-look='gotcha'][data-view='welcome'] .tl[data-act='new']{display:none;}",
    ".panel[data-look='gotcha'][data-view='welcome'] .hd{display:none;}",
    // Welcome: a 168px cover dissolving into the widget, the brand's disc
    // over its edge, the name, and the opening questions as rows.
    ".panel[data-look='gotcha'][data-view='welcome'] .bd{padding:0;}",
    ".panel[data-look='gotcha'] .cv{position:relative;height:168px;flex:none;overflow:hidden;background:#F1ECE8;}",
    ".panel[data-look='gotcha'] .cv-m{display:block;width:100%;height:100%;object-fit:cover;}",
    ".panel[data-look='gotcha'] .cv-fd{position:absolute;left:0;right:0;bottom:0;height:96px;pointer-events:none;",
    "  background:linear-gradient(180deg,rgba(var(--pbg),0) 0%,rgba(var(--pbg),.85) 62%,rgb(var(--pbg)) 100%);}",
    ".panel[data-look='gotcha'] .disc{position:relative;z-index:2;width:100px;height:100px;margin:-56px auto 0;border-radius:50%;background:#fff;",
    "  box-shadow:0 0 0 1px rgba(43,38,34,.05),0 14px 34px rgba(43,38,34,.14);",
    "  display:flex;align-items:center;justify-content:center;color:#2B2622;flex:none;}",
    ".panel[data-look='gotcha'] .disc img{max-width:64px;max-height:64px;object-fit:contain;}",
    ".panel[data-look='gotcha'] .disc-wm{font:500 15px/1.15 'Cormorant Garamond',Georgia,'Times New Roman',serif;letter-spacing:.18em;",
    "  text-align:center;max-width:84px;}",
    ".panel[data-look='gotcha'] .disc-wm[data-fit='m']{font-size:13px;}",
    ".panel[data-look='gotcha'] .disc-wm[data-fit='s']{font-size:11px;letter-spacing:.12em;}",
    ".panel[data-look='gotcha'] .disc-wm[data-fit='initials']{font-size:30px;letter-spacing:.04em;}",
    // Tracking is for Latin capitals: a Hebrew or Arabic wordmark is never letter-spaced.
    ".panel[data-look='gotcha'] .disc-wm[data-script='rtl']{letter-spacing:0;}",
    ".panel[data-look='gotcha'] .disc-on{position:absolute;bottom:4px;left:4px;width:20px;height:20px;box-sizing:border-box;border-radius:50%;",
    "  background:#4FB06A;border:3px solid #fff;box-shadow:0 0 0 1px rgba(79,176,106,.35);}",
    ".panel[data-look='gotcha'] .hd-dot::after,.panel[data-look='gotcha'] .disc-on::after{content:'';position:absolute;inset:-3px;border-radius:50%;",
    "  background:rgba(80,190,100,.4);animation:gpulse 1.8s ease-out infinite;pointer-events:none;}",
    "@keyframes gpulse{0%{transform:scale(1);opacity:.9}70%{transform:scale(2.8);opacity:0}100%{transform:scale(2.8);opacity:0}}",
    ".panel[data-look='gotcha'] .disc-nm{margin-top:10px;text-align:center;font-size:13px;color:#8A7A6C;}",
    ".panel[data-look='gotcha'] .gw{display:flex;flex-direction:column;}",
    ".panel[data-look='gotcha'] .gw-in{padding:16px 20px 4px;display:flex;flex-direction:column;gap:14px;}",
    ".panel[data-look='gotcha'] .gw-in .wel-s{margin:0 auto;text-align:center;color:#8A7A6C;}",
    ".panel[data-look='gotcha'] .qs{display:flex;flex-direction:column;}",
    ".panel[data-look='gotcha'] .q{display:flex;align-items:center;gap:12px;width:100%;min-height:52px;padding:12px 0;border:0;",
    "  border-top:1px solid #ECE4D8;border-radius:0;background:none;color:#2B2622;font:inherit;font-size:14.5px;line-height:1.4;",
    "  text-align:start;cursor:pointer;transition:color .15s ease;}",
    ".panel[data-look='gotcha'] .q:first-child{border-top:0;}",
    ".panel[data-look='gotcha'] .q:hover{color:#8A5240;}",
    ".panel[data-look='gotcha'] .q:focus-visible{outline:2px solid " + brand + ";outline-offset:2px;}",
    ".panel[data-look='gotcha'] .q-t{flex:1;min-width:0;}",
    ".panel[data-look='gotcha'] .q svg{flex:none;width:16px;height:16px;fill:none;stroke:#B3A698;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;}",
    ".panel[data-look='gotcha'] .gw-in .sug-more{align-self:center;}",
    // Messages: the visitor's in the main colour; the assistant's as text.
    ".panel[data-look='gotcha'] .bd{padding:18px 20px 12px;}",
    ".panel[data-look='gotcha'] .msgs{gap:14px;}",
    ".panel[data-look='gotcha'] .row[data-me='1'] .bub{background:" + brand + ";color:" + inkOn(brand) + ";max-width:80%;padding:10px 14px;",
    "  border-radius:16px;border-end-end-radius:4px;line-height:1.5;}",
    ".panel[data-look='gotcha'] .row[data-me='0'] .bub{background:none;color:#3A322D;max-width:92%;padding:0;border-radius:0;line-height:1.65;}",
    // A bot reply here is bare text, so its skeleton is bare lines, in the look's warm greys.
    ".panel[data-look='gotcha'] .skb{background:none;padding:4px 0;}",
    ".panel[data-look='gotcha'] .skl{background-image:linear-gradient(90deg,#E8E1D7 0%,#E8E1D7 35%,#F6F2EC 50%,#E8E1D7 65%,#E8E1D7 100%);}",
    ".panel[data-look='gotcha'] .who{color:#A99C8E;}",
    /*
     * The composer (Omer, 15.12, mockup 9): no line above it; one floating
     * field 12px in from each side, a touch off the chat's ground, a 1px
     * border and a soft shadow. The photo button sits inside it at the
     * start, the round send inside it at the end (grey until there is
     * something to send). The text is 16px (no iOS zoom) and grows to four
     * lines. Focus: the main colour's border and a 3px ring.
     */
    ".panel[data-look='gotcha'] .ft{border-top:0;padding:4px 12px 6px;padding-bottom:calc(6px + env(safe-area-inset-bottom));background:rgb(var(--pbg));}",
    ".panel[data-look='gotcha'] .cmp{align-items:flex-end;gap:4px;background:#fff;border:1px solid #E6DDD0;border-radius:22px;padding:5px;",
    "  box-shadow:0 1px 2px rgba(43,38,34,.04),0 4px 14px rgba(43,38,34,.06);transition:border-color .15s,box-shadow .15s;}",
    "@media (prefers-reduced-motion: reduce){.panel[data-look='gotcha'] .cmp{transition:none}}",
    ".panel[data-look='gotcha'] .ta{border:0;background:transparent;border-radius:0;padding:6px 4px;min-height:34px;max-height:100px;line-height:22px;font-size:16px;color:#2B2622;}",
    // Where there is no photo button, the words keep off the round edge.
    ".panel[data-look='gotcha'] .ta:first-child{padding-inline-start:12px;}",
    ".panel[data-look='gotcha'] .ta::placeholder{color:#A99C8E;}",
    ".panel[data-look='gotcha'] .ta:focus{border:0;box-shadow:none;}",
    ".panel[data-look='gotcha'] .cmp:focus-within{border-color:" + brand + ";box-shadow:0 0 0 3px " + brand + "1f;}",
    ".panel[data-look='gotcha'] .att{width:34px;height:34px;border:0;border-radius:50%;background:transparent;color:#8A7E72;}",
    ".panel[data-look='gotcha'] .att:hover{background:#F4EFE8;}",
    ".panel[data-look='gotcha'] .att svg{width:19px;height:19px;stroke-width:1.9;}",
    ".panel[data-look='gotcha'] .snd{width:34px;height:34px;border-radius:50%;background:" + brand + ";color:" + inkOn(brand) + ";}",
    ".panel[data-look='gotcha'] .snd:disabled{opacity:1;background:#E3DBD0;color:#FBF8F3;}",
    ".panel[data-look='gotcha'] .snd svg{width:17px;height:17px;stroke-width:2.2;}",
    ".panel[data-look='gotcha'] .sub{justify-content:center;gap:12px;margin-top:4px;}",
    // Powered by, with our logo, linked.
    ".pwl{display:flex;align-items:center;justify-content:center;gap:6px;padding:2px 0 0;color:#A99C8E;",
    "  font-size:10.5px;line-height:1;text-decoration:none;opacity:.9;}",
    // Design 7's logo is 30px tall with padding round it; ours is cropped to
    // the mark, so the same visible size (12px, 36px → 14px) is set directly.
    ".pwl img{height:12px;width:auto;display:block;opacity:.7;}",
    ".panel[data-look='whatsapp'] .pwl{color:#667781;font-size:11px;}",
    ".panel[data-look='whatsapp'] .pwl img{height:14px;opacity:1;}",
    // Docked (design 7): the full height of the screen, flush to its side,
    // the page making room beside it.
    "@media (min-width: 900px){",
    "  .panel[data-look='gotcha'][data-docked='1']{top:0;bottom:0;" + side + ":0;width:400px;max-width:400px;height:100vh;",
    "    border-radius:0;animation:none;box-shadow:" + (side === "right" ? "-1px 0 0 #E6DDD0,-12px 0 40px rgba(43,38,34,.08)" : "1px 0 0 #E6DDD0,12px 0 40px rgba(43,38,34,.08)") + ";}",
    "  .panel[data-look='gotcha'][data-docked='1'][data-view='welcome']{height:100vh;}",
    "}",
    ".panel[data-look='gotcha'] .tl[data-act='dock'][aria-pressed='true']{background:#EDE5D9;}",
    ".panel[data-look='gotcha'][data-view='welcome'] .tl[data-act='dock'][aria-pressed='true']{background:#fff;}",
    "@media (max-width: 899px){.panel[data-look='gotcha'] .tl[data-act='dock']{display:none;}}",
    // Product cards (design 7): warm rules, the main colour's ink on its buttons.
    ".panel[data-look='gotcha'] .card{border-color:#ECE4D8;border-radius:12px;}",
    ".panel[data-look='gotcha'] .card .btn-p{border-radius:6px;}",
    ".panel[data-look='gotcha'] .btn-p{background:" + brand + ";color:" + inkOn(brand) + ";border-radius:9px;}",
    // The rule above outranks .btn-p:disabled: a disabled Add to cart was
    // the same beige as an enabled one. "Not yet" is an outline here too.
    ".panel[data-look='gotcha'] .btn-p:disabled{background:#fff;color:#A99C8E;border-color:#E3DACE;}",
    ".panel[data-look='gotcha'] .btn-s{border-color:#E3DACE;color:#2B2622;border-radius:9px;}",
    "@media (prefers-reduced-motion: reduce){.panel[data-look='gotcha'] .hd-dot::after,.panel[data-look='gotcha'] .disc-on::after{animation:none;opacity:0}.panel[data-look='gotcha'] .q,.panel[data-look='gotcha'] .tl{transition:none}}",
    // Glass (Omer, 03.12). The welcome stays opaque so the cover dissolves
    // into one solid colour; a conversation lets the page show through,
    // blurred. Last in the sheet, so it wins over both looks' own grounds.
    ".panel[data-look]:not([data-view='welcome']){background:rgba(var(--pbg),.86);border:1px solid rgba(255,255,255,.6);",
    "  -webkit-backdrop-filter:blur(28px) saturate(150%);backdrop-filter:blur(28px) saturate(150%);}",
    ".panel[data-look='gotcha']:not([data-view='welcome']) .hd,.panel[data-look]:not([data-view='welcome']) .ft{background:transparent;}",
    ".panel[data-look='gotcha']:not([data-view='welcome']) .cmp{background:rgba(255,255,255,.8);}",
    // No backdrop-filter, no glass: a see-through panel without the blur
    // puts the page's text under the conversation's.
    "@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){",
    "  .panel[data-look]:not([data-view='welcome']){background:rgb(var(--pbg));}}",
  ].join("\n"); }

  var styleNode = document.createElement("style");
  styleNode.textContent = buildCss();
  shadow.appendChild(styleNode);

  // ── Panel shell ─────────────────────────────────────────────────

  // The hero video, when one is playing. Held so it can be stopped the
  // moment it stops being visible - a muted loop running behind a closed
  // panel is battery and bandwidth a shopper never agreed to spend.
  var heroVideo = null;
  var panel = el("div", "panel");
  // Born closed, and says so in the attribute that owns visibility.
  panel.setAttribute("data-state", "closed");
  attr(panel, {
    role: "dialog",
    "aria-modal": "false",
    "aria-label": aiName("") || "Chat",
    dir: dir,
    lang: lang,
    hidden: "",
  });

  panel.setAttribute("data-look", LOOK);
  var header = el("div", "hd");
  var logo = safeUrl(appearance.logoUrl) || safeUrl(appearance.avatarUrl);
  var headerAvatar;
  if (LOOK === "gotcha") {
    // Design 7: the brand's initial on the main colour, and the dot while someone answers.
    // The logo when there is one; a dead link falls back to the initial.
    headerAvatar = el("div", "hd-av");
    attr(headerAvatar, { "aria-hidden": "true" });
    var headLogo = logoFor(widget.ux && widget.ux.welcome && widget.ux.welcome.avatarUrl);
    if (headLogo) {
      var headImg = document.createElement("img");
      headImg.alt = "";
      headImg.src = headLogo;
      headImg.onerror = function () {
        headerAvatar.removeAttribute("data-logo");
        if (headImg.parentNode) headerAvatar.replaceChild(document.createTextNode(brandInitial()), headImg);
      };
      attr(headerAvatar, { "data-logo": "1" });
      headerAvatar.appendChild(headImg);
    } else {
      headerAvatar.appendChild(document.createTextNode(brandInitial()));
    }
    if (boot.availability !== "offline") headerAvatar.appendChild(el("span", "hd-dot"));
  } else if (logo) {
    headerAvatar = document.createElement("img");
    headerAvatar.className = "hd-av";
    headerAvatar.alt = "";
    headerAvatar.src = logo;
  } else {
    // A merchant who has not uploaded a logo yet should get a monogram,
    // not a solid block of brand colour that reads as a broken image.
    headerAvatar = el("div", "hd-av hd-mono", (aiName("") || "?").charAt(0).toUpperCase());
    attr(headerAvatar, { "aria-hidden": "true" });
  }

  var headerText = el("div", "hd-tx");
  // In the WhatsApp look with a working handoff, the header says what the
  // panel does ("Chat with us / write here and we continue on WhatsApp").
  var headerName = el("div", "hd-nm", LOOK === "whatsapp" && WA_ON ? T.waTitle : aiName(""));
  var headerStatus = el("div", "hd-st");
  var statusDot = el("span", "dot");
  var statusText = el("span", null, "");
  headerStatus.appendChild(statusDot);
  headerStatus.appendChild(statusText);
  headerText.appendChild(headerName);
  headerText.appendChild(headerStatus);

  var closeBtn = el("button", "x");
  // A stable hook so tests and tooling can find THE close button rather
  // than the first button that happens to carry a label.
  attr(closeBtn, { type: "button", "aria-label": T.close, "data-act": "close" });
  closeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  header.appendChild(headerAvatar);
  header.appendChild(headerText);
  // Visitor mute. Only offered when the merchant enabled sound at all -
  // a mute button for silence a shopper already has is just clutter.
  var muteBtn = null;
  var soundsOn = !!(boot.widget && boot.widget.ux && boot.widget.ux.sounds && boot.widget.ux.sounds.enabled);
  if (soundsOn && boot.setVisitorMuted) {
    muteBtn = el("button", "mute");
    attr(muteBtn, { type: "button", "data-act": "mute" });
    paintMute();
    on(muteBtn, "click", function () {
      var next = !(boot.visitorMuted && boot.visitorMuted());
      boot.setVisitorMuted(next);
      paintMute();
    });
    header.appendChild(muteBtn);
  }

  function paintMute() {
    if (!muteBtn) return;
    var muted = boot.visitorMuted && boot.visitorMuted();
    // The label states what the button DOES, which is what a screen
    // reader user needs, not what the current state is.
    attr(muteBtn, { "aria-label": muted ? T.unmute : T.mute, "aria-pressed": muted ? "true" : "false" });
    muteBtn.innerHTML = muted
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M17 9l4 6M21 9l-4 6"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M16 9a4 4 0 0 1 0 6"/></svg>';
  }

  // Appended to the panel, not the header: in WELCOME there is no
  // header to live in, and duplicating it would mean two handlers.
  panel.appendChild(closeBtn);

  var WA_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.2 8.2 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.2.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.8 11.8 0 0 0 4.5 4c1.7.7 2.3.8 3.1.6a2.7 2.7 0 0 0 1.8-1.3 2.2 2.2 0 0 0 .2-1.3c-.1-.1-.3-.2-.5-.3z"/></svg>';
  var waBtn = null;
  if (WA_ON && LOOK === "gotcha") {
    waBtn = el("button", "wa");
    attr(waBtn, { type: "button", "aria-label": T.continueWa, title: T.continueWa, "data-act": "whatsapp" });
    waBtn.innerHTML = WA_ICON;
    on(waBtn, "click", function () { continueOnWhatsapp(""); });
    panel.appendChild(waBtn);
  }

  // Design 7's tools, in one row at the panel's top corner: WhatsApp, a new
  // conversation (where the host can start one), mute, and minimise - the
  // one close control, so `data-act="close"` still names it. Glass circles
  // over the cover, quiet squares in the header.
  var dockBtn = null;
  var newBtn = null;
  if (LOOK === "gotcha") {
    var tools = el("div", "tools");
    closeBtn.className = "tl";
    attr(closeBtn, { "aria-label": T.minimise, title: T.minimise });
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    if (waBtn) { waBtn.className = "tl"; tools.appendChild(waBtn); }
    if (typeof boot.resetConversation === "function") {
      newBtn = el("button", "tl");
      attr(newBtn, { type: "button", "aria-label": T.newChat, title: T.newChat, "data-act": "new" });
      newBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
      on(newBtn, "click", newConversation);
      tools.appendChild(newBtn);
    }
    // Docking needs a host that can step its bubble aside (the snippet), and
    // a screen wide enough to keep the page beside the panel.
    if (typeof boot.onDock === "function") {
      dockBtn = el("button", "tl");
      attr(dockBtn, { type: "button", "data-act": "dock" });
      dockBtn.innerHTML = side === "right"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>';
      on(dockBtn, "click", function () { setDocked(!S.docked); });
      tools.appendChild(dockBtn);
      paintDock();
    }
    if (muteBtn) { muteBtn.className = "tl"; tools.appendChild(muteBtn); }
    tools.appendChild(closeBtn);
    panel.appendChild(tools);
    // The header keeps its text clear of them.
    panel.style.setProperty("--tools", tools.children.length * 38 + 12 + "px");
  }

  /**
   * Design 7's docking: the panel takes the full height of the screen on
   * its side and the page makes room for it - a padding on <html>, restored
   * to exactly what it was. Undone by Minimise, Escape, and a screen too
   * narrow to keep the page beside it.
   */
  var pagePad = null;
  var padSide = side === "right" ? "paddingRight" : "paddingLeft";
  function wideEnough() {
    try { return window.matchMedia("(min-width: 900px)").matches; } catch (e) { return false; }
  }
  function paintDock() {
    if (!dockBtn) return;
    var label = S.docked ? T.undock : T.dock;
    attr(dockBtn, { "aria-label": label, title: label, "aria-pressed": S.docked ? "true" : "false" });
  }
  function setDocked(docked) {
    docked = !!docked && wideEnough();
    if (docked === !!S.docked) return;
    S.docked = docked;
    var root = document.documentElement;
    if (docked) {
      pagePad = { value: root.style[padSide], transition: root.style.transition };
      root.style.transition = "padding .32s ease";
      root.style[padSide] = "400px";
      panel.setAttribute("data-docked", "1");
    } else {
      panel.removeAttribute("data-docked");
      if (pagePad) {
        root.style[padSide] = pagePad.value;
        var before = pagePad.transition;
        setTimeout(function () { root.style.transition = before; }, 400);
      }
      pagePad = null;
    }
    paintDock();
    if (typeof boot.onDock === "function") boot.onDock(docked);
  }
  window.addEventListener("resize", function () {
    if (S.docked && !wideEnough()) setDocked(false);
  });

  var banner = el("div", "banner");
  banner.hidden = true;

  var body = el("div", "bd");
  attr(body, { tabindex: "0", role: "log", "aria-live": "polite", "aria-relevant": "additions" });

  var footer = el("div", "ft");
  var composer = el("form", "cmp");
  var textarea = document.createElement("textarea");
  textarea.className = "ta";
  // The ONE place `dir="auto"` is the right answer rather than a guess:
  // the input has no history to reason from, first-strong is exactly the
  // rule a typist expects, and it re-evaluates as they type. Empty, it
  // inherits the panel, so the placeholder sits where the shopper is
  // about to start typing.
  attr(textarea, {
    rows: "1",
    dir: "auto",
    placeholder: LOOK === "whatsapp" ? T.waPlaceholder : T.placeholder,
    "aria-label": LOOK === "whatsapp" ? T.waPlaceholder : T.placeholder,
    maxlength: "2000",
  });
  var sendBtn = el("button", "snd");
  attr(sendBtn, { type: "submit", "aria-label": T.send, disabled: "" });
  sendBtn.innerHTML =
    dir === "rtl"
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4M10 6l-6 6 6 6"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16M14 6l6 6-6 6"/></svg>';
  var attachBtn = null;
  var fileInput = null;
  var draftBox = el("div", "drf");
  draftBox.hidden = true;
  var imgErr = el("p", "img-err");
  attr(imgErr, { role: "alert" });
  imgErr.hidden = true;
  if (IMG) {
    fileInput = document.createElement("input");
    // `image/*` and no `capture` (Omer, 02.12): iOS and Android then offer the
    // camera or the photos. The server's own types are checked on choosing.
    attr(fileInput, { type: "file", accept: "image/*", hidden: "", tabindex: "-1", "aria-hidden": "true" });
    attachBtn = el("button", "att");
    attr(attachBtn, { type: "button", "aria-label": T.imgAttach, title: T.imgAttach, "data-act": "attach" });
    attachBtn.innerHTML = LOOK === "whatsapp"
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/></svg>';
    on(attachBtn, "click", function () { fileInput.value = ""; fileInput.click(); });
    on(fileInput, "change", function () { chooseImage(fileInput.files && fileInput.files[0]); });
    composer.appendChild(fileInput);
    composer.appendChild(attachBtn);
  }
  composer.appendChild(textarea);
  composer.appendChild(sendBtn);

  var subRow = el("div", "sub");
  var humanBtn = el("button", "lnk", T.talkToHuman);
  attr(humanBtn, { type: "button" });
  if (!features.humanHandoff) humanBtn.hidden = true;
  // Design 7: "Powered by" and our logo, linked - in both looks.
  var poweredBy = document.createElement("a");
  poweredBy.className = "pwl";
  // The words in the widget's language, then our logo (Supervisor, 15.12: never English in a Hebrew widget).
  attr(poweredBy, { href: "https://gotcha.co.il", target: "_blank", rel: "noopener", dir: dir, "aria-label": T.poweredBy });
  poweredBy.appendChild(el("span", null, T.poweredByLead));
  var poweredLogo = document.createElement("img");
  poweredLogo.src = ASSETS + "/widget/gotcha-line-dark.png";
  poweredLogo.alt = "";
  poweredBy.appendChild(poweredLogo);
  if (!appearance.showPoweredBy) poweredBy.hidden = true;
  subRow.appendChild(humanBtn);
  subRow.appendChild(poweredBy);

  footer.appendChild(draftBox);
  footer.appendChild(imgErr);
  footer.appendChild(composer);
  footer.appendChild(subRow);

  panel.appendChild(header);
  panel.appendChild(banner);
  panel.appendChild(body);
  panel.appendChild(footer);
  shadow.appendChild(panel);

  els = { panel: panel, body: body, footer: footer, textarea: textarea, sendBtn: sendBtn };

  // ── The visitor's language (W10) ───────────────────────────────
  //
  // The widget starts in the page's language. The first reply that says the
  // conversation is in another one (the message answer's `locale`) switches
  // the chrome to it - strings, direction, labels - once, and asks for the
  // merchant's texts in it (/texts: only the ones written in another
  // language; the assistant's name is never translated).
  var langSwitched = false;

  function relabel() {
    var typeLabel = LOOK === "whatsapp" ? T.waPlaceholder : T.placeholder;
    attr(textarea, { placeholder: typeLabel, "aria-label": typeLabel });
    attr(sendBtn, { "aria-label": T.send });
    sendBtn.innerHTML =
      dir === "rtl"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4M10 6l-6 6 6 6"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16M14 6l6 6-6 6"/></svg>';
    humanBtn.textContent = T.talkToHuman;
    attr(poweredBy, { "aria-label": T.poweredBy });
    if (LOOK === "gotcha") attr(closeBtn, { "aria-label": T.minimise, title: T.minimise });
    else attr(closeBtn, { "aria-label": T.close });
    if (waBtn) attr(waBtn, { "aria-label": T.continueWa, title: T.continueWa });
    if (newBtn) attr(newBtn, { "aria-label": T.newChat, title: T.newChat });
    if (LOOK === "whatsapp" && WA_ON) headerName.textContent = T.waTitle;
    paintDock();
    paintMute();
  }

  function overlayTexts(texts) {
    if (!texts || typeof texts !== "object") return;
    var W = (widget.ux && widget.ux.welcome) || null;
    Object.keys(texts).forEach(function (key) {
      var value = texts[key];
      if (typeof value !== "string" || !value.trim()) return;
      if (key === "welcome.title") {
        if (W) W.title = value;
        welcome.headline = value;
      } else if (key === "welcome.subtitle") {
        if (W) W.subtitle = value;
        welcome.subline = value;
      } else if (key === "offline.message") {
        if (widget.offline) widget.offline.message = value;
      } else {
        var m = /^welcome\.suggestedQuestions\.(\d+)$/.exec(key);
        if (!m) return;
        var i = Number(m[1]);
        if (W && W.suggestedQuestions && i < W.suggestedQuestions.length) {
          W.suggestedQuestions = W.suggestedQuestions.slice();
          W.suggestedQuestions[i] = value;
        }
        if (welcome.suggestedQuestions && i < welcome.suggestedQuestions.length) {
          welcome.suggestedQuestions = welcome.suggestedQuestions.slice();
          welcome.suggestedQuestions[i] = value;
        }
      }
    });
  }

  function switchLanguage(next) {
    if (langSwitched || (next !== "he" && next !== "en") || next === lang) return;
    langSwitched = true;
    lang = next;
    T = STRINGS[lang] || STRINGS.en;
    dir = BIDI.resolveMessageDirection({ override: dirOverride, conversationLocale: lang, widgetLocale: null }).direction;
    attr(panel, { dir: dir, lang: lang });
    styleNode.textContent = buildCss();
    relabel();
    render();
    api("/texts", { locale: lang })
      .then(function (res) {
        overlayTexts(res && res.data && res.data.texts);
        render();
      })
      .catch(function () {});
  }

  // ── Networking ──────────────────────────────────────────────────

  function token() {
    return store.get("session");
  }

  // The channel's API base, supplied by whichever bootstrap loaded us.
  // This is the ONLY thing in the bundle that was ever Shopify-specific:
  // with commerce features off it is a general-purpose chat widget, and
  // the website widget serves the same experience from the same file
  // rather than a second implementation that drifts.
  var API_BASE = boot.apiPath || "/api/shopify-chat";

  function api(path, payload) {
    return boot.post(API_BASE + path, payload || {}, token());
  }

  function apiGet(path) {
    // Routed through the bootstrap when it offers a reader, so a channel
    // whose API is shaped differently can adapt in ONE place instead of
    // this bundle learning about every channel.
    if (typeof boot.get === "function") return boot.get(API_BASE + path, token());
    return fetch(API + API_BASE + path, {
      headers: { "X-Visitor-Token": token() || "" },
      credentials: "omit",
      mode: "cors",
    }).then(function (res) {
      return res.json().then(function (json) {
        if (!res.ok) {
          var err = new Error(json.error || "request_failed");
          err.status = res.status;
          throw err;
        }
        return json;
      });
    });
  }

  function track(name, extra) {
    var e = { name: name };
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    e.pageType = boot.context.pageType || null;
    api("/events", { events: [e] }).catch(function () {});
  }

  // ── Realtime ────────────────────────────────────────────────────
  //
  // socket.io when we can get it, adaptive polling when we cannot. The
  // fallback exists because a shopper on a locked-down network should
  // still get their answer, just a few seconds later.

  var ioPromise = null;
  function loadIO() {
    if (window.io) return Promise.resolve(window.io);
    if (ioPromise) return ioPromise;
    ioPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      // Our files are UTF-8; a page still in windows-1255 would read them as that without this.
      s.charset = "utf-8";
      s.src = ASSETS + "/widget/vendor/socket.io.min.js";
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = function () {
        window.io ? resolve(window.io) : reject(new Error("io_missing"));
      };
      s.onerror = function () { reject(new Error("io_failed")); };
      document.head.appendChild(s);
    });
    return ioPromise;
  }

  function connectRealtime() {
    if (!S.conversationId) return;
    if (socket && socket.connected) return;
    setConnection("connecting");
    loadIO()
      .then(function (io) {
        socket = io(API, {
          path: "/socket.io",
          transports: ["websocket", "polling"],
          // A host whose visitors prove themselves differently (the code
          // snippet's session token) says how; the storefront's signed token
          // otherwise.
          auth: typeof boot.socketAuth === "function" ? boot.socketAuth() : { visitorToken: token(), conversationId: S.conversationId },
          reconnectionDelay: 800,
          reconnectionDelayMax: 8000,
          // Bounded on purpose. On a network that blocks websockets the
          // default is an endless retry loop running alongside the HTTP
          // fallback: twice the traffic, on a page we promised not to
          // slow down. Give up and let polling carry the conversation.
          reconnectionAttempts: 6,
        });
        socket.on("connect", function () {
          setConnection("live");
          stopPolling();
          // A socket that reconnects after a gap has missed messages.
          // Catching up on connect is what makes "reconnect restores the
          // conversation" true rather than aspirational.
          catchUp();
        });
        socket.on("visitor:message", function (payload) {
          if (!payload || payload.conversationId !== S.conversationId) return;
          // The only genuinely live delivery path, and so the only one
          // allowed to make a sound.
          ingest(typeof boot.normalize === "function" ? boot.normalize([payload.message]) : [payload.message], true);
        });
        socket.on("visitor:phase", function (payload) {
          if (!payload || payload.conversationId !== S.conversationId) return;
          if (applyPhase(payload)) render();
        });
        socket.on("visitor:conversation", function (payload) {
          if (!payload || payload.conversationId !== S.conversationId) return;
          if (payload.isHandedOver) markHandedOver();
          setAiReplies(payload.aiReplies);
          if (payload.status === "CLOSED") S.ended = true;
          render();
        });
        socket.on("disconnect", function () {
          setConnection("reconnecting");
          startPolling(6000);
        });
        socket.on("connect_error", function () {
          setConnection("polling");
          startPolling(5000);
        });
        socket.io.on("reconnect_failed", function () {
          // Stop trying entirely; polling is now the transport.
          try { socket.close(); } catch (e) {}
          socket = null;
          setConnection("polling");
          startPolling(5000);
        });
      })
      .catch(function () {
        setConnection("polling");
        startPolling(5000);
      });
  }

  function setConnection(next) {
    if (S.connection === next) return;
    S.connection = next;
    renderBanner();
  }

  function startPolling(intervalMs) {
    stopPolling();
    pollTimer = setInterval(catchUp, intervalMs);
  }
  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  // Handed to a person (the server said so, or the visitor's own "talk to a
  // person"): the bot is no longer writing, so nothing says it is. There is no
  // signal yet for a person typing, so nothing is drawn for one either.
  function markHandedOver() {
    S.handedOver = true;
    S.awaitingReply = false;
  }

  // The server's word on whether a bot answers; only a boolean counts (absent =
  // as before). Returns true when it changed what is drawn.
  function setAiReplies(value) {
    if (typeof value !== "boolean" || value === S.aiReplies) return false;
    S.aiReplies = value;
    if (!value && S.awaitingReply) { S.awaitingReply = false; return true; }
    return false;
  }

  // The dots, with an end: whatever the server misses, "typing" never outlives
  // TYPING_CAP_MS without a reply.
  var TYPING_CAP_MS = 90000;
  var AI_GRACE_REREAD_MS = 17000;
  var typingTimer = null;
  function startAwaiting() {
    S.awaitingReply = true;
    if (typingTimer) clearTimeout(typingTimer);
    typingTimer = setTimeout(function () {
      typingTimer = null;
      if (S.awaitingReply) { S.awaitingReply = false; render(); }
    }, TYPING_CAP_MS);
  }

  /*
   * ★ WHAT THE BOT IS DOING (Omer, 15.12; Backend's visitor:phase). One frame
   *   { turnId, phase, seq, at } per step of a running turn; "done" ends it
   *   (it can land just before or after the reply). An older seq of the same
   *   turn is dropped; a frame for a turn whose reply already landed changes
   *   nothing. With no frame for PHASE_STALE_MS the line says only "on it".
   */
  var PHASE_STALE_MS = 25000;
  var phaseTimer = null;
  var closedTurn = null;
  function endPhase() {
    if (S.botPhase) closedTurn = S.botPhase.turnId;
    S.botPhase = null;
    S.botSearched = false;
    if (phaseTimer) { clearTimeout(phaseTimer); phaseTimer = null; }
  }
  /** Returns true when it changed what is drawn. */
  function applyPhase(frame) {
    if (frame === null) {
      // The poll's word that no turn runs: whatever was showing is over.
      if (!S.botPhase) return false;
      endPhase();
      return true;
    }
    if (!frame || typeof frame !== "object" || typeof frame.phase !== "string" || frame.turnId == null) return false;
    if (S.handedOver || S.aiReplies === false || S.ended) return false;
    var seq = typeof frame.seq === "number" ? frame.seq : 0;
    if (S.botPhase && S.botPhase.turnId === frame.turnId && seq <= S.botPhase.seq) return false;
    if (frame.phase === "done") {
      if (!S.botPhase || S.botPhase.turnId !== frame.turnId) return false;
      endPhase();
      return true;
    }
    if (frame.turnId === closedTurn) return false;
    if (!S.botPhase || S.botPhase.turnId !== frame.turnId) S.botSearched = false;
    S.botPhase = { turnId: frame.turnId, phase: frame.phase, seq: seq };
    if (frame.phase === "searching_products") S.botSearched = true;
    // A turn running is a reply on its way (a reload in the middle of one, too); each frame restarts the 90s cap.
    startAwaiting();
    if (phaseTimer) clearTimeout(phaseTimer);
    phaseTimer = setTimeout(function () {
      phaseTimer = null;
      if (S.botPhase) { S.botPhase = { turnId: S.botPhase.turnId, phase: "working", seq: S.botPhase.seq }; render(); }
    }, PHASE_STALE_MS);
    return true;
  }

  function catchUp() {
    if (!token()) return Promise.resolve();
    var q = S.lastCursor ? "?after=" + encodeURIComponent(S.lastCursor) : "";
    return apiGet("/messages" + q)
      .then(function (res) {
        var data = res.data || {};
        if (data.conversationId) {
          S.conversationId = data.conversationId;
          store.set("conversation", data.conversationId);
        }
        // A poll that finds the conversation with a person stops the dots even
        // when it brings no new message (ingest renders only for new ones).
        if (data.isHandedOver && (!S.handedOver || S.awaitingReply)) { markHandedOver(); render(); }
        if (setAiReplies(data.aiReplies)) render();
        // The same phase as the socket's, for a visitor the socket cannot reach (Backend feat/visitor-phase-1215):
        // data.phase here; a response whose data is a bare list carries it beside it.
        var polled = Object.prototype.hasOwnProperty.call(data, "phase") ? data.phase : res.phase;
        if (polled !== undefined && applyPhase(polled)) render();
        if (data.status === "CLOSED") S.ended = true;
        ingest(data.messages || []);
      })
      .catch(function (err) {
        if (err && err.status === 429) {
          S.rateLimited = true;
          renderBanner();
        }
      });
  }

  /**
   * Fold server messages into local state.
   *
   * Dedupes on id, and resolves optimistic sends: when the shopper's own
   * message comes back from the server, the local placeholder is removed
   * rather than leaving the message on screen twice.
   */
  /**
   * @param live  true when these messages just arrived, false when they
   *              are history being replayed. Only the former may make a
   *              sound - a shopper reopening a chat must not hear a
   *              burst of chimes for messages they already read.
   */
  function ingest(incoming, live) {
    if (!incoming || !incoming.length) return;
    var known = {};
    S.messages.forEach(function (m) { known[m.id] = true; });
    var added = 0;
    incoming.forEach(function (m) {
      if (!m || known[m.id]) return;
      known[m.id] = true;
      if (m.direction === "INBOUND") {
        var idx = -1;
        for (var i = 0; i < S.pending.length; i++) {
          var pi = S.pending[i];
          // A text's row is its words. An image's is an image message with the
          // same caption: the echo carries the server's own signed link
          // (/api/media/s/..., Backend 02.12), never the /upload url, so the
          // url alone would leave the row waiting for ever beside its message.
          var sameWords = pi.body.trim() === String(m.body || "").trim();
          var isImage = !!m.mediaUrl || String(m.messageType || "").toLowerCase() === "image";
          if (pi.file ? pi.mediaUrl && isImage && (pi.mediaUrl === m.mediaUrl || sameWords) : !isImage && sameWords) { idx = i; break; }
        }
        if (idx >= 0) S.pending.splice(idx, 1);
      } else {
        // The reply the skeleton stood for fades in over it, once.
        if (S.awaitingReply) (S.fadeIn = S.fadeIn || {})[m.id] = true;
        S.awaitingReply = false;
        endPhase();
        if (!S.opened) S.unread++;
        if (live && boot.playSound) {
          // A human reply and an assistant reply are different events to
          // a shopper, so they are different sounds.
          var human = m.author && m.author.type === "AGENT";
          boot.playSound(human ? "incoming_human" : "incoming_ai", { fromHistory: false });
        }
      }
      S.messages.push(m);
      S.lastCursor = m.createdAt;
      added++;
    });
    if (!added) return;
    S.messages.sort(function (a, b) {
      return new Date(a.createdAt) - new Date(b.createdAt);
    });
    if (!S.opened && boot.setUnread) boot.setUnread(S.unread);
    render();
  }

  // ── Rendering ───────────────────────────────────────────────────

  function renderStatus() {
    var offline = boot.availability === "offline";
    statusDot.setAttribute("data-off", offline ? "1" : "0");
    statusText.textContent =
      LOOK === "whatsapp" && WA_ON ? T.waSub
        : offline ? T.offline
        // While a turn runs the line in the chat says what the bot is doing; the header
        // keeps its own subtitle, never "typing" beside it (Supervisor, demo2 15.12).
        : LOOK === "gotcha" ? T.replies
        : T.online;
  }

  function renderBanner() {
    var kind = null;
    var text = "";
    if (S.rateLimited) { kind = "warn"; text = T.rateLimited; }
    else if (S.ended) { kind = "info"; text = T.ended; }
    else if (S.error) { kind = "err"; text = S.error; }
    else if (S.connection === "reconnecting") { kind = "warn"; text = T.reconnecting; }
    else if (S.handedOver && !hasAgentMessage()) { kind = "info"; text = T.waitingAgent; }

    if (!kind) { banner.hidden = true; return; }
    banner.hidden = false;
    banner.setAttribute("data-kind", kind);
    // `S.error` can be a server sentence in the shopper's language while
    // the rest of these are widget strings, so the banner resolves rather
    // than assumes.
    setDirectedText(banner, text);
  }

  function hasAgentMessage() {
    return S.messages.some(function (m) { return m.authorKind === "agent"; });
  }

  function render() {
    renderStatus();
    renderBanner();

    // A handoff ends the welcome screen: the WhatsApp link belongs in the chat.
    var inWelcome = !S.messages.length && !S.pending.length && S.phase === "welcome" && !S.waLink && !S.waForm;
    setPanelView(inWelcome ? "welcome" : "conversation");

    if (S.phase === "offline_form") { setPanelView("conversation"); renderOfflineForm(); return; }
    if (inWelcome) { renderWelcome(); return; }
    // Leaving the welcome state: the hero is gone from the DOM the moment
    // the message list replaces it, so release the video handle too
    // rather than leaving a detached element decoding in the background.
    pauseHero();
    heroVideo = null;
    renderMessages();
  }

  /**
   * The rich welcome hero: image, GIF or muted looping video, fading into
   * the chat surface with the brand avatar overlapping its bottom edge.
   *
   * Every branch here degrades to "no hero" rather than to a broken
   * frame. A merchant who pastes a URL that 404s, or a browser that
   * refuses autoplay, must still get a usable chat.
   */
  function renderHero(parent) {
    var h = (boot.widget && boot.widget.ux && boot.widget.ux.hero) || null;
    if (!h || h.mediaType === "none" || !h.mediaUrl) return null;
    var url = safeUrl(h.mediaUrl);
    if (!url) return null;

    var mobile = window.matchMedia("(max-width: 560px)").matches;
    var configured = mobile ? h.mobileHeight : h.height;

    // The merchant's height is a PREFERENCE; the panel has the last word.
    // Mirrors resolveHeroHeight() in @chatcenter/shared - the widget ships
    // without a bundler and cannot import it, so the rule is duplicated
    // deliberately and tested on both sides.
    // The panel's MAXIMUM height, not its current one. In the welcome view
    // the panel sizes to its content, so measuring it here would be
    // circular - and before first paint it measures zero.
    var panelH = mobile ? window.innerHeight : Math.min(640, window.innerHeight - 120);
    var reserved = mobile ? 264 : 288;
    var height = Math.min(configured, Math.max(0, panelH - reserved), Math.floor(panelH * (mobile ? 0.22 : 0.25)));
    // Below ~72px a hero reads as a stripe. Drop it rather than show it badly.
    if (height < 72) return null;

    var hero = el("div", "hero");
    hero.style.height = height + "px";
    if (h.cornerRadius) hero.style.borderRadius = h.cornerRadius + "px";

    var media;
    if (h.mediaType === "video") {
      media = document.createElement("video");
      // Muted + playsinline are the only combination browsers will
      // autoplay. Audio never autoplays, on any platform, by design.
      media.muted = true;
      media.defaultMuted = true;
      media.setAttribute("muted", "");
      media.setAttribute("playsinline", "");
      media.playsInline = true;
      media.loop = !!h.videoLoop;
      media.preload = "none";
      var poster = safeUrl(h.posterUrl);
      if (poster) media.poster = poster;
      media.src = url;
      // A shopper who asked their OS for less motion gets the poster.
      var still = reducedMotion() || !h.videoAutoplay;
      if (!still) {
        var p = media.play();
        if (p && p.catch) p.catch(function () { /* autoplay refused: poster stands in */ });
      }
      heroVideo = media;
    } else {
      media = document.createElement("img");
      media.src = url;
      media.alt = "";
      media.loading = "lazy";
      media.decoding = "async";
    }
    media.className = "hero-m";
    media.style.height = "100%";
    media.style.objectFit = h.objectFit || "cover";
    media.style.objectPosition = h.focalPoint || "50% 50%";
    // A dead URL leaves no trace: the frame collapses instead of showing
    // a broken-image glyph at the top of the chat.
    media.onerror = function () {
      try { hero.remove(); } catch (e) { if (hero.parentNode) hero.parentNode.removeChild(hero); }
    };
    hero.appendChild(media);

    if (h.overlayStrength > 0) {
      var ov = el("div", "hero-ov");
      ov.style.background = "rgba(0,0,0," + (h.overlayStrength / 100) + ")";
      hero.appendChild(ov);
    }
    if (h.fadeStrength > 0) {
      var fd = el("div", "hero-fd");
      var bg = h.backgroundColor || "#ffffff";
      fd.style.height = Math.round(height * (h.fadeStrength / 100)) + "px";
      fd.style.background = "linear-gradient(to bottom, " + hexToRgba(bg, 0) + ", " + bg + ")";
      hero.appendChild(fd);
    }
    parent.appendChild(hero);
    return h;
  }

  /** #rrggbb -> rgba(), so a gradient can start fully transparent. */
  function hexToRgba(hex, alpha) {
    var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ""));
    if (!m) return "rgba(255,255,255," + alpha + ")";
    return "rgba(" + parseInt(m[1], 16) + "," + parseInt(m[2], 16) + "," + parseInt(m[3], 16) + "," + alpha + ")";
  }

  function reducedMotion() {
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; }
  }

  /**
   * Design 7's welcome: a 168px cover (the merchant's image, or the plain
   * cover colour) dissolving into the widget over 96px, the brand's disc
   * over its edge with the green dot, the assistant's name, and the opening
   * questions as rows. No title: the questions are the opening.
   */
  function renderWelcomeG() {
    footer.hidden = false;
    var W = (boot.widget && boot.widget.ux && boot.widget.ux.welcome) || null;
    var wrap = el("div", "gw");
    var cover = el("div", "cv");
    var h = (boot.widget && boot.widget.ux && boot.widget.ux.hero) || null;
    var url = h && h.mediaType !== "none" ? safeUrl(h.mediaUrl) : null;
    if (url) {
      var media;
      if (h.mediaType === "video") {
        media = document.createElement("video");
        media.muted = true;
        media.defaultMuted = true;
        media.setAttribute("muted", "");
        media.setAttribute("playsinline", "");
        media.playsInline = true;
        media.loop = h.videoLoop !== false;
        media.preload = "none";
        var poster = safeUrl(h.posterUrl);
        if (poster) media.poster = poster;
        media.src = url;
        if (!reducedMotion() && h.videoAutoplay !== false) {
          var playing = media.play();
          if (playing && playing.catch) playing.catch(function () {});
        }
        heroVideo = media;
      } else {
        media = document.createElement("img");
        media.alt = "";
        media.decoding = "async";
        media.src = url;
      }
      media.className = "cv-m";
      if (h.focalPoint) media.style.objectPosition = h.focalPoint;
      // A dead link leaves the plain cover, never a broken-image glyph.
      media.onerror = function () { if (media.parentNode) media.parentNode.removeChild(media); };
      cover.appendChild(media);
    }
    cover.appendChild(el("div", "cv-fd"));
    wrap.appendChild(cover);
    setPanelHero(true);

    var disc = el("div", "disc");
    attr(disc, { "aria-hidden": "true" });
    var wordmark = function () {
      var mark = brandWordmark();
      var longest = Math.max.apply(null, [0].concat(mark.split(/\s+/).map(function (w) { return Array.from(w).length; })));
      var fit = longest <= 5 ? "l" : longest <= 6 ? "m" : longest <= 7 ? "s" : "initials";
      var text = fit === "initials" ? brandInitial() : mark;
      var span = el("span", "disc-wm", text);
      attr(span, { dir: "auto", "data-fit": fit });
      if (/[\u0590-\u05FF\u0600-\u06FF]/.test(text)) attr(span, { "data-script": "rtl" });
      return span;
    };
    var logoUrl = logoFor(W && W.avatarUrl);
    if (logoUrl) {
      var img = document.createElement("img");
      img.alt = "";
      img.src = logoUrl;
      img.onerror = function () { if (img.parentNode) disc.replaceChild(wordmark(), img); };
      disc.appendChild(img);
    } else {
      disc.appendChild(wordmark());
    }
    if (boot.availability !== "offline") disc.appendChild(el("span", "disc-on"));
    wrap.appendChild(disc);
    if (aiName("")) wrap.appendChild(directedEl("div", "disc-nm", aiName("")));

    var inner = el("div", "gw-in");
    if (boot.availability === "offline" && widget.offline && widget.offline.message) {
      inner.appendChild(directedEl("p", "wel-s", widget.offline.message));
    }
    var questions = (W && W.suggestedQuestions && W.suggestedQuestions.length ? W.suggestedQuestions : welcome.suggestedQuestions) || [];
    questions = questions.filter(function (q) { return String(q || "").trim(); });
    if (questions.length) {
      var list = el("div", "qs sug");
      attr(list, { role: "group", "aria-label": T.startConversation });
      var VISIBLE = 3;
      var hidden = [];
      var arrow = dir === "rtl"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5"/><path d="m11 6-6 6 6 6"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';
      questions.forEach(function (q, i) {
        var b = el("button", "q sug-b");
        attr(b, { type: "button" });
        b.appendChild(directedEl("span", "q-t", q));
        b.insertAdjacentHTML("beforeend", arrow);
        on(b, "click", function () {
          track("suggested_question_clicked");
          submit(q);
        });
        if (i >= VISIBLE) {
          b.hidden = true;
          hidden.push(b);
        }
        list.appendChild(b);
      });
      inner.appendChild(list);
      if (hidden.length) {
        var more = el("button", "sug-more", T.showMore.replace("{n}", String(hidden.length)));
        attr(more, { type: "button", "aria-expanded": "false" });
        on(more, "click", function () {
          hidden.forEach(function (b) { b.hidden = false; });
          more.remove();
          if (hidden[0].scrollIntoView) hidden[0].scrollIntoView({ block: "nearest" });
        });
        inner.appendChild(more);
      }
    }
    if (boot.availability === "offline" && widget.offline && widget.offline.behavior === "form") {
      var toForm = el("button", "btn btn-p", T.submit);
      attr(toForm, { type: "button" });
      on(toForm, "click", function () { S.phase = "offline_form"; render(); });
      inner.appendChild(toForm);
      footer.hidden = true;
    }
    wrap.appendChild(inner);
    clear(body).appendChild(wrap);
  }

  function renderWelcome() {
    if (LOOK === "gotcha") { renderWelcomeG(); return; }
    footer.hidden = false;
    var wrap = el("div", "wel");
    // Canonical source. `welcome` (the legacy block) is still read by the
    // server-side migration, but by the time it reaches here there is
    // exactly one place to look.
    var W = (boot.widget && boot.widget.ux && boot.widget.ux.welcome) || null;
    var hero = renderHero(wrap);
    setPanelHero(!!hero);

    // With a hero the avatar overlaps its bottom edge; without one the
    // original logo treatment is unchanged.
    var avatarUrl = safeUrl(W && W.avatarUrl) || safeUrl(appearance.logoUrl);
    if (hero && avatarUrl) {
      var av = document.createElement("img");
      av.className = "wel-av";
      av.src = avatarUrl;
      av.alt = "";
      var avSize = (W && W.avatarSize) || 56;
      av.style.width = avSize + "px";
      av.style.height = avSize + "px";
      av.style.marginTop = "-" + ((W && W.avatarOverlap) || 30) + "px";
      av.style.marginLeft = "auto";
      av.style.marginRight = "auto";
      av.onerror = function () { av.style.display = "none"; };
      wrap.appendChild(av);
    }

    var logoUrl = hero ? null : safeUrl(appearance.logoUrl);
    if (logoUrl) {
      var img = document.createElement("img");
      img.className = "wel-lg";
      img.src = logoUrl;
      img.alt = "";
      wrap.appendChild(img);
    }
    var title = (W && W.title) || welcome.headline || "";
    var subtitle = (W && W.subtitle) || welcome.subline || "";
    // Grouped: a title and its subtitle are one thought, and should not be
    // separated by the same gap that separates them from the questions.
    var copy = el("div", "wel-cp");
    copy.appendChild(directedEl("h2", "wel-h", title));
    if (subtitle) copy.appendChild(directedEl("p", "wel-s", subtitle));
    wrap.appendChild(copy);
    if (!W || W.textAlign !== "start") {
      wrap.style.textAlign = "center";
      wrap.setAttribute("data-align", "center");
    }

    if (boot.availability === "offline" && widget.offline && widget.offline.message) {
      wrap.appendChild(directedEl("p", "wel-s", widget.offline.message));
    }

    var questions = (W && W.suggestedQuestions && W.suggestedQuestions.length ? W.suggestedQuestions : welcome.suggestedQuestions) || [];
    if (questions.length) {
      var list = el("div", "sug");
      attr(list, { role: "group", "aria-label": T.startConversation });
      // Three is what a shopper reads; a fourth and fifth are a list they
      // skip. The rest stay one tap away rather than costing everyone the
      // height.
      var VISIBLE = 3;
      var hidden = [];
      questions.forEach(function (q, i) {
        // A merchant may write suggestions in a language other than the
        // widget's; each chip reads in its own.
        var b = directedEl("button", "sug-b", q);
        attr(b, { type: "button" });
        on(b, "click", function () {
          track("suggested_question_clicked");
          submit(q);
        });
        if (i >= VISIBLE) {
          b.hidden = true;
          hidden.push(b);
        }
        list.appendChild(b);
      });
      if (hidden.length) {
        var more = el("button", "sug-more", T.showMore.replace("{n}", String(hidden.length)));
        attr(more, { type: "button", "aria-expanded": "false" });
        on(more, "click", function () {
          hidden.forEach(function (b) { b.hidden = false; });
          more.remove();
          // The newly revealed questions are below the fold by definition,
          // so say so by moving to them rather than leaving the shopper to
          // wonder whether anything happened.
          hidden[0].scrollIntoView({ block: "nearest" });
        });
        list.appendChild(more);
      }
      wrap.appendChild(list);
    }

    if (boot.availability === "offline" && widget.offline && widget.offline.behavior === "form") {
      var toForm = el("button", "btn btn-p", T.submit);
      attr(toForm, { type: "button" });
      on(toForm, "click", function () { S.phase = "offline_form"; render(); });
      wrap.appendChild(toForm);
      footer.hidden = true;
    }

    clear(body).appendChild(wrap);
  }

  function renderMessages() {
    footer.hidden = false;
    var list = el("div", "msgs");

    // Only label the first message of a run. Repeating the assistant's
    // name above every consecutive bubble reads like three different
    // people talking.
    var previousAuthor = null;
    S.messages.forEach(function (m) {
      list.appendChild(messageRow(m, m.author === previousAuthor));
      previousAuthor = m.author;
    });
    var chips = quickRepliesRow();
    if (chips) list.appendChild(chips);
    S.pending.forEach(function (p) { list.appendChild(pendingRow(p)); });
    // After a handoff: the link stays in the chat (a blocked window, or a
    // visitor who closed WhatsApp and wants it back).
    if (S.waLink) list.appendChild(waNote(S.waLink));
    if (S.waForm) list.appendChild(S.waForm.sent ? waSentNote() : waForm());
    // ★★ Handed over, and the account continues on WhatsApp: said in the
    // chat, one tap away (Omer, 02.12). Gone once the link or form is out.
    else if (!S.waLink && WA_ON && LOOK === "gotcha" && S.handedOver && !S.ended) list.appendChild(waHandoverCard());
    // The nudge after a few turns, once, until answered; never after a hand-over.
    else if (!S.waLink && WA_NUDGE && !S.handedOver && !S.nudgeOff && !S.ended && visitorTurns() >= WA_NUDGE) list.appendChild(waNudgeCard());

    if (S.awaitingReply && !S.ended) {
      var typing = el("div", "row");
      // The dots stand in for a reply that has not arrived, so they take
      // the direction the conversation is being held in.
      attr(typing, { "data-me": "0", dir: dir });
      // Where the reply will land, shaped like it (Omer, 15.12). The line under it speaks for it.
      var t = el("div", "skb");
      attr(t, { "aria-hidden": "true" });
      t.appendChild(el("i", "skl"));
      t.appendChild(el("i", "skl"));
      typing.appendChild(t);
      list.appendChild(typing);
      // Looking for products: two card shapes where the cards will land; never for an order question.
      if (S.botSearched) {
        var cardsRow = el("div", "row skc-row");
        attr(cardsRow, { "data-me": "0", dir: dir, "aria-hidden": "true" });
        for (var sc = 0; sc < 2; sc++) {
          var skc = el("div", "skc");
          skc.appendChild(el("i", "skl skc-im"));
          skc.appendChild(el("i", "skl skc-ti"));
          skc.appendChild(el("i", "skl skc-bt"));
          cardsRow.appendChild(skc);
        }
        list.appendChild(cardsRow);
      }
      // ★ The line sits where the dots were, the last row (Omer, 15.12), and says what the bot is doing.
      var known = S.botPhase && Object.prototype.hasOwnProperty.call(T.phase, S.botPhase.phase) ? S.botPhase.phase : "working";
      var line = el("div", "row onit");
      attr(line, { "data-me": "0", dir: dir, role: "status", "aria-live": "polite", "data-phase": known });
      line.appendChild(el("span", "onit-t", T.phase[known]));
      list.appendChild(line);
    }

    clear(body).appendChild(list);
    scrollToEnd();
  }

  /**
   * ★★ Quick replies (Omer, 03.12; Backend's contract): a bot message may
   * carry `quickReplies: string[]`. Its chips show under the LATEST message
   * only, and only while the visitor has sent nothing after it; a tap sends
   * the chip's words as the visitor's own message, and the chips are gone
   * (its pending row, then its echo, is "sent something after it").
   * The welcome questions' look (.sug-b). Whatever else arrives draws nothing.
   */
  var MAX_QUICK_REPLIES = 6;
  var MAX_QUICK_REPLY_CHARS = 40;
  function quickRepliesOf(m) {
    if (!m || m.direction !== "OUTBOUND") return [];
    // Backend stores them in the message's metadata and surfaces them beside it.
    var raw = Array.isArray(m.quickReplies) ? m.quickReplies
      : m.metadata && Array.isArray(m.metadata.quickReplies) ? m.metadata.quickReplies : null;
    if (!raw) return [];
    var out = [];
    raw.forEach(function (q) {
      if (typeof q !== "string") return;
      var t = q.trim();
      if (t && t.length <= MAX_QUICK_REPLY_CHARS && out.length < MAX_QUICK_REPLIES) out.push(t);
    });
    return out;
  }

  function quickRepliesRow() {
    if (S.ended || S.pending.length || !S.messages.length) return null;
    // The server writes one reply as its text and then its cards, two
    // messages (seen on dev, 03.12): the chips ride on the text, so a card
    // message after it must not hide them. Anything else after it does.
    var i = S.messages.length - 1;
    while (i > 0 && isCardMessage(S.messages[i])) i--;
    var options = quickRepliesOf(S.messages[i]);
    if (!options.length) return null;
    var row = el("div", "qr");
    attr(row, { dir: dir });
    options.forEach(function (q) {
      // Each chip reads in its own language, as the welcome questions do.
      var b = directedEl("button", "sug-b qr-b", q);
      attr(b, { type: "button" });
      on(b, "click", function () {
        track("quick_reply_clicked");
        submit(q);
      });
      row.appendChild(b);
    });
    return row;
  }

  /** A bot message that is only product cards (a reply's carousel). */
  function isCardMessage(m) {
    return !!(m && m.direction === "OUTBOUND" && m.commerce && m.commerce.products && m.commerce.products.length);
  }

  function messageRow(m, sameAuthorAsPrevious) {
    var row = el("div", "row");
    attr(row, { "data-me": m.direction === "INBOUND" ? "1" : "0" });
    if (S.fadeIn && S.fadeIn[m.id]) {
      attr(row, { "data-in": "1" });
      delete S.fadeIn[m.id];
    }

    if (m.direction === "OUTBOUND" && m.author && !sameAuthorAsPrevious) {
      // An agent called "דנה" and one called "Dana" belong on opposite
      // sides of their own label.
      // A person's own name as sent; the AI's through aiName (never "Store Assistant").
      var who = m.authorKind === "agent" ? String(m.author) : aiName(m.author);
      if (who) row.appendChild(directedEl("div", "who", who));
    }
    if (m.commerce && m.commerce.products && m.commerce.products.length) {
      row.appendChild(
        m.commerce.products.length > 1
          ? carousel(m.commerce, m.id)
          : productCard(m.commerce.products[0], m.commerce.addToCartEnabled, false, m.id),
      );
      // Re-renders are frequent (every new message repaints the list);
      // the impression is the message, not the paint.
      if (!shownProducts[m.id]) {
        shownProducts[m.id] = true;
        track("product_shown", { productId: m.commerce.products[0].productId });
      }
      return row;
    }
    // `m.locale` is the server's own statement about this message's
    // language when it has one (a translated or generated reply knows);
    // otherwise the text decides.
    // Links are said in a few words, the visitor's own as well as a reply's
    // (Omer, 29.11): a link a visitor pasted opens too, safely.
    var pic = imageOf(m);
    if (pic) row.appendChild(picture(pic));
    var vid = videoOf(m);
    if (vid) row.appendChild(movie(vid));
    if (m.body) row.appendChild(linkedEl("div", "bub", m.body, m.locale));
    return row;
  }

  /**
   * A message's image: its mediaUrl when it is an image, https or this
   * server's own path only (`safeUrl`), never a data: or javascript: link.
   */
  function imageOf(m) {
    if (!m || !m.mediaUrl) return null;
    var kind = String(m.messageType || "").toLowerCase();
    if (kind && kind !== "image" && kind !== "sticker") return null;
    return mediaUrlOf(m);
  }

  /** A video message's url, by the same rules as an image's (02.12). */
  function videoOf(m) {
    if (!m || !m.mediaUrl) return null;
    if (String(m.messageType || "").toLowerCase() !== "video") return null;
    return mediaUrlOf(m);
  }

  function mediaUrlOf(m) {
    // Relative paths are the server's own (its stored uploads), read from its origin.
    var url = null;
    try { url = new URL(m.mediaUrl, API || window.location.origin); } catch (e) { url = null; }
    if (!url) return null;
    var own = false;
    try { own = url.origin === new URL(API).origin; } catch (e) { own = false; }
    return url.protocol === "https:" || own ? url.toString() : null;
  }

  /**
   * A video plays where it is, only when tapped: controls, inline on iOS
   * (never full screen by itself), only its first frame and length fetched
   * until then, never autoplay and never muted-autoplay.
   */
  function movie(url) {
    var v = document.createElement("video");
    v.className = "vid";
    attr(v, { src: url, controls: "", playsinline: "", "webkit-playsinline": "", preload: "metadata", "aria-label": T.vidAlt });
    v.autoplay = false;
    return v;
  }

  function picture(url) {
    var img = document.createElement("img");
    img.className = "pic";
    attr(img, { src: url, alt: T.imgAlt, loading: "lazy", referrerpolicy: "no-referrer" });
    return img;
  }

  function visitorTurns() {
    var n = S.pending.length;
    S.messages.forEach(function (m) { if (m.direction === "INBOUND") n++; });
    return n;
  }

  function waHandoverCard() {
    var card = el("div", "wa-ho");
    attr(card, { dir: dir, "data-act": "wa-handover" });
    card.appendChild(el("div", "", T.waHandoverLine));
    var acts = el("div", "wa-acts");
    var go = el("button", "go", T.waHandoverBtn);
    attr(go, { type: "button", "data-act": "wa-handover-go" });
    on(go, "click", function () { track("whatsapp_handover_tap"); continueOnWhatsapp("", "handover"); });
    acts.appendChild(go);
    card.appendChild(acts);
    return card;
  }

  function waNudgeCard() {
    var card = el("div", "wa-ho");
    attr(card, { dir: dir, "data-act": "wa-nudge" });
    card.appendChild(el("div", "", T.waNudgeLine));
    var acts = el("div", "wa-acts");
    var go = el("button", "go", T.waNudgeGo);
    attr(go, { type: "button", "data-act": "wa-nudge-go" });
    on(go, "click", function () { S.nudgeOff = true; track("whatsapp_nudge_tap"); continueOnWhatsapp(""); });
    var no = el("button", "", T.waNudgeNo);
    attr(no, { type: "button", "data-act": "wa-nudge-no" });
    on(no, "click", function () { S.nudgeOff = true; track("whatsapp_nudge_dismissed"); render(); });
    acts.appendChild(go);
    acts.appendChild(no);
    card.appendChild(acts);
    return card;
  }

  function pendingRow(p) {
    var row = el("div", "row");
    attr(row, { "data-me": "1" });
    if (p.preview) row.appendChild(picture(p.preview));
    if (p.body) row.appendChild(directedEl("div", "bub", p.body));
    // The status line is widget chrome, so it follows the widget.
    if (p.failed && p.file && !p.error) {
      // A failed image: one retry icon, named, and no sentence (Omer, 02.12).
      var again = el("button", "rty");
      attr(again, { type: "button", "aria-label": T.imgRetry, title: T.imgRetry, "data-act": "retry-image" });
      again.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4"/></svg>';
      on(again, "click", function () { p.failed = false; render(); deliver(p); });
      row.appendChild(again);
      return row;
    }
    var status = p.failed ? p.error || T.failed : p.file && !p.mediaUrl ? T.imgSending : "· · ·";
    row.appendChild(attr(el("div", "mst", status), { dir: dir }));
    // A refusal the server will repeat (too big, not an image) is said, not retried.
    if (p.failed && p.error) return row;
    if (p.failed) {
      var retry = el("button", "lnk", T.retry);
      attr(retry, { type: "button" });
      on(retry, "click", function () {
        p.failed = false;
        render();
        deliver(p);
      });
      row.appendChild(retry);
    }
    return row;
  }

  // ── Product card ────────────────────────────────────────────────

  /**
   * What the shopper has to choose, in words: size, colour, both, or an
   * option, from the store's own option names (WooCommerce attributes,
   * Shopify options), in any of the languages a store names them in.
   */
  function optionWords(product) {
    var names = product.optionNames || [];
    var size = names.some(function (n) { return /size|מידה|גודל|taille|talla|größe|grösse/i.test(String(n)); });
    var colour = names.some(function (n) { return /colou?r|צבע|couleur|farbe/i.test(String(n)); });
    return {
      open: size ? T.openSize : colour ? T.openColour : T.openOption,
      pick: size && colour ? T.pickSizeColour : size ? T.pickSize : colour ? T.pickColour : T.pickOption,
    };
  }

  /**
   * @param compact  Rendered inside a carousel. A shortlist entry is a
   *   choice between products, not a configurator: the variant picker
   *   and quantity stepper are dropped, and Add to Cart only appears
   *   when a variant is already resolved. Anything else belongs on the
   *   single card the shopper lands on after choosing.
   */
  function productCard(product, addToCartAllowed, compact, messageId) {
    var card = el("div", "card");
    // The card is CHROME. Its layout follows the widget, not the message
    // it happens to sit under, so an English-titled product inside a
    // Hebrew reply does not flip the image, the buttons and the stepper
    // to the other side mid-conversation. Only the text inside it -
    // title, reason - resolves per string.
    attr(card, { dir: dir });
    // ★ A carousel card that needs a choice opens its own options in place
    // (Omer, 2026-10-25: a variable product showed no way to buy at all).
    var grid = optionGrid(product);
    /*
     * ★ KEPT BY MESSAGE AND PRODUCT (dev rig 09.12): every new message rebuilds
     *   the list, and a successful add is followed by the server's cross-sell
     *   message - the rebuilt card started from scratch: no "added", the picks
     *   and quantity gone. The state outlives the card; `repaint` always
     *   points at the card on screen, so an add that finishes after a rebuild
     *   paints the live card, not the one it started on.
     */
    var stateKey = messageId != null ? String(messageId) + ":" + String(product.productId) : null;
    var kept = stateKey ? cardStates[stateKey] : null;
    var vState = kept || {
      // A carousel card that opened its options stays open.
      expanded: false,
      variantId: initialVariant(product),
      // One value per option row while the card is a grid; null until the shopper (or the server's choice) picks.
      picks: null,
      quantity: 1,
      busy: false,
      done: false,
      error: null,
    };
    if (stateKey && !kept) cardStates[stateKey] = vState;
    vState.repaint = function () { paint(); };
    if (grid && !vState.picks) {
      var seeded = findVariant(product, vState.variantId);
      var named = !seeded ? namedOptions(product, grid) : null;
      vState.picks = grid.columns.map(function (col, i) { return seeded ? seeded.options[i] : named ? named[i] : null; });
      // Every row named and the variant exists: it is the choice, as a selectedVariantId would be.
      if (named) {
        var whole = matchPicks(product, vState.picks);
        if (whole && whole.available) vState.variantId = whole.variantId;
      }
    }
    // The chosen colour's picture leads (Omer, 09.12), when the store sends one per variant.
    function pictureUrl(variant) {
      var own = variant ? httpsImage(variant.imageUrl) : null;
      if (own) return own;
      if (grid && grid.colour !== -1 && vState.picks[grid.colour] != null) {
        var ci = grid.colour;
        for (var i = 0; i < product.variants.length; i++) {
          var v = product.variants[i];
          var url = v.options[ci] === vState.picks[ci] ? httpsImage(v.imageUrl) : null;
          if (url) return url;
        }
      }
      return safeUrl(product.imageUrl);
    }

    function paint() {
      clear(card);
      var compactNow = compact && !vState.expanded;
      var variant = findVariant(product, vState.variantId);

      var top = el("div", "card-top");
      /*
       * ★ THE CARD (Omer, 15.12): the picture on top, square, as large as the
       *   card; one row under it, the title on one line and the price at the
       *   other end; one button. The picture is the way to the product page.
       *   Its corners carry the discount and "sold out" (no line of their own).
       */
      var href = safeUrl(product.productUrl);
      // The picture's box holds the link, its corner badges and the "similar" button side by side:
      // a button inside a link is neither (it breaks the tap and what a screen reader hears).
      var media = el("div", "card-mw");
      function productLink(className, label) {
        var a = el(href ? "a" : "div", className);
        if (href) {
          attr(a, { href: href, target: "_top", rel: "noopener" });
          if (label) attr(a, { "aria-label": label });
          on(a, "click", function () { track("product_clicked", { productId: product.productId }); });
        }
        return a;
      }
      var pic = productLink("card-lk", product.title + " - " + T.viewProduct);
      media.appendChild(pic);
      top.appendChild(media);
      var imgUrl = pictureUrl(variant);
      if (imgUrl) {
        var img = document.createElement("img");
        img.className = "card-im";
        img.src = imgUrl;
        img.alt = "";
        // Attributes, not properties: a browser that does not implement
        // the `loading` IDL still honours the attribute, and it is what
        // a merchant's own auditing tools will look for.
        img.setAttribute("loading", "lazy");
        img.setAttribute("decoding", "async");
        on(img, "error", function () {
          // A badge needs its corner: a broken picture leaves the plain tile.
          if (img.parentNode) img.parentNode.replaceChild(el("div", "card-im"), img);
        });
        pic.appendChild(img);
      } else {
        pic.appendChild(el("div", "card-im"));
      }

      var info = el("div", "card-in");
      // A product title is the merchant's, in whatever language they sell
      // in - never assumed to match the shopper's.
      var titleLink = productLink("card-ti", null);
      setDirectedText(titleLink, product.title);
      // The full title on hover, where one line cuts it.
      attr(titleLink, { title: product.title });
      info.appendChild(titleLink);

      // Prices, discounts and the row that holds them are LTR whatever
      // language surrounds them: "₪120.00" reversed is not a price, and a
      // "-25%" whose minus sign has migrated is a price rise.
      var priceRow = el("div", "card-pr");
      attr(priceRow, { dir: "ltr" });
      // A chosen variant with its own price is the whole truth (Backend 720e84cd7): its own strike or none,
      // never the product's - a product's "was" over a variant that is not on sale is a false sale.
      var ownPrice = !!(variant && variant.price != null);
      var price = ownPrice ? variant.price : product.price;
      var wasPrice = ownPrice
        ? variant.compareAtPrice
        : variant && variant.compareAtPrice != null
          ? variant.compareAtPrice
          : product.compareAtPrice;
      // A store that prices at render time whose page could not be read: no
      // number (it may be the full price during a sale), a link to the site's.
      if (product.priceOnSite === true && price == null) {
        var siteHref = safeUrl(product.productUrl);
        var onSite = el(siteHref ? "a" : "span", "pr-site", T.priceOnSite);
        if (siteHref) attr(onSite, { href: siteHref, target: "_blank", rel: "noopener" });
        attr(priceRow, { dir: "auto" });
        priceRow.appendChild(onSite);
      } else if (product.priceFrom === true && !(variant && variant.price != null)) {
        /*
         * ★ "FROM" (card task, 2026-12-09): a variable product whose variations
         *   differ in price comes with the lowest and priceFrom. The word and
         *   the price are one group in the shopper's direction ("החל מ־ ₪80"
         *   reads right to left, "From $80" left to right), inside the LTR row
         *   that keeps the price beside its struck-through original. Once a
         *   variant is chosen its own price is exact, and the word goes.
         */
        var fromGroup = el("span", "pr-from-g");
        attr(fromGroup, { dir: lang === "he" ? "rtl" : "ltr" });
        fromGroup.appendChild(el("span", "pr-from", T.priceFrom));
        fromGroup.appendChild(ltrAtom("pr", money(price, product.currency)));
        priceRow.appendChild(fromGroup);
      } else {
        priceRow.appendChild(ltrAtom("pr", money(price, product.currency)));
      }
      if (price != null && wasPrice && Number(wasPrice) > Number(price)) {
        priceRow.appendChild(ltrAtom("pr-was", money(wasPrice, product.currency)));
        var off = discountPercent(price, wasPrice);
        if (off) media.appendChild(el("span", "card-off", T.discount.replace("{n}", String(off))));
      }
      info.appendChild(priceRow);

      var purchasable = variant ? variant.available : product.available;
      if (!purchasable) media.appendChild(el("span", "tag tag-out card-tag", T.soldOut));
      else if (product.published === false) media.appendChild(el("span", "tag tag-dr card-tag", T.notPublished));

      top.appendChild(info);
      card.appendChild(top);

      // Variant picker. A product with real options never gets an
      // arbitrary variant chosen for the shopper - Add to Cart stays
      // disabled until they pick one that actually exists. Anything with
      // more than one variant gets the picker.
      //
      // It used to also require named options, and `optionNames` drops
      // the option Shopify calls "Title". A product whose only option is
      // named Title but whose values are real ("Small", "Large") showed
      // no picker at all, and if the variant it opened on could not be
      // bought, Add to Cart sat there disabled with nothing on the card
      // that could ever enable it. The variant titles are always present,
      // so there is always something to label the chips with.
      var needsChoice = product.variants.length > 1;
      // Nothing chosen yet on a card that sells: the chips are the way in, and say so.
      var mustPick = needsChoice && !variant && addToCartAllowed && features.addToCart;
      if (needsChoice && !compactNow && grid) {
        /*
         * ★ ONE ROW PER OPTION (Omer, 2026-12-09): 4 colours x 7 sizes drew 28
         *   chips. Each row picks one value; the values together are the
         *   variant. A value no in-stock variant has, with the other rows'
         *   picks, is struck and off. Colour values with a hex are dots, the
         *   chosen one named after the row's label.
         */
        var gOpts = el("div", "opts");
        attr(gOpts, { "data-grid": "1" });
        if (mustPick) attr(gOpts, { "data-need": "1" });
        // The dots first, then the selects, then the button (Omer's card, 15.12): a store that lists
        // its size attribute before its colour (Pandora 1425 on demo2) drew the select above the dots.
        var order = grid.columns.map(function (c, k) { return k; });
        order.sort(function (a, b) { return (grid.columns[b].colour ? 1 : 0) - (grid.columns[a].colour ? 1 : 0) || a - b; });
        order.forEach(function (i) {
          var col = grid.columns[i];
          var row = el("div", "og");
          function pick(value) {
            vState.picks[i] = value;
            var match = matchPicks(product, vState.picks);
            vState.variantId = match ? match.variantId : null;
            vState.error = null;
            vState.done = false;
            if (match) track("variant_selected", { productId: product.productId });
            paint();
          }
          // No label line over the dots (Omer, 15.12): the ring on the chosen one, its tooltip and label say it.
          if (col.colour) {
            row.appendChild(swatchRow(col.name, col.values.map(function (value) {
              return { value: value, hex: col.hex[value] || null, open: valueOpen(product, vState.picks, i, value) };
            }), vState.picks[i], pick, vState.allColours, function () { vState.allColours = true; paint(); }));
          } else {
            row.appendChild(optionSelect(col.name, SIZE_NAME.test(col.name) ? T.openSize : col.name, col.values.map(function (value) {
              return { value: value, text: value, open: valueOpen(product, vState.picks, i, value) };
            }), vState.picks[i], pick));
          }
          gOpts.appendChild(row);
        });
        card.appendChild(gOpts);
      } else if (needsChoice && !compactNow) {
        var opts = el("div", "opts");
        if (mustPick) attr(opts, { "data-need": "1" });
        var words = optionWords(product);
        var oneName = (product.optionNames || []).length === 1 ? String(product.optionNames[0]) : "";
        function pickVariant(variantId) {
          vState.variantId = variantId;
          vState.error = null;
          vState.done = false;
          track("variant_selected", { productId: product.productId });
          paint();
        }
        if (oneName && COLOUR_NAME.test(oneName)) {
          opts.appendChild(swatchRow(oneName, product.variants.map(function (v) {
            var hex = v.swatch && typeof v.swatch.hex === "string" ? v.swatch.hex.trim() : "";
            return { value: v.variantId, text: v.title, hex: HEX_VALUE.test(hex) ? hex : null, open: v.available };
          }), vState.variantId, pickVariant, vState.allColours, function () { vState.allColours = true; paint(); }));
        } else {
          // Its first line says what to choose: one option by name ("בחירת מידה"); a list of combinations, all of them ("בחרו מידה וצבע").
          var several = (product.optionNames || []).length > 1;
          opts.appendChild(optionSelect(oneName || words.pick, several ? words.pick : words.open, product.variants.map(function (v) {
            return { value: v.variantId, text: v.title, open: v.available };
          }), vState.variantId, pickVariant));
        }
        card.appendChild(opts);
      }

      var canAdd =
        addToCartAllowed &&
        features.addToCart &&
        !!variant &&
        variant.available &&
        !variant.requiresSellingPlan &&
        product.published !== false;

      // No stepper (Omer, 15.12: the choices, then the button): one goes in; the store's cart changes how many.
      vState.quantity = 1;

      var acts = el("div", "acts");
      // In a carousel, only offer Add to Cart when there is genuinely
      // nothing left to choose. Otherwise the button would either lie or
      // pick a size for the shopper.
      // And never a button that cannot work (Smoovee 2026-11-08, 4057: a
      // variable product whose card had no variants and available:false
      // showed Add to Cart, and it failed): it is offered when this variant
      // can be bought now, or when the picker above holds one that can.
      var anyBuyable = (product.variants || []).some(function (v) { return v.available && !v.requiresSellingPlan; });
      var offerAdd = addToCartAllowed && features.addToCart && (canAdd || (!compactNow && needsChoice && anyBuyable));
      if (!offerAdd && compactNow && needsChoice && addToCartAllowed && features.addToCart && anyBuyable && product.published !== false) {
        var choose = el("button", "btn btn-p", optionWords(product).open);
        attr(choose, { type: "button", "data-act": "choose-options" });
        on(choose, "click", function () {
          vState.expanded = true;
          paint();
        });
        acts.appendChild(choose);
      }
      if (offerAdd) {
        var add = el("button", "btn btn-p", vState.busy ? T.adding : T.addToCart);
        attr(add, { type: "button" });
        add.disabled = !canAdd || vState.busy;
        on(add, "click", function () { addToCart(product, vState, function () { vState.repaint(); }); });
        acts.appendChild(add);
      }
      // One button: when nothing here can add it, the way to its page is the button.
      if (!acts.firstChild) {
        var view = el("a", "btn btn-p", T.viewProduct);
        if (href) {
          attr(view, { href: href, target: "_top", rel: "noopener" });
          on(view, "click", function () { track("product_clicked", { productId: product.productId }); });
        }
        acts.appendChild(view);
      }
      card.appendChild(acts);

      // ★★ "Similar items" (Omer, 03.12): the server finds them and posts them
      // into the conversation as a carousel. ★ Since 15.12 a round button on
      // the picture's bottom-left, in every direction (the badges are on top).
      if (offerSimilar(product)) {
        // Kept by product, not by card: every new message repaints the list
        // with new cards, and a search under way must still read as one.
        var sim = similarState(product);
        var simBtn = el("button", "card-sim");
        // After a failure the same button asks again, and says so to a screen reader.
        var simLabel = sim.error || T.similarItems;
        attr(simBtn, { type: "button", "data-act": sim.error ? "similar-retry" : "similar", "aria-label": simLabel, title: simLabel });
        simBtn.innerHTML = SIMILAR_ICON;
        if (sim.busy) attr(simBtn, { "aria-busy": "true" });
        simBtn.disabled = sim.busy;
        on(simBtn, "click", function () { findSimilar(product); });
        media.appendChild(simBtn);
        // A failure says what went wrong under the card; the button asks again.
        if (sim.error) card.appendChild(directedEl("div", "sim-err", sim.error));
      }

      if (vState.done) {
        var ok = el("div", "cart-ok");
        ok.appendChild(el("span", null, "✓ " + T.added));
        card.appendChild(ok);
        var after = el("div", "acts");
        // Only where the cart page is known: the storefront's, or the one a
        // web chat host names (gotcha-site.js: a WooCommerce store's /cart/).
        if (vState.cartPage) {
          var cart = el("a", "btn btn-s", T.viewCart);
          attr(cart, { href: vState.cartPage, target: "_top" });
          after.appendChild(cart);
        }
        var keep = el("button", "btn btn-s", T.keepShopping);
        attr(keep, { type: "button" });
        on(keep, "click", function () { vState.done = false; paint(); });
        after.appendChild(keep);
        card.appendChild(after);
      }
      // The shopper-safe sentence the server sends is in the shopper's
      // language, not the widget's.
      if (vState.error) card.appendChild(directedEl("div", "cart-err", vState.error));
    }

    paint();
    return card;
  }

  /**
   * The variant the card opens on.
   *
   * The server resolves one for us, but it resolves the FIRST variant,
   * which is not always a purchasable one. Opening on a sold-out variant
   * left Add to Cart disabled on a product that was in stock in every
   * other size, and in a carousel - where there is no picker - it removed
   * the button entirely. So: keep the server's choice when it can
   * actually be bought, and only fall back when there is genuinely
   * nothing being chosen on the shopper's behalf.
   */
  /*
   * ★ WHAT THE SHOPPER ALREADY SAID (Supervisor, demo2 15.12): "בזהב? במידה
   *   17", the bot confirmed both, and the card opened with nothing chosen.
   *   `selectedVariantId` names a whole variant; `selectedOptions`
   *   ({ "צבע": "זהב" }, any subset of the rows) names what was said even when
   *   it is not a whole one. A name or value the card does not have is
   *   dropped, never guessed: null per row, or null when nothing matched.
   */
  function namedOptions(product, grid) {
    var so = product.selectedOptions;
    if (!so || typeof so !== "object" || Array.isArray(so)) return null;
    var byName = {};
    Object.keys(so).forEach(function (k) { if (typeof so[k] === "string") byName[String(k).trim().toLowerCase()] = so[k].trim(); });
    var any = false;
    var picks = grid.columns.map(function (col) {
      var v = byName[String(col.name).trim().toLowerCase()];
      if (v == null || col.values.indexOf(v) === -1) return null;
      any = true;
      return v;
    });
    return any ? picks : null;
  }

  function initialVariant(product) {
    var chosen = product.selectedVariantId ? findVariant(product, product.selectedVariantId) : null;
    if (chosen && chosen.available && !chosen.requiresSellingPlan) return chosen.variantId;
    var auto = autoVariant(product);
    if (auto) return auto;
    // Nothing purchasable to fall back to. Keep the server's variant so
    // the card still shows its price and its "sold out" tag rather than
    // going blank.
    return chosen ? chosen.variantId : null;
  }

  function autoVariant(product) {
    var variants = product.variants || [];
    if (!variants.length) return null;
    // One variant: nothing to choose, so it IS the choice.
    if (variants.length === 1) return variants[0].variantId;
    // Real options mean real decisions (size, colour). Picking one of
    // those for the shopper is how somebody ends up with the wrong size,
    // so we never do it - the picker below is their way in.
    if ((product.optionNames || []).length > 0) return null;
    // Several variants and no options to choose between them. There is
    // no decision to take away from anyone; prefer one that can be
    // bought.
    for (var i = 0; i < variants.length; i++) {
      if (variants[i].available && !variants[i].requiresSellingPlan) return variants[i].variantId;
    }
    return null;
  }

  /**
   * ★★ Similar items (Omer, 03.12; Backend's contract): POST
   * {base}/products/similar {productId}. With matches the server appends a
   * product message (today's `commerce` shape), pushes it on the socket and
   * answers { data: { message } }; it is folded in here too, so it shows at
   * once whichever arrives first. Nothing similar ({ message: null }), or a
   * product the store's index does not hold: the button goes for that
   * product. Offered only when the server says the route exists
   * (`features.similarItems`), so an older server never shows it.
   */
  var similar = {}; // productId -> { busy, error, none }
  var cardStates = {}; // messageId:productId -> the card's picks, quantity and add state
  var similarOff = false;
  function similarState(product) {
    var key = String(product.productId);
    return similar[key] || (similar[key] = { busy: false, error: null, none: false });
  }
  function offerSimilar(product) {
    return features.similarItems === true && features.productMessaging !== false && !similarOff &&
      !!product && product.productId != null && !similarState(product).none;
  }

  function findSimilar(product) {
    var sim = similarState(product);
    // No "already looking" check here: the render below swaps the card for
    // one whose button is disabled, so a second tap has nothing to land on.
    sim.busy = true;
    sim.error = null;
    track("similar_items_clicked", { productId: product.productId });
    // The dots: the store is looking, the way it does before a reply.
    // Ours to clear only if we started them: a reply already awaited keeps its dots.
    var dots = !S.awaitingReply;
    if (dots) startAwaiting();
    render();
    api("/products/similar", { productId: product.productId })
      .then(function (res) {
        var d = (res && res.data) || {};
        sim.busy = false;
        if (dots) S.awaitingReply = false;
        if (d.message && d.message.id) {
          ingest(typeof boot.normalize === "function" ? boot.normalize([d.message]) : [d.message], true);
        } else {
          sim.none = true;
        }
        render();
      })
      .catch(function (err) {
        sim.busy = false;
        if (dots) S.awaitingReply = false;
        var body = err && err.body;
        var code = body && (typeof body.error === "string" ? body.error : body.error && body.error.code);
        if (err && err.status === 429) {
          S.rateLimited = true;
        } else if (code === "product_not_found" || code === "invalid_product") {
          // Nothing to find from this one, now or on a second try.
          sim.none = true;
        } else if (code === "product_messaging_disabled") {
          // The merchant turned product cards off since this page opened:
          // no card offers it again (Backend eb76810da's 403).
          similarOff = true;
        } else {
          sim.error = T.similarFailed;
        }
        render();
      });
  }

  /**
   * The discount on a card's corner (Omer, 03.12): whole percent, rounded
   * down, and none under MIN_DISCOUNT - "2% off" is noise, not a sale.
   * The epsilon keeps 120 of 150 at 20, not the float's 19.999.
   */
  var MIN_DISCOUNT = 5;
  function discountPercent(price, wasPrice) {
    var now = Number(price);
    var was = Number(wasPrice);
    if (!isFinite(now) || !isFinite(was) || was <= 0 || now < 0 || now >= was) return 0;
    var off = Math.floor(((was - now) / was) * 100 + 1e-9);
    return off >= MIN_DISCOUNT ? off : 0;
  }

  var COLOUR_NAME = /colou?r|צבע|couleur|farbe/i;
  var SIZE_NAME = /size|מידה|גודל|taille|talla|größe|grösse/i;
  // Only a plain hex is ever drawn, and only as a style value (never markup).
  var HEX_VALUE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

  /**
   * One row of round colour dots that scrolls sideways, in the widget's
   * direction. A value with no colour the card can draw is a small word in
   * the same row. A value nothing in stock has is struck and off.
   * entries: [{ value, text?, hex, open }]; text is the shown name (value when absent).
   */
  var SWATCHES_SHOWN = 4;
  // A magnifier with a small spark: "find more like this" (Omer, 15.12). Fixed markup, nothing from the server.
  var SIMILAR_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="M15 15l4.5 4.5"/><path class="spk" d="M18.5 3.2l.7 1.6 1.6.7-1.6.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7z"/></svg>';
  function swatchRow(name, entries, chosen, onPick, all, onMore) {
    var rowEl = el("div", "sws");
    attr(rowEl, { role: "group", "aria-label": name });
    /*
     * ★ FOUR, THEN "+N" (Omer, 15.12): one dot that opens the whole row in
     *   place. Never "+1" (the dot it hides takes the same room), and never
     *   with the chosen colour behind it.
     */
    var chosenAt = -1;
    entries.forEach(function (e, k) { if (e.value === chosen) chosenAt = k; });
    var shown = entries;
    if (!all && entries.length > SWATCHES_SHOWN + 1 && chosenAt < SWATCHES_SHOWN) shown = entries.slice(0, SWATCHES_SHOWN);
    shown.forEach(function (e) {
      var text = e.text != null ? e.text : e.value;
      // A colour the card cannot draw is a neutral dot, named by its tooltip and label (never a word in the row).
      var b = el("button", "sw");
      var c = el("span", e.hex ? "sw-c" : "sw-c sw-none");
      attr(c, { "aria-hidden": "true" });
      if (e.hex) c.style.backgroundColor = e.hex;
      b.appendChild(c);
      attr(b, { "aria-label": text, title: text });
      attr(b, { type: "button", "aria-pressed": chosen === e.value ? "true" : "false" });
      if (!e.open) {
        b.disabled = true;
        attr(b, { "aria-label": text + " (" + T.soldOut + ")" });
      }
      on(b, "click", function () { onPick(e.value); });
      rowEl.appendChild(b);
    });
    if (shown.length < entries.length) {
      // "+3", drawn left to right: in a Hebrew row it would read "3+".
      var more = el("button", "sw-more", "+" + (entries.length - shown.length));
      attr(more, { type: "button", dir: "ltr", "aria-expanded": "false" });
      on(more, "click", function () {
        // The card before the repaint: the row this button sits in is gone after it.
        var cardEl = rowEl.closest ? rowEl.closest(".card") : null;
        onMore();
        // Focus lands on the first colour it opened, not back at the top of the page.
        var row = cardEl ? cardEl.querySelector(".sws") : null;
        var opened = row ? row.querySelectorAll(".sw")[SWATCHES_SHOWN] : null;
        if (opened) opened.focus();
      });
      rowEl.appendChild(more);
    }
    // A row wider than the card scrolls: the cut edge fades, so a half dot reads as "more this way".
    function measure() {
      var max = rowEl.scrollWidth - rowEl.clientWidth;
      attr(rowEl, { "data-more": max - Math.abs(rowEl.scrollLeft) > 4 ? "1" : null });
    }
    on(rowEl, "scroll", measure);
    setTimeout(measure, 0);
    return rowEl;
  }


  /**
   * A native select: the phone draws its own list. The first line names what
   * to choose and cannot be chosen; a value nothing in stock has says so and is off.
   * entries: [{ value, text, open }]
   */
  function optionSelect(name, placeholder, entries, chosen, onPick) {
    var wrap = el("span", "sel");
    var s = el("select", "sel-s");
    attr(s, { "aria-label": name, "data-empty": chosen == null ? "1" : null });
    var first = el("option", null, placeholder);
    first.value = "";
    first.disabled = true;
    s.appendChild(first);
    entries.forEach(function (e) {
      var o = el("option", null, e.open ? e.text : e.text + " (" + T.soldOut + ")");
      o.value = e.value;
      if (!e.open) o.disabled = true;
      s.appendChild(o);
    });
    s.value = chosen == null ? "" : String(chosen);
    // The entry's own value back (a variant id can be a number; a select's value is always a string).
    on(s, "change", function () {
      for (var k = 0; k < entries.length; k++) if (String(entries[k].value) === s.value) return onPick(entries[k].value);
    });
    wrap.appendChild(s);
    return wrap;
  }

  /**
   * A product the card can draw as one row per option, or null for today's
   * chips. Only when it is unambiguous: two or more option names, every
   * variant naming exactly one value per option, no combination twice, and
   * no value in two rows (a Woo variation lists its attributes in its own
   * order and drops an "any" one; either breaks one of these, and the chips
   * stay).
   */
  function optionGrid(product) {
    var names = product.optionNames || [];
    var variants = product.variants || [];
    if (names.length < 2 || variants.length < 2) return null;
    var columns = names.map(function (name) {
      return { name: String(name), values: [], hex: {}, colour: COLOUR_NAME.test(String(name)) };
    });
    var combos = {};
    var rowOf = {};
    for (var k = 0; k < variants.length; k++) {
      var o = variants[k].options;
      if (!Array.isArray(o) || o.length !== names.length) return null;
      for (var i = 0; i < o.length; i++) {
        if (typeof o[i] !== "string" || !o[i]) return null;
        if (rowOf[o[i]] !== undefined && rowOf[o[i]] !== i) return null;
        rowOf[o[i]] = i;
        var col = columns[i];
        if (col.values.indexOf(o[i]) === -1) col.values.push(o[i]);
        var hex = variants[k].swatch && typeof variants[k].swatch.hex === "string" ? variants[k].swatch.hex.trim() : "";
        if (col.colour && !col.hex[o[i]] && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) col.hex[o[i]] = hex;
      }
      var key = JSON.stringify(o);
      if (combos[key]) return null;
      combos[key] = true;
    }
    var colour = -1;
    for (var c = 0; c < columns.length; c++) if (columns[c].colour) { colour = c; break; }
    return { columns: columns, colour: colour };
  }

  /** Whether an in-stock variant has `value` in row `row` and every other row's pick. */
  function valueOpen(product, picks, row, value) {
    return product.variants.some(function (v) {
      if (!v.available || v.options[row] !== value) return false;
      for (var j = 0; j < picks.length; j++) {
        if (j !== row && picks[j] != null && v.options[j] !== picks[j]) return false;
      }
      return true;
    });
  }

  /** The variant every row's pick names, once each row has one. */
  function matchPicks(product, picks) {
    for (var j = 0; j < picks.length; j++) if (picks[j] == null) return null;
    for (var k = 0; k < product.variants.length; k++) {
      var v = product.variants[k];
      var all = true;
      for (var i = 0; i < picks.length; i++) if (v.options[i] !== picks[i]) { all = false; break; }
      if (all) return v;
    }
    return null;
  }

  /** A variant's own picture: https only, anything else is no picture. */
  function httpsImage(raw) {
    if (typeof raw !== "string" || !raw) return null;
    try {
      var u = new URL(raw);
      return u.protocol === "https:" ? u.toString() : null;
    } catch (e) {
      return null;
    }
  }

  function findVariant(product, variantId) {
    if (!variantId) return null;
    for (var i = 0; i < (product.variants || []).length; i++) {
      if (product.variants[i].variantId === variantId) return product.variants[i];
    }
    return null;
  }

  var CAROUSEL_STEP = 224;

  /**
   * Scroll the strip one card FORWARD or BACKWARD in reading order.
   *
   * `scrollLeft` is physical. In an RTL container the first card sits at
   * scrollLeft 0 and later cards are at NEGATIVE offsets (the modern
   * spec; older WebKit used positive-descending, which is why the value
   * is read back rather than assumed). Adding a positive step to advance
   * therefore scrolled an RTL carousel backwards into its own start edge,
   * and the shopper saw the arrows do nothing.
   */
  function scrollStrip(strip, cards) {
    var delta = CAROUSEL_STEP * cards;
    strip.scrollLeft += dir === "rtl" ? -delta : delta;
  }

  function carousel(commerce, messageId) {
    var wrap = el("div", "car");
    var strip = el("div", "car-tr");
    // The strip is chrome: it lays out in the widget's direction so the
    // first recommendation is at the edge a shopper starts reading from.
    attr(strip, { role: "group", "aria-label": T.next, tabindex: "0", dir: dir });
    commerce.products.forEach(function (p) {
      strip.appendChild(productCard(p, commerce.addToCartEnabled, true, messageId));
    });

    // Keyboard: the strip itself is focusable and arrow keys scroll it,
    // so a keyboard user is never stuck at a horizontal list they can
    // see but cannot move. The keys stay PHYSICAL - ArrowRight moves the
    // content right on screen in both directions, which is what the key
    // says on the keycap and what a screen reader user expects.
    on(strip, "keydown", function (e) {
      if (e.key === "ArrowRight") { strip.scrollLeft += CAROUSEL_STEP; e.preventDefault(); }
      if (e.key === "ArrowLeft") { strip.scrollLeft -= CAROUSEL_STEP; e.preventDefault(); }
    });

    var nav = el("div", "car-nav");
    // In the widget's direction: in Hebrew "previous" (›) sits on the right and "next" (‹) on the left, pointing outward.
    attr(nav, { dir: dir });
    // The chevrons point along the reading order, so "previous" is the
    // one aiming back toward the start edge whichever side that is.
    var prev = el("button", "car-n", dir === "rtl" ? "›" : "‹");
    attr(prev, { type: "button", "aria-label": T.previous, "data-act": "carousel-prev" });
    var next = el("button", "car-n", dir === "rtl" ? "‹" : "›");
    attr(next, { type: "button", "aria-label": T.next, "data-act": "carousel-next" });
    on(prev, "click", function () { scrollStrip(strip, -1); });
    on(next, "click", function () { scrollStrip(strip, 1); });
    // ‹ and › are mirrored glyphs: inside a Hebrew row each draws as the other, and both pointed inward.
    // Drawn left to right, each points the way its button moves.
    attr(prev, { dir: "ltr" });
    attr(next, { dir: "ltr" });
    nav.appendChild(prev);
    nav.appendChild(next);

    wrap.appendChild(strip);
    wrap.appendChild(nav);
    // Whether the strip scrolls at all, and whether more lies past the end
    // edge (scrollLeft is negative in RTL: its size is the distance).
    function measure() {
      var max = strip.scrollWidth - strip.clientWidth;
      attr(wrap, {
        "data-scroll": max > 4 ? "1" : "0",
        "data-more": max - Math.abs(strip.scrollLeft) > 4 ? "1" : "0",
      });
    }
    on(strip, "scroll", measure);
    // Measured once it is on the page; a strip not laid out yet scrolls nowhere.
    attr(wrap, { "data-scroll": "1", "data-more": "1" });
    setTimeout(measure, 0);
    return wrap;
  }

  /**
   * Add to Cart, in two halves.
   *
   * The server half re-resolves the product and variant from Shopify and
   * answers with a variant id it is willing to stand behind. The browser
   * half posts that id to the THEME's own /cart/add.js - same origin,
   * the merchant's own cart, no Admin credential anywhere near the page,
   * and no order created from chat.
   */
  /**
   * How long an add may take before the card says the store did not answer
   * (Teva Market, 2026-11-24: the server validated five adds and the visitor
   * saw nothing at all). A store that answers later still turns the card to
   * "added", so it never says "failed" over a line that is in the cart.
   */
  var ADD_TIMEOUT_MS = 10000;

  function addToCart(product, vState, repaint) {
    vState.busy = true;
    vState.error = null;
    repaint();
    track("add_to_cart_attempted", { productId: product.productId });

    var timedOut = false;
    var adding = api("/cart/validate", {
      productId: product.productId,
      variantId: vState.variantId,
      quantity: vState.quantity,
    })
      .then(function (res) {
        var v = res.data;
        // A host whose store is not Shopify completes the line its own way
        // (the web chat: the store's ?add-to-cart= link, W9c).
        if (typeof boot.addToCart === "function") {
          return boot.addToCart(v).then(function (done) {
            vState.cartPage = done && done.cartPage ? safeUrl(done.cartPage) : null;
          });
        }
        vState.cartPage = storefrontRoute("cart");
        return fetch(storefrontRoute("cart/add.js"), {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ items: [{ id: Number(v.variantId), quantity: v.quantity }] }),
          credentials: "same-origin",
        }).then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (j) {
            if (!r.ok) {
              // Shopify's own sentence, in the storefront's language. It
              // is the only party that knows "you can only add 1 of
              // this", so it gets tagged and carried rather than
              // flattened into a generic failure the shopper can do
              // nothing with.
              var e = new Error(j.description || j.message || T.failed);
              e.storefront = true;
              throw e;
            }
            return j;
          });
        });
      });
    var timer = null;
    var deadline = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        timedOut = true;
        var e = new Error("unavailable");
        e.timedOut = true;
        reject(e);
      }, ADD_TIMEOUT_MS);
    });
    // The store answered after the card said it did not: the truth wins.
    adding.then(function () {
      clearTimeout(timer);
      if (!timedOut) return;
      vState.error = null;
      vState.done = true;
      repaint();
      notifyThemeCartChanged();
    }, function () { clearTimeout(timer); });

    Promise.race([adding, deadline])
      .then(function () {
        vState.busy = false;
        vState.done = true;
        repaint();
        // The card grows by a confirmation row, which lands below the
        // fold on a full conversation. Without this the shopper taps Add
        // to cart and, as far as they can tell, nothing happens.
        scrollToEnd();
        api("/cart/result", { ok: true }).catch(function () {});
        notifyThemeCartChanged();
      })
      .catch(function (err) {
        vState.busy = false;
        vState.error = cartErrorSentence(err);
        repaint();
        scrollToEnd();
        api("/cart/result", { ok: false }).catch(function () {});
        // An option the link cannot name ("any size"): the product's own page asks it.
        var code = err && ((err.body && err.body.error) || err.message);
        var page = safeUrl(product.productUrl);
        if (code === "choose_on_product_page" && page) {
          try { window.top.location.href = page; } catch (e) { window.location.href = page; }
        }
      });
  }

  /**
   * Why an Add to Cart failed, in a sentence the shopper can act on.
   *
   * Every failure used to collapse to "Something went wrong. Try again."
   * The reason was being computed and then thrown away: the storefront
   * error carried Shopify's own explanation on `err.message`, and the
   * only branch that read `message` required a status this error never
   * had. A shopper who could not add an item was told nothing, and so
   * was anybody they reported it to.
   *
   * Order matters. The server's own sentence first (it is written for
   * shoppers and already in their language), then Shopify's, then a
   * sentence for the server codes that ship a code and nothing else.
   */
  function cartErrorSentence(err) {
    if (!err) return T.failed;
    if (err.body && err.body.message) return err.body.message;
    if (err.storefront && err.message) return err.message;
    if (err.status === 409 && err.message) return err.message;
    var code = (err.body && err.body.error) || err.message;
    if (code === "add_to_cart_disabled" || code === "cart_disabled") return T.cartDisabled;
    // The web chat's store (WooCommerce) names its refusals by code (W9c).
    if (code === "not_for_sale") return T.notForSale;
    if (code === "out_of_stock") return T.outOfStock;
    if (code === "choose_variant") return T.chooseVariantFirst;
    if (code === "variant_not_found" || code === "product_not_found") return T.variantGone;
    if (code === "choose_on_product_page") return T.chooseOnPage;
    if (code === "session_expired") return T.cartSessionExpired;
    if (code === "unavailable") return T.cartStoreBusy;
    return T.failed;
  }

  /**
   * A storefront path, respecting the shop's own root.
   *
   * A store with markets or translated locales serves the cart under a
   * prefix ("/en-il/cart/add.js"). Posting to the bare "/cart/add.js"
   * earns a 302 to the localized route, and a redirected POST becomes a
   * GET, which the cart endpoint does not answer - so Add to Cart failed
   * for every shopper on a localized storefront. `Shopify.routes.root` is
   * what the theme itself uses; "/" is the right answer everywhere else,
   * including the website widget that shares this bundle.
   */
  function storefrontRoute(path) {
    var root = "/";
    try {
      var r = window.Shopify && window.Shopify.routes && window.Shopify.routes.root;
      if (typeof r === "string" && r.charAt(0) === "/") {
        root = r.charAt(r.length - 1) === "/" ? r : r + "/";
      }
    } catch (e) {}
    return root + path;
  }

  /**
   * Tell the theme its cart changed, using the events Shopify's own
   * Dawn-lineage themes and most app ecosystems already listen for. We
   * only ever *announce* - opening a merchant's cart drawer ourselves
   * would mean guessing at their markup and breaking themes we have
   * never seen.
   */
  function notifyThemeCartChanged() {
    try {
      document.dispatchEvent(new CustomEvent("cart:refresh", { bubbles: true }));
      document.dispatchEvent(new CustomEvent("cart:build", { bubbles: true }));
      if (window.Shopify && window.Shopify.onCartUpdate) {
        fetch(storefrontRoute("cart.js"), { credentials: "same-origin" })
          .then(function (r) { return r.json(); })
          .then(function (cart) { window.Shopify.onCartUpdate(cart); })
          .catch(function () {});
      }
    } catch (e) {}
  }

  // ── Offline lead form ───────────────────────────────────────────

  function renderOfflineForm() {
    footer.hidden = true;
    var offline = widget.offline || {};
    var form = el("form", "form");
    var fields = offline.formFields || ["name", "email", "message"];
    var inputs = {};

    if (offline.message) form.appendChild(el("p", "wel-s", offline.message));

    fields.forEach(function (f) {
      var label = el("label", "fl", T[f] || f);
      var input =
        f === "message" ? document.createElement("textarea") : document.createElement("input");
      input.className = "fi";
      if (f === "email") input.type = "email";
      if (f === "message") input.rows = 4;
      var id = "gotcha-f-" + f;
      input.id = id;
      label.setAttribute("for", id);
      inputs[f] = input;
      form.appendChild(label);
      form.appendChild(input);
    });

    var consentBox = null;
    if (offline.consentRequired) {
      var wrap = el("label", "cbx");
      consentBox = document.createElement("input");
      consentBox.type = "checkbox";
      wrap.appendChild(consentBox);
      wrap.appendChild(el("span", null, offline.consentText || T.consent));
      form.appendChild(wrap);
    }

    var submitBtn = el("button", "btn btn-p", T.submit);
    attr(submitBtn, { type: "submit" });
    form.appendChild(submitBtn);

    var errLine = el("div", "cart-err", "");
    errLine.hidden = true;
    form.appendChild(errLine);

    on(form, "submit", function (e) {
      e.preventDefault();
      if (consentBox && !consentBox.checked) {
        errLine.hidden = false;
        errLine.textContent = offline.consentText || T.consent;
        return;
      }
      submitBtn.disabled = true;
      ensureConversation()
        .then(function () {
          return api("/lead", {
            name: inputs.name ? inputs.name.value : "",
            email: inputs.email ? inputs.email.value : "",
            message: inputs.message ? inputs.message.value : "",
            consent: consentBox ? consentBox.checked : true,
          });
        })
        .then(function () {
          clear(body).appendChild(el("p", "note", T.submitted));
        })
        .catch(function () {
          submitBtn.disabled = false;
          errLine.hidden = false;
          errLine.textContent = T.failed;
        });
    });

    clear(body).appendChild(form);
  }

  // ── Sending ─────────────────────────────────────────────────────

  function clientId() {
    var bytes = new Uint8Array(9);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    return Array.prototype.map
      .call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); })
      .join("");
  }

  function ensureConversation() {
    if (S.conversationId) return Promise.resolve(S.conversationId);
    // After "New conversation": the next one is a fresh one, not the open
    // conversation the server would otherwise resume.
    var fresh = !!S.fresh;
    return api("/conversation", fresh ? { fresh: true } : {}).then(function (res) {
      S.fresh = false;
      var data = res.data || {};
      S.conversationId = data.conversationId;
      if (S.conversationId) store.set("conversation", S.conversationId);
      S.handedOver = !!data.isHandedOver;
      setAiReplies(data.aiReplies);
      S.ended = data.status === "CLOSED";
      ingest(data.messages || []);
      connectRealtime();
      return S.conversationId;
    });
  }

  /**
   * Opens WhatsApp with the message pre-filled (and the code that links the
   * two conversations). The window is opened synchronously, inside the click,
   * and pointed at the link once the server answers: a window opened after an
   * await is what popup blockers block. If it is blocked anyway, the link is
   * shown in the chat to tap.
   */
  function continueOnWhatsapp(text, reason) {
    // "phone": no window and no link - the form, carrying what was typed.
    if (WA_PHONE) { openWaForm(text); return; }
    openWaLink(text, reason);
  }

  /** The code link (wa.me with the one-time code): "code" mode, and phone mode's way back. */
  function openWaLink(text, reason) {
    if (typeof boot.whatsappHandoff !== "function") return;
    var w = null;
    try { w = window.open("", "_blank"); } catch (e) { w = null; }
    if (text) {
      var entry = { clientId: clientId(), body: text, failed: false };
      S.pending.push(entry);
      S.phase = "active";
      render();
    }
    ensureConversation()
      .then(function () {
        var ask = { locale: lang, text: text || undefined };
        // "handover": the server's prefilled text says a נציג אנושי continues there.
        if (reason) ask.reason = reason;
        return boot.whatsappHandoff(ask);
      })
      .then(function (data) {
        var url = data && data.url;
        if (!url) throw new Error("unavailable");
        if (w) {
          try { w.opener = null; } catch (e) {}
          w.location.href = url;
        }
        showWaNote(url, !w);
        if (text) catchUp();
        track("whatsapp_handoff");
      })
      .catch(function () {
        if (w) { try { w.close(); } catch (e) {} }
        if (text && S.pending.length) S.pending[S.pending.length - 1].failed = true;
        render();
      });
  }

  /**
   * Design 7's "New conversation": the host forgets this visitor's
   * conversation (only a host that can start a fresh one offers it), and the
   * widget returns to its welcome. The old conversation stays in the inbox.
   */
  function newConversation() {
    boot.resetConversation();
    S.fresh = true;
    if (socket) { try { socket.disconnect(); } catch (e) {} socket = null; }
    stopPolling();
    S.messages = [];
    S.pending = [];
    S.conversationId = null;
    S.awaitingReply = false;
    S.handedOver = false;
    S.aiReplies = true;
    S.ended = false;
    S.error = null;
    S.rateLimited = false;
    S.waLink = null;
    S.waForm = null;
    S.nudgeOff = false;
    setDraft(null);
    S.lastCursor = null;
    S.phase = "welcome";
    shownProducts = {};
    render();
  }

  /** The leave-your-number form, in the chat where the link note sits. */
  function openWaForm(text) {
    if (S.waForm && !S.waForm.sent) return;
    S.waForm = { text: text || "", phone: "", busy: false, error: null, sent: false };
    render();
    var input = body.querySelector(".wa-form input");
    if (input) input.focus();
  }

  function waForm() {
    var f = S.waForm;
    var card = el("form", "wa-form");
    attr(card, { "data-act": "wa-form", dir: dir, novalidate: "" });
    card.appendChild(el("div", "", T.waPhoneAsk));
    var label = el("label", "", T.waPhoneLabel);
    var input = document.createElement("input");
    attr(input, { type: "tel", inputmode: "tel", autocomplete: "tel", name: "phone", dir: "ltr" });
    input.value = f.phone;
    input.disabled = f.busy;
    on(input, "input", function () { f.phone = input.value; });
    label.appendChild(input);
    card.appendChild(label);
    var consent = el("p", "wa-consent", T.waPhoneConsent.replace("{business}", BUSINESS));
    card.appendChild(consent);
    if (f.error) {
      var err = el("p", "wa-err", f.error);
      attr(err, { role: "alert" });
      card.appendChild(err);
    }
    var acts = el("div", "wa-acts");
    var send = el("button", "", f.busy ? T.waPhoneSending : T.waPhoneSend);
    attr(send, { type: "submit", "data-act": "wa-send" });
    send.disabled = f.busy;
    var cancel = el("button", "", T.waPhoneCancel);
    attr(cancel, { type: "button", "data-act": "wa-cancel" });
    cancel.disabled = f.busy;
    on(cancel, "click", function () { S.waForm = null; render(); });
    acts.appendChild(send);
    acts.appendChild(cancel);
    card.appendChild(acts);
    if (WA_BOTH) {
      // The visitor's other way: the code link, carrying what they typed.
      // openWaLink opens its window inside this click.
      var other = el("a", "wa-other", T.waOpenLink);
      attr(other, { href: "#", "data-act": "wa-link" });
      if (f.busy) attr(other, { "aria-disabled": "true" });
      on(other, "click", function (e) {
        e.preventDefault();
        if (f.busy) return;
        var text = f.text;
        S.waForm = null;
        openWaLink(text);
      });
      card.appendChild(other);
    }
    on(card, "submit", function (e) { e.preventDefault(); sendWaPhone(consent.textContent || ""); });
    return card;
  }

  /**
   * "Sent" means queued to Meta; a later delivery failure is not reported
   * back (Backend). So the code link stays one tap away under it.
   */
  function waSentNote() {
    var note = el("div", "wa-note", T.waPhoneSent + " ");
    attr(note, { role: "status" });
    if (typeof boot.whatsappHandoff === "function") {
      var a = el("a", "", T.waOpenLink);
      attr(a, { href: "#", "data-act": "wa-link" });
      on(a, "click", function (e) { e.preventDefault(); openWaLink(""); });
      note.appendChild(a);
    }
    return note;
  }

  /**
   * Sends the number. The server normalises it and has the business's own
   * number write to the visitor - in the SAME conversation (W1), so nothing
   * here opens a window or follows a link.
   */
  function sendWaPhone(consentText) {
    var f = S.waForm;
    if (!f || f.busy) return;
    var phone = String(f.phone || "").trim();
    if (!phone) { f.error = T.waPhoneInvalid; render(); return; }
    f.busy = true;
    f.error = null;
    render();
    ensureConversation()
      .then(function () {
        return boot.whatsappPhoneHandoff({ locale: lang, phone: phone, text: f.text || undefined, consentText: consentText });
      })
      .then(function () {
        f.busy = false;
        f.sent = true;
        render();
        track("whatsapp_phone_handoff");
      })
      .catch(function (e) {
        f.busy = false;
        var status = e && e.status;
        var code = e && e.message;
        // 409 not_available: no longer "phone" (or the number opted out). Its
        // body carries the code link: shown in the chat, no second call.
        if (status === 409 && e.data && e.data.url) {
          S.waForm = null;
          showWaNote(e.data.url, true);
          return;
        }
        f.error = code === "invalid_phone" || status === 400 || status === 422
          ? T.waPhoneInvalid
          : status === 429 ? T.waPhoneRateLimited : T.waPhoneFailed;
        render();
      });
  }

  function showWaNote(url, blocked) {
    S.waLink = url;
    render();
    if (blocked) {
      var a = body.querySelector(".wa-note a");
      if (a) a.focus();
    }
  }

  function waNote(url) {
    var note = el("div", "wa-note");
    note.appendChild(document.createTextNode(T.waOpening + " "));
    var a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = T.waOpenLink;
    note.appendChild(a);
    return note;
  }

  function submit(text) {
    var body = String(text || "").trim();
    var draft = S.draft;
    if ((!body && !draft) || S.ended) return;
    // The WhatsApp look: "write here and we continue on WhatsApp".
    if (LOOK === "whatsapp" && WA_ON) {
      textarea.value = "";
      autoGrow();
      continueOnWhatsapp(body);
      return;
    }
    var entry = { clientId: clientId(), body: body, failed: false };
    if (draft) {
      entry.file = draft.file;
      entry.preview = draft.preview;
      setDraft(null);
    }
    S.pending.push(entry);
    S.phase = "active";
    // The dots and "typing" stand for the bot composing a reply. Once the
    // conversation is with a person the bot does not answer, so they would
    // promise a reply nobody is writing (Omer, 28.11).
    // Nor when nobody's bot answers this conversation: the dots would promise a
    // reply for ever (GOTCHA's own widget showed them for 15 minutes, 02.12).
    if (!S.handedOver && S.aiReplies) startAwaiting();
    else S.awaitingReply = false;
    S.rateLimited = false;
    textarea.value = "";
    autoGrow();
    render();
    if (!S.messages.length && S.pending.length === 1) track("conversation_started");
    deliver(entry);
  }

  function deliver(entry) {
    entry.error = null;
    ensureConversation()
      .then(function () {
        // An image goes up first; a retry after a failed send keeps the upload.
        if (!entry.file || entry.mediaUrl) return null;
        return boot.upload(entry.file, token()).then(function (res) {
          var d = (res && res.data) || res || {};
          if (!d.url) throw new Error("upload_failed");
          entry.mediaUrl = d.url;
          render();
        });
      })
      .then(function () {
        var payload = { body: entry.body, clientId: entry.clientId, context: boot.context };
        if (entry.mediaUrl) {
          payload.mediaUrl = entry.mediaUrl;
          payload.messageType = "image";
        }
        return api("/message", payload);
      })
      .then(function (res) {
        // The server's word on the conversation's language (W10); null keeps it.
        var said = res && res.data && res.data.locale;
        if (said) switchLanguage(said);
        // The chime belongs here, not in submit(): it means "delivered",
        // and a send that failed must never sound like one that worked.
        if (boot.playSound) boot.playSound("outgoing", { sendFailed: false });
        // Nudge once shortly after: the bot's reply arrives over the
        // socket, but a slow model plus a dropped frame should not leave
        // the shopper staring at a typing indicator forever.
        setTimeout(catchUp, 1500);
        setTimeout(catchUp, 6000);
        // A conversation nobody holds turns aiReplies false only once the
        // visitor's message is 15s old (Backend's grace for routing): one more read.
        setTimeout(catchUp, AI_GRACE_REREAD_MS);
      })
      .catch(function (err) {
        S.awaitingReply = false;
        if (entry.file && !entry.mediaUrl) {
          // The upload's refusal, in words: the server's own limit, never ours.
          entry.failed = true;
          entry.error = imageRefusal(err);
          if (err && err.status === 429) S.rateLimited = true;
          // An expired session (Backend 02.12): Shopify answers 401, the site 404
          // { error: "session" }. Start again, as a text does, so the retry can work.
          var said = (err && (err.data || err.body)) || {};
          if (err && (err.status === 401 || (err.status === 404 && said.error === "session"))) {
            store.del("session");
            store.del("conversation");
          }
        } else if (err && err.status === 429) {
          S.rateLimited = true;
          entry.failed = true;
        } else if (err && err.status === 401) {
          // Session expired - re-bootstrap silently on the next open.
          store.del("session");
          store.del("conversation");
          entry.failed = true;
        } else {
          entry.failed = true;
        }
        render();
      });
  }

  // ── Composer behaviour ──────────────────────────────────────────

  // One line until the visitor actually needs more, then bounded. The
  // ceiling must match the stylesheet's max-height or the two disagree
  // and the textarea grows past a scrollbar it cannot show.
  var TA_MIN = LOOK === "whatsapp" ? 38 : 34;
  // Four lines of 22px and the field's padding in the GOTCHA look (mockup 9).
  var TA_MAX = LOOK === "whatsapp" ? 104 : 100;

  function autoGrow() {
    textarea.style.height = "auto";
    textarea.style.height = Math.max(TA_MIN, Math.min(TA_MAX, textarea.scrollHeight)) + "px";
    sendBtn.disabled = !textarea.value.trim() && !S.draft;
  }

  function megabytes(bytes) {
    var mb = Number(bytes) / (1024 * 1024);
    return mb >= 10 || Math.round(mb) === mb ? String(Math.round(mb)) : mb.toFixed(1);
  }

  /** Why an image cannot go, from the server's answer (413 carries its `max`). */
  function imageRefusal(err) {
    var status = err && err.status;
    var data = (err && (err.data || err.body)) || {};
    if (status === 413) return T.imgTooBig.replace("{max}", megabytes(Number(data.max) > 0 ? data.max : IMG && IMG.maxBytes));
    if (status === 415) return T.imgType;
    // Anything else: no words, only the retry (Omer, 02.12).
    return null;
  }

  /** A chosen file: checked against the server's types and size, then shown to send. */
  function chooseImage(file) {
    if (!file || !IMG) return;
    S.imgError = null;
    if (IMG.types.indexOf(String(file.type || "").toLowerCase()) === -1) S.imgError = T.imgType;
    else if (file.size > IMG.maxBytes) S.imgError = T.imgTooBig.replace("{max}", megabytes(IMG.maxBytes));
    if (S.imgError) { setDraft(null); return; }
    var preview = null;
    try { preview = URL.createObjectURL(file); } catch (e) { preview = null; }
    setDraft({ file: file, preview: preview });
    textarea.focus();
  }

  function setDraft(draft) {
    S.draft = draft;
    clear(draftBox);
    draftBox.hidden = !draft;
    if (draft) {
      S.imgError = null;
      if (draft.preview) draftBox.appendChild(attr(document.createElement("img"), { src: draft.preview, alt: "" }));
      var remove = el("button", "", T.imgRemove);
      attr(remove, { type: "button", "data-act": "remove-image" });
      on(remove, "click", function () { setDraft(null); textarea.focus(); });
      draftBox.appendChild(remove);
    }
    imgErr.textContent = S.imgError || "";
    imgErr.hidden = !S.imgError;
    attr(textarea, { placeholder: draft ? T.imgCaption : LOOK === "whatsapp" ? T.waPlaceholder : T.placeholder });
    autoGrow();
  }

  on(textarea, "input", autoGrow);
  on(textarea, "keydown", function (e) {
    // Enter sends; Shift+Enter is a newline. On touch keyboards Enter is
    // usually a newline key, so we only intercept when a real keyboard
    // is plausible.
    if (e.key === "Enter" && !e.shiftKey && !window.matchMedia("(max-width: 560px)").matches) {
      e.preventDefault();
      submit(textarea.value);
    }
  });
  on(composer, "submit", function (e) {
    e.preventDefault();
    submit(textarea.value);
  });
  on(humanBtn, "click", function () {
    S.error = null;
    renderBanner();
    ensureConversation()
      .then(function () { return api("/handoff", {}); })
      .then(function () {
        markHandedOver();
        render();
      })
      // Refused (the button is off, a session that is not theirs) or failed:
      // the widget's error, never "connecting you" for a handover that did
      // not happen.
      .catch(function () {
        S.error = T.failed;
        renderBanner();
      });
  });

  function scrollToEnd() {
    requestAnimationFrame(function () {
      body.scrollTop = body.scrollHeight;
    });
  }

  // ── Mobile keyboard ─────────────────────────────────────────────
  //
  // On iOS the visual viewport shrinks under the keyboard while the
  // layout viewport does not, which is exactly how a chat input ends up
  // hidden behind the keys. Tracking visualViewport keeps the composer
  // reachable without hacks like scroll-locking the page.
  if (window.visualViewport) {
    var vv = window.visualViewport;
    var applyViewport = function () {
      if (!window.matchMedia("(max-width: 560px)").matches) {
        panel.style.height = "";
        return;
      }
      panel.style.height = vv.height + "px";
      scrollToEnd();
    };
    vv.addEventListener("resize", applyViewport);
    vv.addEventListener("scroll", applyViewport);
  }

  // ── Focus + dismissal ───────────────────────────────────────────

  function focusables() {
    return Array.prototype.filter.call(
      panel.querySelectorAll("button, a[href], textarea, input, [tabindex]:not([tabindex='-1'])"),
      function (n) { return !n.disabled && n.offsetParent !== null; },
    );
  }

  on(panel, "keydown", function (e) {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      return;
    }
    // Focus stays inside the panel while it is open, but the shopper is
    // never trapped: Escape and the close button both return them to the
    // storefront, and the panel is not aria-modal so the page behind it
    // remains reachable by browser chrome.
    if (e.key !== "Tab") return;
    var items = focusables();
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    var active = shadow.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  });

  on(closeBtn, "click", function (e) {
    // Stop the storefront theme from ever seeing this click, and count it
    // so a stuck widget can be told apart from a click that never landed.
    if (e && e.stopPropagation) e.stopPropagation();
    S.closeClicks = (S.closeClicks || 0) + 1;
    close();
  });

  function open() {
    setPanelOpen(true);
    S.unread = 0;
    if (boot.setUnread) boot.setUnread(0);
    if (boot.onOpened) boot.onOpened();
    track("widget_opened");

    var restore = S.conversationId
      ? api("/conversation", {}).then(function (res) {
          var data = res.data || {};
          S.conversationId = data.conversationId || S.conversationId;
          if (S.conversationId) store.set("conversation", S.conversationId);
          S.handedOver = !!data.isHandedOver;
          setAiReplies(data.aiReplies);
          S.ended = data.status === "CLOSED";
          S.phase = (data.messages || []).length ? "active" : "welcome";
          ingest(data.messages || []);
          connectRealtime();
        })
      : Promise.resolve();

    restore
      .catch(function (err) {
        if (err && err.status === 401) {
          store.del("session");
          store.del("conversation");
          S.conversationId = null;
        }
      })
      .then(function () {
        render();
        // Opening a chat should put the caret where the shopper is about to
        // type. A PREVIEW must not: the settings editor rebuilds this whole
        // widget on every keystroke, so focusing in here pulled the merchant's
        // caret out of the field they were typing in after every single
        // character - they had to click back into the box per letter.
        if (boot.preview) return;
        setTimeout(function () {
          // Design 7's welcome is a composer with questions above it: the
          // caret goes where the visitor types (the first focusable was the
          // minimise button).
          var target = S.phase === "welcome" && LOOK !== "gotcha" ? focusables()[0] : textarea;
          try { (target || closeBtn).focus({ preventScroll: true }); } catch (e) {}
        }, 60);
      });
  }

  function pauseHero() {
    if (heroVideo) { try { heroVideo.pause(); } catch (e) {} }
  }

  // A backgrounded tab should not be decoding video either.
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) pauseHero();
    else if (S.opened && heroVideo && !reducedMotion()) {
      var p = heroVideo.play();
      if (p && p.catch) p.catch(function () {});
    }
  });

  /**
   * The only place panel visibility changes. Everything else calls this.
   */
  /**
   * WELCOME or CONVERSATION. Drives layout entirely through CSS, so there
   * is no scattered show/hide to fall out of sync with the state.
   */
  function setPanelView(view) {
    panel.setAttribute("data-view", view);
  }

  /**
   * Whether the welcome screen actually rendered a hero.
   *
   * The welcome layout gives the top edge away to the hero - no header, no
   * body padding, a close button restyled for a photograph. All of that is
   * wrong when there is no hero, so the stylesheet keys on this instead of
   * assuming one is always there.
   */
  function setPanelHero(present) {
    if (present) panel.setAttribute("data-hero", "1");
    else panel.removeAttribute("data-hero");
  }

  function setPanelOpen(open) {
    panel.setAttribute("data-state", open ? "open" : "closed");
    panel.hidden = !open;
    S.opened = open;
  }

  function close(reason) {
    // A docked panel minimised gives the page its room back.
    setDocked(false);
    setPanelOpen(false);
    // An explicit shopper close is a decision that outlives this render:
    // nothing may auto-open the panel again for the rest of the page
    // view. The launcher still can, because that is the shopper asking.
    if (reason !== "internal") S.closedByVisitor = true;
    pauseHero();
    track("widget_closed");
    // Keep the socket while a conversation is live so an agent's reply
    // still raises the badge; drop the poll timer either way.
    stopPolling();
    if (!S.conversationId && socket) {
      socket.disconnect();
      socket = null;
    }
    if (boot.onClosed) boot.onClosed();
  }

  /**
   * Returning shopper with an open conversation: connect, catch up once,
   * and let the badge do the talking. No panel, no polling loop.
   */
  function watchInBackground() {
    if (!S.conversationId) return;
    catchUp().then(function () {
      S.unread = 0;
      var lastRead = Number(store.get("lastRead") || 0);
      S.messages.forEach(function (m) {
        if (m.direction === "OUTBOUND" && new Date(m.createdAt).getTime() > lastRead) S.unread++;
      });
      if (boot.setUnread) boot.setUnread(S.unread);
      connectRealtime();
    });
  }

  window.addEventListener("beforeunload", function () {
    store.set("lastRead", String(Date.now()));
  });

  render();

  /**
   * Safe UI state for debugging a live storefront.
   *
   * Deliberately contains no tenant id, channel id, session token,
   * conversation body or AI configuration - only what somebody looking at
   * a stuck widget needs to see. Attached by the bootstrap.
   */
  function debugState() {
    return {
      state: S.opened ? (S.messages.length || S.pending.length ? "CONVERSATION" : "WELCOME") : "CLOSED",
      panelHidden: panel.hidden,
      panelDataState: panel.getAttribute("data-state"),
      panelDisplay: (function () {
        try { return getComputedStyle(panel).display; } catch (e) { return "?"; }
      })(),
      closeClicks: S.closeClicks || 0,
      closedByVisitor: !!S.closedByVisitor,
      messageCount: S.messages.length,
      unread: S.unread,
      polling: !!pollTimer,
      socketConnected: !!(socket && socket.connected),
      heroVideoPlaying: !!(heroVideo && !heroVideo.paused),
    };
  }

  return {
    open: open,
    close: close,
    watchInBackground: watchInBackground,
    closedByVisitor: function () { return !!S.closedByVisitor; },
    debugState: debugState,
  };
};
