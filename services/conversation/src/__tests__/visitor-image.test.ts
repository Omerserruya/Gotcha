/** A chat visitor's image (2026-12-02): the type from the bytes, the metadata removed, the orientation kept. */
import { describe, it, expect } from "vitest";
import { sniffVisitorImage, stripImageMetadata } from "../lib/image-metadata";

const seg = (marker: number, payload: Buffer) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = marker; h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
function exif(orientation: number, extra = "GPS-SECRET-LAT-32.0853"): Buffer {
  const t = Buffer.alloc(26 + extra.length);
  t.write("II", 0, "latin1"); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4); t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18); t.writeUInt32LE(0, 22);
  t.write(extra, 26, "latin1");
  return Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
}
const jpeg = (...segs: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segs, Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9])]);

describe("visitor image", () => {
  it("reads the type from the bytes only", () => {
    expect(sniffVisitorImage(jpeg())).toBe("image/jpeg");
    expect(sniffVisitorImage(Buffer.from("<html><script>"))).toBeNull();
    expect(sniffVisitorImage(Buffer.from("%PDF-1.4"))).toBeNull();
    expect(sniffVisitorImage(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypheic")]))).toBeNull();
  });
  it("JPEG: EXIF, XMP and comments are removed; JFIF and the orientation stay", () => {
    const jfif = seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
    const xmp = seg(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>OWNER-NAME</x:xmpmeta>", "latin1"));
    const com = seg(0xfe, Buffer.from("CAMERA-SERIAL-123", "latin1"));
    const src = jpeg(jfif, seg(0xe1, exif(6)), xmp, com);
    const out = stripImageMetadata(src, "image/jpeg")!;
    const text = out.toString("latin1");
    for (const leak of ["GPS-SECRET", "OWNER-NAME", "CAMERA-SERIAL", "xmpmeta"]) expect(text).not.toContain(leak);
    expect(text).toContain("JFIF");
    // the orientation written back: MM, tag 0x0112, value 6
    expect(out.includes(Buffer.from([0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06]))).toBe(true);
    expect(out.subarray(-8).equals(Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9]))).toBe(true);
  });
  it("JPEG with no EXIF: nothing added; a broken one is refused", () => {
    const out = stripImageMetadata(jpeg(), "image/jpeg")!;
    expect(out.equals(jpeg())).toBe(true);
    expect(stripImageMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x00]), "image/jpeg")).toBeNull();
  });
  it("PNG: text, time and EXIF chunks removed", () => {
    const chunk = (type: string, data: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, "latin1"); return Buffer.concat([h, data, Buffer.alloc(4)]); };
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.alloc(13)), chunk("tEXt", Buffer.from("Author\0OWNER")), chunk("eXIf", Buffer.from("GPS-SECRET")), chunk("IDAT", Buffer.alloc(4)), chunk("IEND", Buffer.alloc(0))]);
    const out = stripImageMetadata(png, "image/png")!.toString("latin1");
    expect(out).not.toContain("OWNER");
    expect(out).not.toContain("GPS-SECRET");
    expect(out).toContain("IDAT");
    expect(out).toContain("IEND");
  });
  it("WebP: EXIF and XMP chunks removed, flags cleared, size fixed", () => {
    const ch = (type: string, data: Buffer) => { const h = Buffer.alloc(8); h.write(type, 0, "latin1"); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
    const vp8x = Buffer.alloc(10); vp8x[0] = 0x0c;
    const body = Buffer.concat([ch("VP8X", vp8x), ch("VP8 ", Buffer.alloc(10)), ch("EXIF", Buffer.from("GPS-SECRET")), ch("XMP ", Buffer.from("OWNER"))]);
    const head = Buffer.alloc(12); head.write("RIFF", 0, "latin1"); head.writeUInt32LE(body.length + 4, 4); head.write("WEBP", 8, "latin1");
    const out = stripImageMetadata(Buffer.concat([head, body]), "image/webp")!;
    expect(out.toString("latin1")).not.toContain("GPS-SECRET");
    expect(out.toString("latin1")).not.toContain("OWNER");
    expect(out.readUInt32LE(4)).toBe(out.length - 8);
    expect(out[20] & 0x0c).toBe(0);
  });
});
