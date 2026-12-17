import { describe, it, expect } from 'vitest'
import { gzipSync } from 'node:zlib'
import sharp from 'sharp'
import { looksLikePhoto, stripImageMetadata, UnsupportedImageError } from '@/lib/image'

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
 * librsvg, which is where sharp's advisory GHSA-wq5f-xc86-pv6w sits. lib/image.ts
 * refuses a file that does not start like a photo before sharp is given it.
 * These tests fail if that check is removed. (What happens to the libvips
 * switch when next/image runs is in image-svg-decoder.test.ts.)
 */
describe('stripImageMetadata refuses SVG', () => {
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>'

  // The decoder finds an SVG by looking at the bytes, not at a file name or a
  // content-type, and it is generous about what it accepts. A check that looked
  // for "<svg" at the start of the file would miss most of these, the gzipped
  // one above all. So the check asks the opposite question: does the file
  // start like a photo?
  const svgInputs: Array<[string, Buffer]> = [
    ['a bare <svg> element', Buffer.from(SVG)],
    ['an XML declaration first', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n${SVG}`)],
    ['a byte order mark first', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(SVG)])],
    ['2 KB of comment first', Buffer.from(`<!-- ${'x'.repeat(2000)} -->${SVG}`)],
    ['gzip compression (.svgz)', gzipSync(Buffer.from(SVG))],
    ['XML that only resembles SVG (wrong root element)', Buffer.from(SVG.replace(/svg/g, 'SVG'))],
  ]

  it.each(svgInputs)('rejects an SVG with %s, before sharp is asked', async (_name, svg) => {
    expect(looksLikePhoto(svg)).toBe(false)

    const error = await stripImageMetadata(svg).catch((e) => e)
    expect(error).toBeInstanceOf(UnsupportedImageError)
    // The message is the check's own, not one of sharp's: sharp never saw the file.
    expect(((error as UnsupportedImageError).cause as Error).message).toMatch(/does not start like/)
  })

  it.each(['jpeg', 'png', 'webp', 'gif', 'tiff'] as const)(
    'still accepts a %s photo and returns a JPEG',
    async (format) => {
      const photo = await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 120, b: 200 } },
      })
        [format]()
        .toBuffer()

      expect(looksLikePhoto(photo)).toBe(true)
      const cleaned = await stripImageMetadata(photo)
      const metadata = await sharp(cleaned).metadata()

      expect(metadata.format).toBe('jpeg')
      expect(metadata.width).toBe(64)
      expect(metadata.height).toBe(48)
    }
  )

  // BigTIFF is TIFF with 8-byte offsets and its own version number (43, not
  // 42), so its four leading bytes differ from classic TIFF's. sharp decoded it
  // on this path before the leading-byte check existed, so the check takes it.
  it.each<[string, () => Buffer | Promise<Buffer>]>([
    [
      'written by sharp',
      () =>
        sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 120, b: 200 } } })
          .tiff({ bigtiff: true })
          .toBuffer(),
    ],
    ['built by hand, low byte first', () => tinyBigTiff('II', 64, 48)],
    ['built by hand, high byte first', () => tinyBigTiff('MM', 64, 48)],
  ])('still accepts a BigTIFF photo (%s) and returns a JPEG', async (_name, make) => {
    const photo = await make()

    // Control: the file is BigTIFF, not classic TIFF under another name.
    expect([photo.readUInt16LE(2), photo.readUInt16BE(2)]).toContain(43)
    expect(looksLikePhoto(photo)).toBe(true)
    const metadata = await sharp(await stripImageMetadata(photo)).metadata()

    expect(metadata.format).toBe('jpeg')
    expect(metadata.width).toBe(64)
    expect(metadata.height).toBe(48)
  })
})

/**
 * The smallest BigTIFF libtiff reads: one uncompressed strip of 8-bit grey
 * pixels. sharp only writes the low-byte-first form, so the other byte order
 * has to be made here.
 */
function tinyBigTiff(order: 'II' | 'MM', width: number, height: number): Buffer {
  const le = order === 'II'
  const u16 = (n: number) => {
    const b = Buffer.alloc(2)
    if (le) b.writeUInt16LE(n)
    else b.writeUInt16BE(n)
    return b
  }
  const u64 = (n: number) => {
    const b = Buffer.alloc(8)
    if (le) b.writeBigUInt64LE(BigInt(n))
    else b.writeBigUInt64BE(BigInt(n))
    return b
  }
  const pixels = Buffer.alloc(width * height, 0x80)
  const SHORT = 3
  const LONG8 = 16
  // A value that fits is stored at the start of the entry's 8-byte value field.
  const entry = (tag: number, type: number, value: number) => {
    const field = type === SHORT ? Buffer.concat([u16(value), Buffer.alloc(6)]) : u64(value)
    return Buffer.concat([u16(tag), u16(type), u64(1), field])
  }
  const header = Buffer.concat([Buffer.from(order, 'latin1'), u16(43), u16(8), u16(0), u64(16 + pixels.length)])
  const entries = [
    entry(256, SHORT, width), // ImageWidth
    entry(257, SHORT, height), // ImageLength
    entry(258, SHORT, 8), // BitsPerSample
    entry(259, SHORT, 1), // Compression: none
    entry(262, SHORT, 1), // PhotometricInterpretation: black is zero
    entry(273, LONG8, 16), // StripOffsets: the pixels follow the header
    entry(277, SHORT, 1), // SamplesPerPixel
    entry(278, SHORT, height), // RowsPerStrip
    entry(279, LONG8, pixels.length), // StripByteCounts
  ]
  return Buffer.concat([header, pixels, u64(entries.length), ...entries, u64(0)])
}

describe('looksLikePhoto', () => {
  it('takes a real AVIF file', async () => {
    // Only the leading bytes are checked here, so this test does not depend
    // on which decoders are switched on in the process it runs in.
    const avif = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#286' },
    })
      .avif()
      .toBuffer()

    expect(avif.subarray(4, 8).toString('latin1')).toBe('ftyp')
    expect(looksLikePhoto(avif)).toBe(true)
  })

  const text = (s: string) => Buffer.from(s, 'latin1')

  // The two header forms sharp does not write itself, so no test above makes one.
  it.each<[string, Buffer]>([
    ['an older GIF (GIF87a)', text('GIF87a\x40\x00\x30\x00')],
    ['a TIFF with the high byte first', Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08])],
    ['a BigTIFF with the low byte first', Buffer.from([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00])],
    ['a BigTIFF with the high byte first', Buffer.from([0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08, 0x00, 0x00])],
  ])('takes the header of %s', (_name, bytes) => {
    expect(looksLikePhoto(bytes)).toBe(true)
  })

  it.each<[string, Buffer]>([
    ['an empty file', Buffer.alloc(0)],
    ['one byte', Buffer.from([0xff])],
    ['plain text', text('hello, this is not an image')],
    ['a PDF', text('%PDF-1.7\n')],
    ['a BMP', text('BM\x36\x00\x00\x00')],
    ['a zip', Buffer.from([0x50, 0x4b, 0x03, 0x04])],
    ['gzip of anything', gzipSync(text('anything'))],
    ['HTML', text('<!doctype html><html></html>')],
    // Headers made to look like a photo while the whole start of the file stays
    // text. libvips takes a buffer for SVG when everything before its "<svg"
    // is valid UTF-8 with no zero byte, so these are the shapes that could
    // carry SVG past a looser check.
    ['RIFF....WEBP with a text size field', text('RIFFAAAAWEBP<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['....ftypavif with a text size field', text('    ftypavif<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['....ftypheic with a text size field', text('AAAAftypheic<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['II* with a space where TIFF has its zero byte', text('II* <svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['MM + with a space where BigTIFF has its zero byte', text('MM +<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['RIFF with no WEBP', text('RIFF\x10\x00\x00\x00WAVEfmt ')],
  ])('refuses %s', (_name, bytes) => {
    expect(looksLikePhoto(bytes)).toBe(false)
  })
})
