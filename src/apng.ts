import { crc32 } from 'node:zlib'
import sharp from 'sharp'

/** The pictures of an animated PNG. sharp only reads the first one, so this puts all of them together. */
export interface Animation {
  /** Complete pictures as PNG files. */
  frames: Buffer[]
  /** How long each picture is visible, in milliseconds. */
  delay: number[]
  /** How often it plays. 0 means that it never stops. */
  loop: number
}

interface Part {
  type: string
  data: Buffer
}

interface Frame {
  width: number
  height: number
  left: number
  top: number
  /** In milliseconds, also with a fraction. */
  delay: number
  /** What happens to the place of this picture before the next one. */
  after: 'keep' | 'clear' | 'restore'
  /** Mixes with what is there already, instead of replacing it. */
  over: boolean
  data: Buffer[]
}

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
/** Browsers show pictures for 100 ms when they should only be visible for up to 10 ms. */
const TOO_SHORT = 10

function* partsOf(bytes: Buffer): Generator<Part> {
  let offset = SIGNATURE.length
  while (offset + 12 <= bytes.length) {
    const end = offset + 8 + bytes.readUInt32BE(offset)
    if (end > bytes.length) return
    yield { type: bytes.toString('latin1', offset + 4, offset + 8), data: bytes.subarray(offset + 8, end) }
    offset = end + 4
  }
}

export function pngPart(type: string, data: Buffer): Buffer {
  const part = Buffer.alloc(12 + data.length)
  part.writeUInt32BE(data.length, 0)
  part.write(type, 4, 'latin1')
  data.copy(part, 8)
  part.writeUInt32BE(crc32(part.subarray(4, 8 + data.length)), 8 + data.length)
  return part
}

/** Whether a PNG file has more than one picture. */
export function isAnimatedPng(bytes: Buffer): boolean {
  let count = 0
  for (const { type, data } of partsOf(bytes)) {
    if (type === 'acTL') count = data.readUInt32BE(0)
    // A single picture in front of the pixels is the same one that all programs show.
    if (type === 'fcTL' && count === 1) return false
    if (type === 'IDAT') return count > 0
  }
  return false
}

function readFrame(data: Buffer): Frame {
  // From the specification: 0 in the lower half of the fraction means 100.
  const seconds = data.readUInt16BE(20) / (data.readUInt16BE(22) || 100)
  return {
    width: data.readUInt32BE(4),
    height: data.readUInt32BE(8),
    left: data.readUInt32BE(12),
    top: data.readUInt32BE(16),
    delay: seconds * 1000,
    after: (['keep', 'clear', 'restore'] as const)[data[24]!] ?? 'keep',
    over: data[25] === 1,
    data: [],
  }
}

/** Whole milliseconds, without getting faster or slower in the long run. */
function wholeDelays(delays: number[]): number[] {
  let exact = 0
  let written = 0
  return delays.map((delay) => {
    exact += delay
    const whole = Math.round(exact) - written
    // 10.4 ms must not become 10 ms, because browsers would show it for ten times as long.
    const result = delay > TOO_SHORT ? Math.max(TOO_SHORT + 1, whole) : Math.round(delay)
    written += result
    return result
  })
}

/** Reads all pictures of an animated PNG as people see them. */
export async function readAnimatedPng(bytes: Buffer): Promise<Animation> {
  let header: Buffer | undefined
  let loop = 0
  const shared: Buffer[] = []
  const frames: Frame[] = []
  let hasPixels = false
  for (const { type, data } of partsOf(bytes)) {
    if (type === 'IHDR') header = data
    else if (type === 'acTL') loop = data.readUInt32BE(4)
    else if (type === 'fcTL') frames.push(readFrame(data))
    else if (type === 'fdAT') frames.at(-1)?.data.push(data.subarray(4))
    // Without `fcTL` in front, these pixels are only for programs that cannot play animations.
    else if (type === 'IDAT') frames.at(-1)?.data.push(data)
    // The palette, the transparent color and the color profile count for all pictures.
    else if (!hasPixels && type !== 'IEND') shared.push(pngPart(type, data))
    hasPixels ||= type === 'IDAT'
  }
  const usable = frames.filter(({ data }) => data.length > 0)
  if (!header || usable.length === 0) throw new Error('the animation in this PNG file has no pictures')

  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)]
  const canvas = Buffer.alloc(width * height * 4)
  const pictures: Buffer[] = []
  for (const [index, frame] of usable.entries()) {
    const { left, top, over } = frame
    if (left + frame.width > width || top + frame.height > height) {
      throw new Error('a picture of the animation in this PNG file is larger than the file says')
    }
    const size = Buffer.from(header)
    size.writeUInt32BE(frame.width, 0)
    size.writeUInt32BE(frame.height, 4)
    const file = Buffer.concat([
      SIGNATURE,
      pngPart('IHDR', size),
      ...shared,
      pngPart('IDAT', Buffer.concat(frame.data)),
      pngPart('IEND', Buffer.alloc(0)),
    ])
    const pixels = await sharp(file, { limitInputPixels: false })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer()
    // There is nothing to go back to before the first picture.
    const after = index === 0 && frame.after === 'restore' ? 'clear' : frame.after
    const before = after === 'restore' ? Buffer.from(canvas) : undefined
    const row = frame.width * 4
    for (let y = 0; y < frame.height; y++) {
      const target = ((top + y) * width + left) * 4
      if (over) mix(canvas, target, pixels, y * row, row)
      else pixels.copy(canvas, target, y * row, (y + 1) * row)
    }
    // sharp starts later and must not see the next picture, so the pixels are copied into a file now.
    pictures.push(
      await sharp(canvas, { raw: { width, height, channels: 4 }, limitInputPixels: false })
        .png({ compressionLevel: 1 })
        .toBuffer(),
    )
    if (before) before.copy(canvas)
    else if (after === 'clear') {
      for (let y = 0; y < frame.height; y++) {
        const start = ((top + y) * width + left) * 4
        canvas.fill(0, start, start + row)
      }
    }
  }
  return { frames: pictures, delay: wholeDelays(usable.map(({ delay }) => delay)), loop }
}

/** Puts a row of pixels on top of others, which can be transparent as well. */
function mix(canvas: Buffer, target: number, pixels: Buffer, from: number, length: number): void {
  for (let i = 0; i < length; i += 4) {
    const alpha = pixels[from + i + 3]!
    if (alpha === 0) continue
    const at = target + i
    const below = canvas[at + 3]!
    if (alpha === 255 || below === 0) {
      canvas.writeInt32LE(pixels.readInt32LE(from + i), at)
      continue
    }
    const rest = (below * (255 - alpha)) / 255
    const total = alpha + rest
    for (let channel = 0; channel < 3; channel++) {
      canvas[at + channel] = Math.round(
        (pixels[from + i + channel]! * alpha + canvas[at + channel]! * rest) / total,
      )
    }
    canvas[at + 3] = Math.round(total)
  }
}
