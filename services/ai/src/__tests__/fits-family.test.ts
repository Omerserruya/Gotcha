/**
 * Omer's second Smoovee test by voice (prod, 2026-12-01, 15:07-15:09Z): the base's width and depth were asked four
 * times (after "לא יודע הרגיל", after "מה אתה רציני תמי 4", after the photo the bot asked for), and "תמי 4" / "תמי 4
 * רגיל" were answered as an unknown model while the list says "תמי 4 Bubbles, Edge, Edge+, Primo, Family, Shabbat".
 * Generic: a fact the customer cannot give is never asked again (Omer: the best match instead, no hand-over); a family
 * named matches its listed models.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});
import { fitsFamily, fitListMatches } from "../services/connectors/woocommerce.adapter";

describe("★ the family the customer named matches the models listed under it", () => {
  const FITS = "תמי 4 Bubbles, Edge, Edge+, Primo, Family, Shabbat";
  it("'תמי 4', 'תמי 4 רגיל' and the transcript's 'טמי 4' all name the family", () => {
    for (const q of ["תמי 4", "תמי 4 רגיל", "משטח לטמי 4"]) expect(fitsFamily(FITS, q)).toEqual({ family: "תמי 4", variants: "Bubbles, Edge, Edge+, Primo, Family, Shabbat" });
  });
  it("a list that names the family with no models, or not at all: none", () => {
    expect(fitsFamily("מיקרוגל, תמי 4", "תמי 4")).toBeNull();
    expect(fitsFamily(FITS, "נינג'ה 5")).toBeNull();
  });
  it("two families in one list: the models stop at the next family", () => {
    expect(fitsFamily("תמי 4 Edge, Primo, נינג'ה 5 XL", "תמי 4")).toEqual({ family: "תמי 4", variants: "Edge, Primo" });
  });
  it("the product found by its list carries the family note the model reads", () => {
    const LIST = [
      { id: 1, name: "סמובי אלכסה", stock_status: "instock", short_description: `<p>מתאים ל: ${FITS}</p>` },
      { id: 2, name: "סמובי אריאל", stock_status: "instock", short_description: "<p>מתאים ל: מיקרוגל</p>" },
      { id: 3, name: "סמובי אדם", stock_status: "instock", short_description: "<p>מתאים ל: מעבדי מזון</p>" },
    ];
    const [p] = fitListMatches(LIST, "תמי 4 רגיל", 5);
    expect(p.id).toBe(1);
    expect(p.fits_note).toContain('"תמי 4" family');
    expect(p.fits_note).toContain("never an unknown model");
  });
});
