import { describe, it, expect, vi, beforeEach } from 'vitest'
import sharp from 'sharp'

/**
 * Covers what POST /api/upload/photo does with the file itself, using the real
 * lib/image.ts and the real sharp (only Supabase is replaced).
 *
 * The route lets any `image/*` content-type through to sharp, and sharp decodes
 * SVG through librsvg (advisory GHSA-wq5f-xc86-pv6w). Before lib/image.ts
 * switched that decoder off, a member could upload an SVG and the route stored
 * the rasterised result as a dog photo and answered 303. Photos are the only
 * thing this endpoint is for, so an SVG now gets the same 400 as any other file
 * that is not a readable image, and nothing is stored.
 */

const getUser = vi.fn()
const single = vi.fn()
const countPhotos = vi.fn()
const upload = vi.fn()
const insert = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: (table: string) =>
      table === 'dogs'
        ? { select: () => ({ eq: () => ({ single }) }) }
        : { select: () => ({ eq: countPhotos }), insert },
    storage: { from: () => ({ upload }) },
  }),
}))

const { POST } = await import('@/app/api/upload/photo/route')

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="red"/></svg>'

function uploadRequest(bytes: Buffer, type: string): Request {
  const file = {
    size: bytes.length,
    type,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
  const form = new Map<string, unknown>([
    ['dogId', 'dog-1'],
    ['file', file],
  ])
  return {
    url: 'https://formingpaws.com/api/upload/photo',
    headers: new Headers(),
    formData: async () => form,
  } as unknown as Request
}

beforeEach(() => {
  getUser.mockReset().mockResolvedValue({ data: { user: { id: 'user-1' } } })
  single.mockReset().mockResolvedValue({ data: { owner_id: 'user-1' } })
  countPhotos.mockReset().mockResolvedValue({ count: 0 })
  upload.mockReset().mockResolvedValue({ error: null })
  insert.mockReset().mockResolvedValue({ error: null })
})

describe('POST /api/upload/photo file handling', () => {
  it.each([
    ['image/svg+xml', 'the honest content-type'],
    ['image/png', 'a content-type that claims PNG'],
    ['', 'no content-type'],
  ])('answers 400 to an SVG sent as "%s" (%s) and stores nothing', async (type) => {
    const response = await POST(uploadRequest(Buffer.from(SVG), type))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'That file is not a readable image. Please upload a JPEG, PNG, or WebP.',
    })
    expect(upload).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('stores a PNG photo as a JPEG and redirects to the dog page', async () => {
    const png = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 40, g: 120, b: 200 } },
    })
      .png()
      .toBuffer()

    const response = await POST(uploadRequest(png, 'image/png'))

    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('https://formingpaws.com/dogs/dog-1')
    expect(upload).toHaveBeenCalledTimes(1)
    const [storagePath, stored, options] = upload.mock.calls[0]
    expect(storagePath).toMatch(/^dog-1\/[0-9a-f-]{36}\.jpg$/)
    expect(options).toEqual({ contentType: 'image/jpeg' })
    expect((await sharp(stored as Buffer).metadata()).format).toBe('jpeg')
    expect(insert).toHaveBeenCalledWith({ dog_id: 'dog-1', storage_path: storagePath, position: 0 })
  })
})
