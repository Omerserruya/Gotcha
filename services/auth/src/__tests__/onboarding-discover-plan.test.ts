/**
 * Learn-the-site, stage 1 (2026-10-23): which pages are read, and what the
 * platform's own data says. Pure functions over fake fetchers - no network.
 */
import { describe, it, expect } from "vitest";
import { parseRobots, allowedByRobots, locsOf, kindOf, planPages, discoverSitemapUrls } from "../services/onboarding-discover/sitemap";
import { harvestShopify, harvestWoo, wordpressContent, wpContentText, wpIsMachinery, detectPlatform, type Fetcher } from "../services/onboarding-discover/harvest";

const O = "https://shop.example";

/** A fetcher over a fixed map of URL → body (404 for anything else). */
function site(map: Record<string, string | { status: number; text?: string }>): Fetcher & { asked: string[] } {
  const asked: string[] = [];
  const f = (async (url: string) => {
    asked.push(url);
    const v = map[url];
    if (v === undefined) return { ok: false, status: 404, text: "" };
    if (typeof v === "string") return { ok: true, status: 200, text: v };
    return { ok: v.status < 300, status: v.status, text: v.text ?? "" };
  }) as Fetcher & { asked: string[] };
  f.asked = asked;
  return f;
}

describe("robots.txt", () => {
  const rules = parseRobots(`
User-agent: Googlebot
Disallow: /only-google

User-agent: *
Disallow: /cart
Disallow: /*?sort=
Disallow: /checkout$
# a comment
Sitemap: https://shop.example/sitemap.xml
Sitemap: https://shop.example/extra.xml
`);
  it("reads the * group and every sitemap line", () => {
    expect(rules.disallow).toEqual(["/cart", "/*?sort=", "/checkout$"]);
    expect(rules.sitemaps).toEqual(["https://shop.example/sitemap.xml", "https://shop.example/extra.xml"]);
  });
  it("honours prefixes, wildcards and the end anchor; another bot's rules do not apply", () => {
    expect(allowedByRobots(`${O}/cart/x`, rules)).toBe(false);
    expect(allowedByRobots(`${O}/collections/a?sort=price`, rules)).toBe(false);
    expect(allowedByRobots(`${O}/checkout`, rules)).toBe(false);
    expect(allowedByRobots(`${O}/checkout/thanks`, rules)).toBe(true);
    expect(allowedByRobots(`${O}/only-google`, rules)).toBe(true);
    expect(allowedByRobots(`${O}/pages/faq`, rules)).toBe(true);
  });
});

describe("sitemaps", () => {
  it("tells an index from a url set, and decodes CDATA and &amp;", () => {
    expect(locsOf(`<sitemapindex><sitemap><loc>${O}/s1.xml</loc></sitemap></sitemapindex>`)).toEqual({ urls: [], sitemaps: [`${O}/s1.xml`] });
    expect(locsOf(`<urlset><url><loc><![CDATA[${O}/a?x=1&amp;y=2]]></loc></url></urlset>`).urls).toEqual([`${O}/a?x=1&y=2`]);
  });

  it("follows robots → index → children, pages before products", async () => {
    const f = site({
      [`${O}/robots.txt`]: `User-agent: *\nSitemap: ${O}/sitemap.xml`,
      [`${O}/sitemap.xml`]: `<sitemapindex><sitemap><loc>${O}/sitemap_products_1.xml</loc></sitemap><sitemap><loc>${O}/sitemap_pages_1.xml</loc></sitemap></sitemapindex>`,
      [`${O}/sitemap_pages_1.xml`]: `<urlset><url><loc>${O}/pages/faq</loc></url></urlset>`,
      [`${O}/sitemap_products_1.xml`]: `<urlset><url><loc>${O}/products/a</loc></url></urlset>`,
    });
    const out = await discoverSitemapUrls(O, f);
    expect(out.urls).toEqual([`${O}/pages/faq`, `${O}/products/a`]);
    expect(f.asked.indexOf(`${O}/sitemap_pages_1.xml`)).toBeLessThan(f.asked.indexOf(`${O}/sitemap_products_1.xml`));
  });

  it("WordPress: /wp-sitemap.xml when robots names none, and only one of the fallbacks is read", async () => {
    const f = site({
      [`${O}/wp-sitemap.xml`]: `<sitemapindex><sitemap><loc>${O}/wp-sitemap-posts-page-1.xml</loc></sitemap></sitemapindex>`,
      [`${O}/wp-sitemap-posts-page-1.xml`]: `<urlset><url><loc>${O}/returns</loc></url></urlset>`,
      [`${O}/sitemap_index.xml`]: `<urlset><url><loc>${O}/dup</loc></url></urlset>`,
    });
    const out = await discoverSitemapUrls(O, f);
    expect(out.urls).toEqual([`${O}/returns`]);
    expect(f.asked).not.toContain(`${O}/sitemap_index.xml`);
  });

  it("falls back to /sitemap.xml when robots names none", async () => {
    const f = site({ [`${O}/sitemap.xml`]: `<urlset><url><loc>${O}/about</loc></url></urlset>` });
    expect((await discoverSitemapUrls(O, f)).urls).toEqual([`${O}/about`]);
  });
});

