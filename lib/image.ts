import sharp from 'sharp'

const MAX_DIMENSION = 2000

// Member uploads are photos, and nothing in this app needs an SVG rasterised on
// the server. Left alone, sharp recognises SVG from the bytes (gzipped too, and
// XML that merely resembles it) and hands it to librsvg, the library sharp's
// advisory GHSA-wq5f-xc86-pv6w is about. Two things keep an upload away from it.
//
// 1. looksLikePhoto() decides. A file must start with the leading bytes of a
//    photo format before sharp is given it at all. It is an allow list, so it
//    does not have to recognise SVG in all its shapes: an SVG, plain or
//    gzipped, starts with none of these.
//
// 2. blockSvgDecoder() is the workaround the advisory gives: a libvips switch
//    that turns the SVG decoder off. The switch is shared by every sharp call
//    in the server process and it does not stay put. The first time next/image
//    optimises a picture, Next turns the SVG decoder back on by name (getSharp()
//    in next/dist/server/image-optimizer.js). So the switch is set again before
//    every decode here, as a second layer, and nothing relies on it alone.

/** True when `input` begins with `bytes` at offset `at`. */
function hasBytes(input: Buffer, bytes: readonly number[], at = 0): boolean {
  return input.length >= at + bytes.length && bytes.every((byte, i) => input[at + i] === byte)
}

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0))

/**
 * Does the file start like one of the photo formats this path takes: JPEG, PNG,
 * WebP, GIF, TIFF (classic or BigTIFF), or AVIF/HEIC?
 *
 * The two size checks are part of the guard. libvips takes a buffer for SVG
 * when "<svg" appears anywhere in it and every byte before that is valid UTF-8
 * with no zero byte (vips_foreign_load_svg_is_a() in libvips/foreign/svgload.c;
 * a gzipped buffer is inflated first). No such buffer can begin with the JPEG,
 * PNG or TIFF signatures below: 0xff is never UTF-8, 0x89 cannot be a first
 * byte, and all four TIFF forms carry a zero byte. But "RIFFxxxxWEBP<svg ..."
 * and "xxxxftypavif<svg ..." can be text all the way. Every real file under
 * the upload limit has a zero byte in its size field, and requiring it rules
 * those out. Without the AVIF one, a made-up AVIF header followed by SVG text
 * reaches the XML parser. The WebP one matters only if the WebP decoder were
 * ever off. A GIF header has no such byte to check: a file starting "GIF89a"
 * stays with the GIF decoder, which is on in sharp's own state and in the one
 * next/image leaves, and blockSvgDecoder() covers any other.
 */
export function looksLikePhoto(input: Buffer): boolean {
  return (
    hasBytes(input, [0xff, 0xd8, 0xff]) || // JPEG
    hasBytes(input, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || // PNG
    // WebP: "RIFF", file size (4 bytes, low byte first), "WEBP". The top size
    // byte is zero for any file under 16 MB.
    (hasBytes(input, ascii('RIFF')) && input[7] === 0 && hasBytes(input, ascii('WEBP'), 8)) ||
    hasBytes(input, ascii('GIF87a')) ||
    hasBytes(input, ascii('GIF89a')) ||
    hasBytes(input, [0x49, 0x49, 0x2a, 0x00]) || // TIFF, low byte first
    hasBytes(input, [0x4d, 0x4d, 0x00, 0x2a]) || // TIFF, high byte first
    hasBytes(input, [0x49, 0x49, 0x2b, 0x00]) || // BigTIFF, low byte first
    hasBytes(input, [0x4d, 0x4d, 0x00, 0x2b]) || // BigTIFF, high byte first
    // AVIF and HEIC: box size (4 bytes, high byte first), then "ftyp". The top
    // two size bytes are zero for any header box under 64 KB.
    (input.length > 1 && input[0] === 0 && input[1] === 0 && hasBytes(input, ascii('ftyp'), 4))
  )
}

function blockSvgDecoder(): void {
  sharp.block({ operation: ['VipsForeignLoadSvg'] })
}

/**
 * The bytes handed in were not a photo this path takes: a file that does not
 * start like one (an SVG above all, refused on purpose, see above), a corrupt
 * file, a content-type that lied, or a format this sharp build has no decoder
 * for (HEIC). Callers turn this into a 400 the uploader can act on, instead of
 * letting sharp's raw throw bubble up as a 500 on the upload endpoint.
 */
export class UnsupportedImageError extends Error {
  constructor(cause?: unknown) {
    super('The file is not a readable image', { cause })
    this.name = 'UnsupportedImageError'
  }
}

export async function stripImageMetadata(input: Buffer): Promise<Buffer> {
  if (!looksLikePhoto(input)) {
    throw new UnsupportedImageError(
      new Error('The file does not start like a JPEG, PNG, WebP, GIF, TIFF or AVIF image')
    )
  }
  blockSvgDecoder()
  try {
    return await sharp(input)
      .rotate() // apply orientation from EXIF before stripping it, so the image isn't sideways
      .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
      .jpeg()
      .toBuffer()
  } catch (cause) {
    // sharp throws a generic Error ("Input buffer contains unsupported image
    // format") for anything it cannot decode. Re-throw as a typed error so the
    // route can distinguish "user sent a bad file" (400) from a real failure.
    throw new UnsupportedImageError(cause)
  }
}
