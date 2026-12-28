import { promisify } from 'node:util'
import { deflate, inflate } from 'node:zlib'
import sharp from 'sharp'
import { pngPart } from './apng.ts'

/** Part of the cache key. Raise it when the same file gives another result. */
export const CLEAN_VERSION = 'clean-1'

interface Part {
  type: string
  start: number
  end: number
}

/** Text, dates, thumbnails and the place of a photo. `iDOT` only describes how Apple packed the pixels. */
const PNG_NOTES = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'iDOT', 'caBX'])
/** The gamma that images without a profile have anyway. */
const USUAL_GAMMA = 45455

const deflateAsync = promisify(deflate) as (data: Buffer, options: object) => Promise<Buffer>
const inflateAsync = promisify(inflate) as (data: Buffer) => Promise<Buffer>

function pngParts(bytes: Buffer): Part[] | undefined {
  const parts: Part[] = []
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (end > bytes.length) return undefined
    parts.push({ type, start: offset, end })
    if (type === 'IEND') return parts
    offset = end
  }
  return undefined
}

const pixelsOf = (file: Buffer): Promise<Buffer> =>
  sharp(file).toColourspace('srgb').ensureAlpha().raw().toBuffer()

/** Packs the pixels again with sharp. Only keeps files in which every single number is the same. */
async function repack(bytes: Buffer): Promise<Buffer[]> {
  const original = await pixelsOf(bytes)
  const attempts = [
    { compressionLevel: 9 },
    { compressionLevel: 9, adaptiveFiltering: true },
    { compressionLevel: 9, palette: true, quality: 100, effort: 10, dither: 0 },
  ]
  const files = await Promise.all(attempts.map((settings) => sharp(bytes).png(settings).toBuffer()))
  const same = await Promise.all(files.map(async (file) => original.equals(await pixelsOf(file))))
  return files.filter((_, i) => same[i])
}

async function cleanPng(bytes: Buffer): Promise<Buffer | undefined> {
  const { orientation = 1 } = await sharp(bytes).metadata()
  const parts = pngParts(bytes)
  // Not all browsers turn a PNG file, so nobody knows how this one should look.
  if (!parts || orientation > 1) return undefined
  const kept = parts.filter(({ type }) => !PNG_NOTES.has(type))
  const isMoving = parts.some(({ type }) => type === 'acTL')
  const isPixels = ({ type }: Part): boolean => type === 'IDAT'
  const copy = ({ start, end }: Part): Buffer => bytes.subarray(start, end)
  const signature = bytes.subarray(0, 8)
  const files: Buffer[] = [Buffer.concat([signature, ...kept.map(copy)])]
  if (isMoving) return files[0]

  // The same rows, only compressed better. This works for every kind of PNG.
  const data = kept.filter(isPixels).map(({ start, end }) => bytes.subarray(start + 8, end - 4))
  const rows = await inflateAsync(Buffer.concat(data))
  const first = kept.findIndex(isPixels)
  const packed = pngPart('IDAT', await deflateAsync(rows, { level: 9, memLevel: 9 }))
  const others = kept.map((part, i) => (i === first ? packed : isPixels(part) ? Buffer.alloc(0) : copy(part)))
  files.push(Buffer.concat([signature, ...others]))

  const has = (type: string): boolean => kept.some((part) => part.type === type)
  const gamma = kept.find(({ type }) => type === 'gAMA')
  const isUsual = gamma && Math.abs(bytes.readUInt32BE(gamma.start + 8) - USUAL_GAMMA) <= 500
  // Browsers ignore gamma and `cHRM` next to `sRGB`.
  const isPlain = !has('iCCP') && !has('cICP') && (has('sRGB') || (!has('cHRM') && (!gamma || isUsual)))
  const bits = bytes[24]!
  if (isPlain && bits <= 8) files.push(...(await repack(bytes)))
  return files.reduce((best, file) => (file.length < best.length ? file : best))
}

/** An EXIF part that only says how a photo is turned. */
function orientationPart(orientation: number): Buffer {
  const part = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000000000000000000', 'hex')
  part[28] = orientation
  return part
}

async function cleanJpeg(bytes: Buffer): Promise<Buffer | undefined> {
  const { orientation = 1 } = await sharp(bytes).metadata()
  const kept = [bytes.subarray(0, 2)]
  let turned = orientation > 1
  let offset = 2
  while (offset + 4 <= bytes.length) {
    const marker = bytes[offset + 1]!
    // Everything from here on is the picture itself.
    if (bytes[offset] === 0xff && marker === 0xda) return Buffer.concat([...kept, bytes.subarray(offset)])
    if (bytes[offset] !== 0xff || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9)) return undefined
    const end = offset + 2 + bytes.readUInt16BE(offset + 2)
    const part = bytes.subarray(offset, end)
    const name = part.toString('latin1', 4, 36)
    // Photos for HDR screens have a second picture at the end, and this list says where it is.
    if (marker === 0xe2 && name.startsWith('MPF\0')) return undefined
    const isExif = marker === 0xe1 && name.startsWith('Exif\0')
    const isNote =
      isExif ||
      (marker === 0xe1 && name.startsWith('http://ns.adobe.com/')) ||
      // Photoshop, and comments.
      marker === 0xed ||
      marker === 0xfe
    if (isExif && turned) {
      kept.push(orientationPart(orientation))
      turned = false
    } else if (!isNote) kept.push(part)
    offset = end
  }
  return undefined
}

async function cleanWebp(bytes: Buffer): Promise<Buffer | undefined> {
  const { orientation = 1 } = await sharp(bytes).metadata()
  // The same as for PNG files.
  if (orientation > 1) return undefined
  const kept: Buffer[] = []
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('latin1', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const part = Buffer.from(bytes.subarray(offset, offset + 8 + size + (size % 2)))
    // These two flags say that the file has EXIF and XMP data.
    if (type === 'VP8X') part[8]! &= ~0b1100
    if (type !== 'EXIF' && type !== 'XMP ') kept.push(part)
    offset += part.length
    if (part.length < 8 + size) return undefined
  }
  const output = Buffer.concat([bytes.subarray(0, 12), ...kept])
  output.writeUInt32LE(output.length - 8, 4)
  return output
}

const CLEANERS: Record<string, (bytes: Buffer) => Promise<Buffer | undefined>> = {
  png: cleanPng,
  jpeg: cleanJpeg,
  webp: cleanWebp,
}

/**
 * Makes a file smaller without a change to any pixel: removes metadata, and packs PNG files
 * better. Color profiles stay. Returns the file itself when there is nothing to gain.
 */
export async function clean(bytes: Buffer, format: string): Promise<Buffer> {
  const output = await CLEANERS[format]?.(bytes)
  return output && output.length < bytes.length ? output : bytes
}
