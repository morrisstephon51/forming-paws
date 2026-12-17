// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { gzipSync } from 'node:zlib'
import sharp from 'sharp'
// A Next.js internal, imported on purpose: it is the code that turns the SVG
// decoder back on in a running server. If a Next upgrade moves or renames it,
// this import fails loudly, which is the moment to re-read getSharp() there.
import { optimizeImage } from 'next/dist/server/image-optimizer'
import { looksLikePhoto, stripImageMetadata, UnsupportedImageError } from '@/lib/image'

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>'
)

const png = () =>
  sharp({ create: { width: 64, height: 48, channels: 3, background: '#286' } }).png().toBuffer()

/** What `next/image` does the first time it resizes a picture in this process. */
const runNextImageOnce = async () =>
  optimizeImage({ buffer: await png(), contentType: 'image/webp', quality: 75, width: 32 })

const svgDecoder = {
  on: () => sharp.unblock({ operation: ['VipsForeignLoadSvg'] }),
  off: () => sharp.block({ operation: ['VipsForeignLoadSvg'] }),
  /** Asks sharp directly, the way any other code in the server process could. */
  isOn: () =>
    sharp(SVG)
      .metadata()
      .then(
        (m) => m.format === 'svg',
        () => false
      ),
}

/**
 * lib/image.ts keeps SVG away from librsvg in two ways, and next/image undoes
 * one of them: the first time it optimises a picture it switches sharp's SVG
 * decoder back on for the whole process. These tests hold each of the two to
 * account separately, so removing either one turns something red.
 */
describe('the upload path and next/image share one copy of sharp', () => {
  afterEach(() => svgDecoder.off())

  it('still refuses SVG after next/image has optimised a picture in the same process', async () => {
    await expect(stripImageMetadata(SVG)).rejects.toBeInstanceOf(UnsupportedImageError)
    await runNextImageOnce()
    await expect(stripImageMetadata(SVG)).rejects.toBeInstanceOf(UnsupportedImageError)
    await expect(stripImageMetadata(gzipSync(SVG))).rejects.toBeInstanceOf(UnsupportedImageError)
  })

  it('refuses SVG by its leading bytes even while the SVG decoder is switched on', async () => {
    svgDecoder.on()
    expect(await svgDecoder.isOn()).toBe(true) // control: sharp really would decode it now

    for (const svg of [SVG, gzipSync(SVG), Buffer.concat([Buffer.from('<?xml version="1.0"?>\n'), SVG])]) {
      await expect(stripImageMetadata(svg)).rejects.toBeInstanceOf(UnsupportedImageError)
    }

    // The refusals above did not come from the switch: it is still on.
    expect(await svgDecoder.isOn()).toBe(true)
  })

  it('switches the SVG decoder off again before every decode', async () => {
    svgDecoder.on()
    expect(await svgDecoder.isOn()).toBe(true)

    const cleaned = await stripImageMetadata(await png())

    expect((await sharp(cleaned).metadata()).format).toBe('jpeg')
    expect(await svgDecoder.isOn()).toBe(false)
  })
})

/**
 * A file can start like a photo and carry SVG text after the header. The
 * leading-byte check must let such a file through only if libvips then does
 * not take it for SVG. This builds such files, keeps the ones the check lets
 * through, and gives them straight to sharp with the SVG decoder switched ON,
 * in each state a server can be in: as sharp starts, and as next/image leaves
 * it (every decoder off except a named few, SVG among them; the AVIF decoder
 * is one of the few only when Next judges it safe, so both cases are run).
 */
