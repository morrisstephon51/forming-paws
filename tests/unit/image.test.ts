import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import sharp from 'sharp'
import { stripImageMetadata, UnsupportedImageError } from '@/lib/image'

describe('stripImageMetadata', () => {
  it('removes EXIF metadata from a JPEG buffer', async () => {
    const withExif = await sharp({
      create: { width: 10, height: 10, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .withMetadata({ exif: { IFD0: { Make: 'TestCamera' } } })
      .jpeg()
      .toBuffer()

    const stripped = await stripImageMetadata(withExif)
    const strippedMetadata = await sharp(stripped).metadata()

    expect(strippedMetadata.exif).toBeUndefined()
  })

  it('applies EXIF orientation (rotation) before stripping metadata', async () => {
    // Create a rectangular (non-square) image so rotation is dimensionally detectable.
    // Unrotated raw pixel dimensions: 100x50 (width x height).
    // EXIF orientation 6 means "rotate 90deg CW to display correctly" — sharp's
    // .rotate() should physically rotate the pixels, swapping width/height.
    const withOrientation = await sharp({
      create: { width: 100, height: 50, channels: 3, background: { r: 0, g: 128, b: 255 } },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer()

    const stripped = await stripImageMetadata(withOrientation)
    const strippedMetadata = await sharp(stripped).metadata()

    // After applying orientation 6, the physical pixel dimensions should be swapped: 50x100.
    expect(strippedMetadata.width).toBe(50)
    expect(strippedMetadata.height).toBe(100)
    expect(strippedMetadata.exif).toBeUndefined()
  })

  it('resizes images larger than MAX_DIMENSION without throwing', async () => {
    const largeImage = await sharp({
      create: { width: 3000, height: 1500, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()

    const stripped = await stripImageMetadata(largeImage)
    const strippedMetadata = await sharp(stripped).metadata()

    expect(strippedMetadata.width).toBeLessThanOrEqual(2000)
    expect(strippedMetadata.height).toBeLessThanOrEqual(2000)
    expect(Math.max(strippedMetadata.width!, strippedMetadata.height!)).toBeLessThanOrEqual(2000)
  })

  it('rejects non-image bytes with a typed UnsupportedImageError', async () => {
    // A file that is not an image at all — what the upload route gets when someone
    // POSTs a text file or a spoofed content-type. sharp throws a generic Error
    // for this; stripImageMetadata must surface it as a typed, catchable error so
    // the route can answer 400 instead of a cryptic 500.
    const notAnImage = Buffer.from('this is plain text, not an image\n'.repeat(4))

    await expect(stripImageMetadata(notAnImage)).rejects.toBeInstanceOf(UnsupportedImageError)
  })

  it('preserves the original decode failure as the error cause', async () => {
    const notAnImage = Buffer.from('still not an image')

    const error = await stripImageMetadata(notAnImage).catch((e) => e)
    expect(error).toBeInstanceOf(UnsupportedImageError)
    expect((error as UnsupportedImageError).cause).toBeInstanceOf(Error)
  })
})

/**
 * Member uploads are photos. sharp would also take an SVG and hand it to
 * librsvg, which is where sharp's advisory GHSA-wq5f-xc86-pv6w sits, so
 * lib/image.ts switches that decoder off. These tests fail if the switch is
 * removed: every SVG below comes back as a 40x30 JPEG without it.
 */
describe('stripImageMetadata refuses SVG', () => {
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>'

  // The decoder finds an SVG by looking at the bytes, not at a file name or a
  // content-type, and it is generous about what it accepts. A check written in
  // this app that looked for "<svg" at the start of the file would miss most of
  // these, the gzipped one above all.
  const svgInputs: Array<[string, Buffer]> = [
    ['a bare <svg> element', Buffer.from(SVG)],
    ['an XML declaration first', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${SVG}`)],
    ['a byte order mark first', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SVG)])],
    ['2 KB of comment first', Buffer.from(`<!-- ${'x'.repeat(2000)} -->${SVG}`)],
    ['gzip compression (.svgz)', gzipSync(Buffer.from(SVG))],
  ]

  it.each(svgInputs)('rejects an SVG with %s', async (_name, svg) => {
    await expect(stripImageMetadata(svg)).rejects.toBeInstanceOf(UnsupportedImageError)
  })

  it('does not hand XML that only resembles SVG to the SVG decoder', async () => {
    // Not a valid SVG (wrong root element), but close enough that the decoder
    // picks it up and librsvg parses it before saying no ("corrupt header:
    // glib: XML does not have <svg> root"). With the decoder off, sharp finds
    // no loader for these bytes at all, which is the message checked here.
    const almostSvg = Buffer.from(SVG.replace(/svg/g, 'SVG'))

    const error = await stripImageMetadata(almostSvg).catch((e) => e)
    expect(error).toBeInstanceOf(UnsupportedImageError)
    expect(((error as UnsupportedImageError).cause as Error).message).toMatch(
      /unsupported image format/
    )
  })

  it('switches the SVG decoder off for the whole process, not only inside stripImageMetadata', async () => {
    // The switch lives in libvips, so a direct sharp call in the same process
    // refuses SVG too. That is intended. If some later feature needs to
    // rasterise an SVG on the server, this is the test that explains why it
    // cannot do so alongside the upload path.
    await expect(sharp(Buffer.from(SVG)).metadata()).rejects.toThrow(/unsupported image format/)
  })

  it.each(['png', 'webp'] as const)('still accepts a %s photo and returns a JPEG', async (format) => {
    const photo = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 120, b: 200 } },
    })
      [format]()
      .toBuffer()

    const cleaned = await stripImageMetadata(photo)
    const metadata = await sharp(cleaned).metadata()

    expect(metadata.format).toBe('jpeg')
    expect(metadata.width).toBe(64)
    expect(metadata.height).toBe(48)
  })
})
