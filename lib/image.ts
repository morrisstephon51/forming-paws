import sharp from 'sharp'

const MAX_DIMENSION = 2000

// Member uploads are photos, and nothing in this app needs an SVG rasterised on
// the server. Left alone, sharp recognises SVG from the bytes (gzipped too, and
// XML that merely resembles it) and hands it to librsvg, the library sharp's
// advisory GHSA-wq5f-xc86-pv6w is about. This switches that one decoder off,
// which is the workaround the advisory itself gives. It is a libvips setting,
// so it holds for every sharp call in this server process once this module has
// loaded, not only for stripImageMetadata. An SVG then fails like any other
// file sharp has no decoder for.
sharp.block({ operation: ['VipsForeignLoadSvg'] })

/**
 * The bytes handed in were not an image sharp could decode: a corrupt file, a
 * content-type that lied, a format this sharp build was not compiled for
 * (HEIC/AVIF), or an SVG, which is refused on purpose (see above). Callers turn
 * this into a 400 the uploader can act on, instead of letting sharp's raw throw
 * bubble up as a 500 on the upload endpoint.
 */
export class UnsupportedImageError extends Error {
  constructor(cause?: unknown) {
    super('The file is not a readable image', { cause })
    this.name = 'UnsupportedImageError'
  }
}

export async function stripImageMetadata(input: Buffer): Promise<Buffer> {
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