describe("page kinds, including Hebrew slugs", () => {
  it.each([
    [`${O}/policies/refund-policy`, "returns"],
    [`${O}/pages/%D7%9E%D7%93%D7%99%D7%A0%D7%99%D7%95%D7%AA-%D7%94%D7%97%D7%96%D7%A8%D7%95%D7%AA`, "returns"],
    [`${O}/pages/משלוחים`, "shipping"],
    [`${O}/pages/שאלות-נפוצות`, "faq"],
    [`${O}/pages/about-us`, "about"],
    [`${O}/pages/צור-קשר`, "contact"],
    [`${O}/products/blue-shirt`, "product"],
    [`${O}/blogs/news/x`, "blog"],
    [`${O}/policies/privacy-policy`, "policy"],
  ])("%s → %s", (url, kind) => expect(kindOf(url)).toBe(kind));
});

describe("the reading plan", () => {
  const robots = { sitemaps: [], disallow: ["/secret"] };
  const sitemapUrls = [
    `${O}/blogs/news/1`, `${O}/products/a`, `${O}/products/b`, `${O}/pages/about`,
    `${O}/pages/faq`, `${O}/secret/page`, `https://other.example/pages/faq`,
    `${O}/pages/contact?utm_source=x`, `${O}/pages/contact`,
  ];

  it("home first, platform policies next, then by value; never another host, a robots-blocked page or a duplicate", () => {
    const plan = planPages({ origin: O, sitemapUrls, platformPolicyUrls: [`${O}/policies/refund-policy`], haveProductFeed: true, robots });
    expect(plan.map((p) => p.url)).toEqual([O, `${O}/policies/refund-policy`, `${O}/pages/faq`, `${O}/pages/about`, `${O}/pages/contact`]);
  });

  it("reads a few product pages only when the platform feed said nothing", () => {
    const withFeed = planPages({ origin: O, sitemapUrls, platformPolicyUrls: [], haveProductFeed: true, robots });
    const noFeed = planPages({ origin: O, sitemapUrls, platformPolicyUrls: [], haveProductFeed: false, robots });
    expect(withFeed.some((p) => p.kind === "product")).toBe(false);
    expect(noFeed.filter((p) => p.kind === "product")).toHaveLength(2);
  });

  it("is capped, however big the site", () => {
    const many = Array.from({ length: 400 }, (_, i) => `${O}/pages/p${i}`);
    expect(planPages({ origin: O, sitemapUrls: many, platformPolicyUrls: [], haveProductFeed: true, robots, cap: 50 })).toHaveLength(50);
  });
});