describe('files that start like a photo and carry SVG', () => {
  afterEach(() => svgDecoder.off())

  const text = (s: string) => Buffer.from(s, 'latin1')
  const svgBodies = [
    SVG,
    text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>'),
    text('\n\n   <SVG xmlns="http://www.w3.org/2000/svg" width="40" height="30"></SVG>'),
  ]
  const gaps = ['', ' ', '\n', '<!-- x -->', ' '.repeat(40)].map(text)
  const headers: Buffer[] = [
    ...[0xe0, 0xe1, 0xdb, 0x20, 0x3c].map((marker) => Buffer.from([0xff, 0xd8, 0xff, marker])),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ...['AAAA', '    ', '<svg', 'AAA\x00', '<sv\x00', '\x00\x00\x00\x00'].flatMap((size) =>
      ['', 'VP8 ', 'VP8L', 'VP8X', '<svg'].map((chunk) => text(`RIFF${size}WEBP${chunk}`))
    ),
    ...['GIF87a', 'GIF89a'].flatMap((v) => ['', '  ', '((', '<svg'].map((rest) => text(v + rest))),
    ...['II*\x00', 'MM\x00*'].flatMap((h) => ['', '\x08\x00\x00\x00', '    '].map((rest) => text(h + rest))),
    // BigTIFF, then the same four bytes with a space where the zero byte belongs.
    ...['II+\x00', 'MM\x00+', 'II+ ', 'MM +'].flatMap((h) =>
      ['', '\x08\x00\x00\x00', '\x00\x08\x00\x00', '    '].map((rest) => text(h + rest))
    ),
    ...['avif', 'heic', 'mif1'].flatMap((brand) =>
      ['\x00\x00\x00\x1c', '\x00\x00\x01\x00', '    ', 'AAAA', '<svg', '\x00   ', ' \x00  '].map((size) =>
        text(`${size}ftyp${brand}`)
      )
    ),
  ]
  const files = headers.flatMap((h) => gaps.flatMap((g) => svgBodies.map((b) => Buffer.concat([h, g, b]))))

  /** Did sharp hand the file to the SVG decoder? Either it decoded, or the XML parser complained. */
  const reachedSvgDecoder = (file: Buffer) =>
    sharp(file)
      .metadata()
      .then(
        (m) => m.format === 'svg',
        (e: Error) => /xml|svg|rsvg/i.test(e.message)
      )

  // The calls getSharp() makes in next/dist/server/image-optimizer.js.
  const nextImage = (withAvif: boolean) => () => {
    sharp.block({ operation: ['VipsForeignLoad'] })
    sharp.unblock({
      operation: [
        'VipsForeignLoadJpeg',
        'VipsForeignLoadNsgif',
        'VipsForeignLoadPng',
        'VipsForeignLoadSvg',
        'VipsForeignLoadTiff',
        'VipsForeignLoadWebp',
        ...(withAvif ? ['VipsForeignLoadHeif'] : []),
      ],
    })
  }
  const decoders = {
    asSharpStarts: () => sharp.unblock({ operation: ['VipsForeignLoad'] }),
    asNextImageLeavesThem: nextImage(true),
    asNextImageLeavesThemWithoutAvif: nextImage(false),
  }
  afterEach(() => decoders.asSharpStarts())

  it.each(['asSharpStarts', 'asNextImageLeavesThem', 'asNextImageLeavesThemWithoutAvif'] as const)(
    'none that the leading-byte check lets through reaches the SVG decoder (decoders %s)',
    async (state) => {
      const letThrough = files.filter(looksLikePhoto)
      const refused = files.filter((f) => !looksLikePhoto(f))
      // Both groups must be there, or the test is not testing anything.
      expect(letThrough.length).toBeGreaterThan(100)
      expect(refused.length).toBeGreaterThan(100)

      decoders[state]()
      svgDecoder.on()
      expect(await svgDecoder.isOn()).toBe(true)

      // Control: the question can be answered "yes". A made-up AVIF header with
      // a text size field is one the check refuses, and sharp does send it to
      // the XML parser. If this stops holding after a libvips upgrade,
      // reachedSvgDecoder needs another look before the assertion below means
      // anything.
      const madeUpAvif = text('    ftypavif<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>')
      expect(looksLikePhoto(madeUpAvif)).toBe(false)
      expect(await reachedSvgDecoder(madeUpAvif)).toBe(true)

      const reached: string[] = []
      for (const file of letThrough) {
        if (await reachedSvgDecoder(file)) reached.push(JSON.stringify(file.subarray(0, 16).toString('latin1')))
      }
      expect(reached).toEqual([])
    }
  )
})
