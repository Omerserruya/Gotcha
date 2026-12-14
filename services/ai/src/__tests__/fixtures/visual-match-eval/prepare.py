"""
Builds the eval's pictures from cases.json and catalog.json into a cache folder (never committed: the store photos
belong to the store). Deterministic: each case's transform is seeded by its id, so a rerun on another model sees the
same pictures.

    python3 prepare.py <cache_dir>

Writes <cache_dir>/catalog/<productId>.jpg (the catalog's photos, 768 px) and <cache_dir>/cases/<caseId>.jpg.
"""
import io, json, os, random, sys, urllib.request
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "visual-match-eval"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return Image.open(io.BytesIO(r.read())).convert("RGB")


def fit(im, side):
    im = im.copy(); im.thumbnail((side, side)); return im


def customer(im, rnd):
    w, h = im.size
    k = rnd.uniform(0.75, 0.9)
    cw, ch = int(w * k), int(h * k)
    x, y = rnd.randint(0, w - cw), rnd.randint(0, h - ch)
    im = im.crop((x, y, x + cw, y + ch)).rotate(rnd.uniform(-8, 8), expand=True, fillcolor=(rnd.randint(150, 220),) * 3)
    im = ImageEnhance.Brightness(im).enhance(rnd.uniform(0.7, 0.9))
    im = ImageEnhance.Color(im).enhance(rnd.uniform(0.85, 1.15))
    im = im.filter(ImageFilter.GaussianBlur(rnd.uniform(0.4, 1.2)))
    im = fit(im, 720)
    buf = io.BytesIO(); im.save(buf, "JPEG", quality=55); return Image.open(io.BytesIO(buf.getvalue())).convert("RGB")


def story(im, rnd):
    W, H = 1080, 1920
    bg = im.resize((W, H)).filter(ImageFilter.GaussianBlur(30))
    k = min(W * 0.9 / im.width, H * 0.72 / im.height)
    fg = im.resize((int(im.width * k), int(im.height * k)))
    bg.paste(fg, ((W - fg.width) // 2, (H - fg.height) // 2 + 40))
    d = ImageDraw.Draw(bg)
    f = ImageFont.truetype(FONT, 64)
    d.rectangle((0, 120, W, 230), fill=(255, 255, 255))
    d.text((W // 2, 175), rnd.choice(["NEW IN", "BACK IN STOCK", "THIS WEEK"]), font=f, fill=(0, 0, 0), anchor="mm")
    d.text((W // 2, H - 160), "swipe up", font=ImageFont.truetype(FONT, 44), fill=(255, 255, 255), anchor="mm")
    return fit(bg, 1024)


def main(out):
    cases = json.load(open(os.path.join(HERE, "cases.json")))["cases"]
    catalog = {p["productId"]: p for p in json.load(open(os.path.join(HERE, "catalog.json")))}
    os.makedirs(os.path.join(out, "catalog"), exist_ok=True)
    os.makedirs(os.path.join(out, "cases"), exist_ok=True)
    photos = {}
    for pid, p in catalog.items():
        dst = os.path.join(out, "catalog", f"{pid}.jpg")
        if not os.path.exists(dst):
            fit(fetch(p["imageUrl"]), 768).save(dst, "JPEG", quality=85)
        photos[pid] = Image.open(dst).convert("RGB")
    for c in cases:
        dst = os.path.join(out, "cases", f"{c['id']}.jpg")
        rnd = random.Random(c["id"])
        src = photos[c["source"]["catalog"]] if "catalog" in c["source"] else fit(fetch(c["source"]["url"]), 768)
        im = customer(src, rnd) if c["kind"] == "customer" else story(src, rnd) if c["kind"] == "story" else fit(src, 768)
        im.save(dst, "JPEG", quality=85)
    print(f"{len(catalog)} catalog photos, {len(cases)} cases -> {out}")


if __name__ == "__main__":
    main(sys.argv[1])