describe("Shopify feed", () => {
  const prod = (i: number, type: string, price: string, available = true) => ({
    title: `Item ${i}`, handle: `item-${i}`, product_type: type, variants: [{ price, available }],
  });

  it("summarises the catalogue exactly from /products.json", async () => {
    const f = site({
      [`${O}/products.json?limit=250&page=1`]: JSON.stringify({ products: [prod(1, "Shirts", "99.90"), prod(2, "Shirts", "149"), prod(3, "Hats", "49", false)] }),
    });
    const h = await harvestShopify(O, f);
    expect(h.products).toMatchObject({
      count: 3, more: false, categories: ["Shirts", "Hats"], inStock: 2,
      priceRange: { min: 49, max: 149, currency: null }, source: "shopify_feed",
    });
    expect(h.products!.highlights[0]).toEqual({ title: "Item 1", url: `${O}/products/item-1`, price: 99.9 });
    expect(h.policyUrls).toContain(`${O}/policies/refund-policy`);
  });

  it("pages through a big store and says when it stopped short", async () => {
    const full = JSON.stringify({ products: Array.from({ length: 250 }, (_, i) => prod(i, "T", "10")) });
    const map: Record<string, string> = {};
    for (let p = 1; p <= 4; p++) map[`${O}/products.json?limit=250&page=${p}`] = full;
    const h = await harvestShopify(O, site(map));
    expect(h.products).toMatchObject({ count: 1000, more: true });
  });

  it("a disabled feed is reported, not invented", async () => {
    const h = await harvestShopify(O, site({ [`${O}/products.json?limit=250&page=1`]: { status: 404 } }));
    expect(h.products).toBeNull();
    expect(h.feedUnavailable).toBe("disabled");
  });
});

describe("WooCommerce Store API", () => {
  it("reads minor units, the currency and categories", async () => {
    const f = site({
      [`${O}/wp-json/wc/store/v1/products?per_page=100&page=1`]: JSON.stringify([
        { name: "Mug", permalink: `${O}/p/mug`, prices: { price: "4990", currency_code: "ILS", currency_minor_unit: 2 }, categories: [{ name: "Kitchen" }], is_in_stock: true },
        { name: "Bowl", permalink: `${O}/p/bowl`, prices: { price: "12900", currency_code: "ILS", currency_minor_unit: 2 }, categories: [{ name: "Kitchen" }, { name: "Gifts" }], is_in_stock: false },
      ]),
    });
    const h = await harvestWoo(O, f);
    expect(h.products).toMatchObject({
      count: 2, categories: ["Kitchen", "Gifts"], inStock: 1,
      priceRange: { min: 49.9, max: 129, currency: "ILS" }, source: "woo_store_api",
    });
  });

  it("the Store API's HTML-encoded names arrive as text (omer-onb-1, 2026-10-24)", async () => {
    const f = site({
      [`${O}/wp-json/wc/store/v1/products?per_page=100&page=1`]: JSON.stringify([
        { name: "Tom &amp; Jerry Hoodie", categories: [{ name: "Hoodies &amp; Sweatshirts" }], prices: {} },
        { name: "Rain Coat &#8211; Long", categories: [{ name: "Jackets &amp; Coats" }, { name: "Hoodies &amp; Sweatshirts" }], prices: {} },
      ]),
    });
    const h = await harvestWoo(O, f);
    expect(h.products!.categories).toEqual(["Hoodies & Sweatshirts", "Jackets & Coats"]);
    expect(h.products!.highlights.map((x) => x.title)).toEqual(["Tom & Jerry Hoodie", "Rain Coat - Long"]);
  });
});

