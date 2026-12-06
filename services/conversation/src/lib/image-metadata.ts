/**
 * A visitor's image as we keep it (2026-12-02, widget images): its type from its bytes, and its metadata removed, so a
 * phone photo never carries its GPS position, camera serial or owner's name to the business or to anyone it is shown
 * to. No image library (no new dependency): the container formats are edited directly.
 *
 *   JPEG  every APPn segment except JFIF (APP0), ICC colour (APP2 "ICC_PROFILE") and Adobe (APP14), and every
 *         comment, are removed; the EXIF orientation alone is written back as a minimal EXIF segment, so a photo taken
 *         sideways is still shown upright.
 *   PNG   the text, time and EXIF chunks (tEXt, zTXt, iTXt, tIME, eXIf) are removed.
 *   WebP  the EXIF and XMP chunks are removed and the extended header's flags cleared to match.
 *   GIF   carries no camera metadata; its comment blocks are left (rare, and never location).
 */

export type VisitorImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";
export const VISITOR_IMAGE_TYPES: readonly VisitorImageType[] = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const VISITOR_IMAGE_EXT: Record<VisitorImageType, string> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

/** The type from the bytes, or null for anything else (an HEIC, a PDF, a script named .jpg). */
export function sniffVisitorImage(buf: Buffer): VisitorImageType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  return null;
}

/** The EXIF orientation (1-8) inside an APP1 Exif payload, or null. */
function exifOrientation(seg: Buffer): number | null {
  // seg starts at "Exif\0\0"
  if (seg.length < 14 || seg.subarray(0, 6).toString("latin1") !== "Exif\0\0") return null;
  const t = seg.subarray(6);
  const le = t.subarray(0, 2).toString("latin1") === "II";
  if (!le && t.subarray(0, 2).toString("latin1") !== "MM") return null;
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch { /* a short or broken EXIF: no orientation */ }
  return null;
}

/** A minimal APP1 Exif segment holding the orientation only. */
function orientationSegment(o: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4); // IFD0 at 8
  tiff.writeUInt16BE(1, 8); // one entry
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14); // count
  tiff.writeUInt16BE(o, 18); // value (left-justified in 4 bytes)
  tiff.writeUInt32BE(0, 22); // no next IFD
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.alloc(4);
  head[0] = 0xff; head[1] = 0xe1; head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function stripJpeg(buf: Buffer): Buffer | null {
  const out: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  let orientation: number | null = null;
  let wroteOrientation = false;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null; // not a marker where one must be: not a clean JPEG
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte
    if (marker === 0xda) { // start of scan: the image data and the rest, as is
      if (orientation && !wroteOrientation) { out.push(orientationSegment(orientation)); wroteOrientation = true; }
      out.push(buf.subarray(i));
      return Buffer.concat(out);
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { out.push(buf.subarray(i, i + 2)); i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return null;
    const seg = buf.subarray(i, i + 2 + len);
    const payload = buf.subarray(i + 4, i + 2 + len);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !isApp && marker !== 0xfe
      ? true
      : marker === 0xe0 && payload.subarray(0, 5).toString("latin1") === "JFIF\0"
        || marker === 0xe2 && payload.subarray(0, 12).toString("latin1") === "ICC_PROFILE\0"
        || marker === 0xee && payload.subarray(0, 5).toString("latin1") === "Adobe";
    if (marker === 0xe1 && orientation == null) orientation = exifOrientation(payload);
    if (keep) {
      out.push(seg);
      // The orientation goes right after JFIF (or first), before any table.
      if (marker === 0xe0 && orientation && !wroteOrientation) { out.push(orientationSegment(orientation)); wroteOrientation = true; }
    }
    i += 2 + len;
  }
  return null;
}

const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "tIME", "eXIf"]);
function stripPng(buf: Buffer): Buffer | null {
  const out: Buffer[] = [buf.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.subarray(i + 4, i + 8).toString("latin1");
    const end = i + 12 + len;
    if (end > buf.length) return null;
    if (!PNG_DROP.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === "IEND") return Buffer.concat(out);
  }
  return null;
}

function stripWebp(buf: Buffer): Buffer | null {
  const chunks: Buffer[] = [];
  let i = 12;
  while (i + 8 <= buf.length) {
    const type = buf.subarray(i, i + 4).toString("latin1");
    const len = buf.readUInt32LE(i + 4);
    const end = i + 8 + len + (len % 2);
    if (i + 8 + len > buf.length) return null;
    if (type !== "EXIF" && type !== "XMP ") {
      const c = Buffer.from(buf.subarray(i, Math.min(end, buf.length)));
      // VP8X flags: bit 3 EXIF, bit 2 XMP.
      if (type === "VP8X" && c.length > 8) c[8] = c[8] & ~0x0c;
      chunks.push(c);
    }
    i = end;
  }
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, body]);
}

/**
 * The image with its metadata removed (see the header), or null when it does not parse cleanly: a file whose
 * metadata could not be removed is refused, never kept as it came.
 */
export function stripImageMetadata(buf: Buffer, type: VisitorImageType): Buffer | null {
  try {
    if (type === "image/jpeg") return stripJpeg(buf);
    if (type === "image/png") return stripPng(buf);
    if (type === "image/webp") return stripWebp(buf);
    return buf;
  } catch {
    return null;
  }
}