describe("★ WordPress pages read as data, through a bot challenge (2026-12-15)", () => {
  const PAGES = `${O}/wp-json/wp/v2/pages?per_page=100&page=1&_fields=id,slug,title,content,link`;
  const POSTS = `${O}/wp-json/wp/v2/posts?per_page=100&page=1&_fields=id,slug,title,content,link`;
  const body = (t: string) => `<!-- wp:paragraph --><p>${t} ${"מידע נוסף לקוחות יקרים ".repeat(3)}</p><!-- /wp:paragraph --><style>.x{color:red}</style>[vc_row][vc_column]`;
  const page = (title: string, slug: string, text: string, link = `${O}/${slug}/`) => ({ title: { rendered: title }, slug, link, content: { rendered: body(text) } });
  it("every page's content, cleaned, policy-like first; cart and other hosts never; no posts when nothing is missing", async () => {
    const f = site({ [PAGES]: JSON.stringify([
      page("הסיפור שלנו", "story", "התחלנו בבית"),
      page("אודות", "about", "אנחנו חנות"),
      page("צור קשר", "contact", "טלפון 03"),
      page("שאלות נפוצות", "faq", "כמה זמן"),
      page("תקנון", "takanon", "תנאי השימוש"),
      page("Shipping &amp; delivery", "shipping", "שלושה ימים"),
      page("מדיניות החזרות", "%d7%94%d7%97%d7%96%d7%a8%d7%95%d7%aa", "14 יום"),
      { title: { rendered: "עגלה" }, slug: "cart", link: `${O}/cart/`, content: { rendered: "[woocommerce_cart]" } },
      page("Returns", "returns", "x", "https://other.example/returns/"),
    ]) });
    const got = (await wordpressContent(O, f))!;
    expect(got.map((p) => p.title)).toEqual(["מדיניות החזרות", "Shipping & delivery", "תקנון", "שאלות נפוצות", "צור קשר", "אודות", "הסיפור שלנו"]);
    expect(got[0]!.text).toContain("14 יום");
    expect(got[0]!.text).not.toMatch(/wp:|color:red|vc_row/);
    expect(f.asked.some((u) => u.includes("/posts"))).toBe(false);
  });
  it("posts are read only for what is missing, and only the posts that are one", async () => {
    const f = site({
      [PAGES]: JSON.stringify([page("אודות", "about", "אנחנו"), page("מדיניות משלוחים", "shipping", "שלושה ימים")]),
      [POSTS]: JSON.stringify([page("שאלות ותשובות", "faq-post", "שאלה"), page("מתכון לעוגה", "cake", "קמח")]),
    });
    const got = (await wordpressContent(O, f))!;
    expect(got.map((p) => [p.title, p.from])).toEqual([["מדיניות משלוחים", "page"], ["שאלות ותשובות", "post"], ["אודות", "page"]]);
  });
  it("★ the store's machinery is never read: cart, checkout, account, wishlist, order tracking, login, Hebrew and English (2026-12-15)", async () => {
    const f = site({ [PAGES]: JSON.stringify([
      page("צור קשר", "contact", "טלפון 03"),
      page("מדיניות פרטיות", "privacy", "המידע שלכם"),
      page("Cart", "cart", "Your cart"),
      page("Checkout", "checkout", "Pay here"),
      page("My account", "my-account", "Orders and addresses"),
      page("Wishlist", "wishlist", "Saved items"),
      page("מוצרים שאהבתי", "%d7%9e%d7%95%d7%a6%d7%a8%d7%99%d7%9d-%d7%a9%d7%90%d7%94%d7%91%d7%aa%d7%99", "המוצרים ששמרתם"),
      page("סל הקניות", "basket-he", "המוצרים בסל"),
      page("האזור האישי", "area", "ההזמנות שלך"),
      page("מעקב הזמנה", "track", "הזינו מספר הזמנה"),
      page("Track your order", "track-your-order", "Enter the order number"),
      page("התחברות", "login-he", "שם משתמש"),
      // A neutral title and slug, but built from the checkout block: still machinery.
      { title: { rendered: "סיום" }, slug: "finish", link: `${O}/finish/`, content: { rendered: `<div class="wp-block-woocommerce-checkout">${"שלב אחרון בהזמנה ".repeat(4)}</div>` } },
      { title: { rendered: "Saved" }, slug: "saved", link: `${O}/saved/`, content: { rendered: `[yith_wcwl_wishlist] ${"saved products list ".repeat(4)}` } },
      // Words that only contain a machinery word are content.
      page("Cartoon prints", "cartoon-prints", "Prints of our cartoons"),
    ]) });
    const got = (await wordpressContent(O, f))!;
    expect(got.map((p) => p.title).sort()).toEqual(["Cartoon prints", "מדיניות פרטיות", "צור קשר"].sort());
  });
  it("wpIsMachinery names the page by its words or its content", () => {
    expect(wpIsMachinery("עגלה cart /cart/")).toBe(true);
    expect(wpIsMachinery("Order tracking order-tracking /order-tracking/")).toBe(true);
    expect(wpIsMachinery("x y /x/", "[woocommerce_my_account]")).toBe(true);
    expect(wpIsMachinery("מדיניות משלוחים shipping /shipping/")).toBe(false);
    expect(wpIsMachinery("About about /about/")).toBe(false);
  });
  it("the API closed or not WordPress: null, and the HTML crawl reads the site", async () => {
    expect(await wordpressContent(O, site({ [PAGES]: { status: 403 } }))).toBeNull();
    expect(await wordpressContent(O, site({ [PAGES]: "<html>" }))).toBeNull();
  });
  it("in the site's language on a WPML store", async () => {
    const f = site({ [`${PAGES}&lang=he`]: JSON.stringify([page("צור קשר", "contact", "טלפון"), page("שאלות", "faq", "x"), page("תקנון", "terms", "y")]) });
    expect((await wordpressContent(O, f, "he"))!.length).toBe(3);
  });
  it("wpContentText drops inline CSS, block comments and shortcodes", () => {
    expect(wpContentText('<style>p{a:b}</style><!-- wp:x {"a":1} --><p>שלום [gallery ids="1,2"] עולם</p>[/vc_row]')).toBe("שלום עולם");
  });
});

describe("platform detection: the data endpoint is the proof", () => {
  it("a store answers its data endpoint", async () => {
    expect(await detectPlatform(O, null, site({ [`${O}/products.json?limit=1`]: JSON.stringify({ products: [] }) }))).toBe("shopify");
    expect(await detectPlatform(O, null, site({ [`${O}/wp-json/wc/store/v1/products?per_page=1`]: "[]" }))).toBe("woocommerce");
  });
  it("asset markers count only when the endpoints say nothing (a password store)", async () => {
    expect(await detectPlatform(O, "shopify", site({}))).toBe("shopify");
    expect(await detectPlatform(O, null, site({}))).toBeNull();
  });
  it("a site that only MENTIONS a platform in its copy is not that platform (gotcha.co.il, 2026-10-23)", async () => {
    const { platformFromAssets } = await import("../services/onboarding-discover/harvest");
    expect(platformFromAssets("<p>We integrate with WooCommerce and Shopify.</p>")).toBeNull();
    expect(platformFromAssets('<link rel=stylesheet href="/wp-content/plugins/woocommerce/assets/css/woocommerce-layout.css">')).toBe("woocommerce");
    expect(platformFromAssets('<script src="https://cdn.shopify.com/s/files/x.js"></script>')).toBe("shopify");
  });
});

describe("tools come from what the site LOADS, not what it says", async () => {
  const { toolsFromAssets } = await import("../services/onboarding-discover/pipeline");
  it("named in the copy: not a tool", () => {
    expect(toolsFromAssets(["<p>Works with Judge.me, ReturnGO and Klaviyo</p>"])).toEqual([]);
  });
  it("loaded as a script: a tool", () => {
    expect(toolsFromAssets(['<script src="https://static.klaviyo.com/onsite/js/klaviyo.js"></script>', '<script src="https://cdn.judge.me/widget.js"></script>'])).toEqual(expect.arrayContaining(["klaviyo", "judgeme"]));
  });
});

describe("language copies are read once", () => {
  it("a Hebrew site keeps its /he/ copy and folds the English one (brand voice from what customers read)", () => {
    const plan = planPages({
      origin: O, preferLang: "he",
      sitemapUrls: [`${O}/about`, `${O}/he/about`, `${O}/en/only-english`],
      platformPolicyUrls: [], haveProductFeed: true, robots: { sitemaps: [], disallow: [] },
    });
    expect(plan.map((p) => p.url)).toEqual([O, `${O}/he/about`, `${O}/en/only-english`]);
  });

  it("/he/about next to /about: only /about; a Hebrew-only page is kept", () => {
    const plan = planPages({
      origin: O,
      sitemapUrls: [`${O}/about`, `${O}/he/about`, `${O}/he/only-hebrew`, `${O}/he`],
      platformPolicyUrls: [], haveProductFeed: true, robots: { sitemaps: [], disallow: [] },
    });
    expect(plan.map((p) => p.url)).toEqual([O, `${O}/about`, `${O}/he/only-hebrew`]);
  });
});

describe("a malformed link never takes the scan down (URIError, found live 2026-10-23)", async () => {
  const { extractInternalLinks, extractSignals } = await import("../services/site-crawl.service");
  it("link extraction and mailto parsing survive a stray %", () => {
    const html = '<a href="/returns%E0%A4%A">Returns</a><a href="mailto:bad%ZZ@x.com">m</a>';
    expect(() => extractInternalLinks(html, O, 10)).not.toThrow();
    expect(() => extractSignals([{ url: O, html }])).not.toThrow();
  });
});
