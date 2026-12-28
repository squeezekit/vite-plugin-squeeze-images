import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { Cache, digest, safeStem, type Variant } from '@squeezekit/core'
import sharp, { type Sharp } from 'sharp'
import { isAnimatedPng, readAnimatedPng } from './apng.ts'
import { clean } from './clean.ts'
import { hasGaps } from './gif.ts'
import { OptionError, type EncodeOptions } from './options.ts'
import { SEARCH_VERSION, findSmallest, keepDetails, type Trial } from './search.ts'
import type { Pixels } from './similarity.ts'

export type OutputFormat = keyof EncodeOptions
/** GIF files are only read. WebP does the same with much less data. */
export type SourceFormat = OutputFormat | 'gif'

export const MIME: Record<SourceFormat, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
  jxl: 'image/jxl',
  gif: 'image/gif',
}
const EXTENSION: Record<OutputFormat, string> = {
  avif: 'avif',
  webp: 'webp',
  jpeg: 'jpg',
  png: 'png',
  jxl: 'jxl',
}

/**
 * How many threads work on one AVIF. The number changes the bytes of the file, and by
 * default it depends on the computer. Then a laptop and a CI machine would create
 * different file names for the same image, and visitors would download it again.
 */
const THREADS = 4

/** Raise this when animated PNG and WebP files give others than before. */
const ANIMATION_VERSION = 'animation-1'

/** Larger images are compared at a smaller size. */
const COMPARED_PIXELS = 8_000_000

/** sharp can only write JPEG XL when its libvips was built with it. */
export const canWriteJxl = Boolean(
  (sharp.format as unknown as Record<string, typeof sharp.format.webp>).jxl?.output.buffer,
)

/** Fails with an explanation when this sharp cannot write JPEG XL. */
export function checkJxl(): void {
  if (canWriteJxl) return
  throw new OptionError(
    `"jxl" needs a version of sharp that can write JPEG XL. sharp ${sharp.versions.sharp} from npm cannot do that. Remove "jxl" from the formats for now.`,
  )
}

/** What we know about an image file on disk. Width and height are as displayed. */
export interface SourceImage {
  file: string
  hash: string
  bytes: number
  format: SourceFormat
  width: number
  height: number
  animated: boolean
  /** Why no other file can replace it. */
  stays?: string
  /** Carries EXIF, ICC, XMP or IPTC data, so its bytes should not be reused as they are. */
  hasMetadata: boolean
  /** A WebP or AVIF file that lost quality when it was created. */
  compressed: boolean
}

export { digest, type Variant }

/** A file that is only created when a browser asks for it. */
export interface Prepared {
  file: string
  /** Changes when the content of the file does. */
  key: string
  format: OutputFormat
  source: SourceImage
  create(): Promise<Variant>
}

export interface Measure {
  /** Names of settings that must not change, because the user chose them. */
  chosen: Record<OutputFormat, string[]>
  /** Also try many settings for each image to find the smallest file. */
  search: boolean
}

export interface EncoderConfig {
  root: string
  cacheDir: string
  concurrency?: number | undefined
  encode: Required<EncodeOptions>
  /** Settings for a second attempt. The smaller file wins. */
  alternative?: Partial<Record<OutputFormat, Record<string, unknown>>>
  /** Compare each file with its source, and use a better quality when details get lost. */
  measure?: Measure | undefined
  /** Replace files that an earlier build left in the cache. */
  refresh?: boolean
  /** Called before the first search, because it takes long. */
  onSearch?: () => void
  /** Called for every requested variant once its file exists. */
  onVariant?: (variant: Variant) => void
}

/** WebP can be lossless. That is written in the name of the part with the pixels. */
function isLossyWebp(bytes: Buffer): boolean {
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('latin1', offset, offset + 4)
    if (type === 'VP8 ') return true
    if (type === 'VP8L') return false
    const size = bytes.readUInt32LE(offset + 4)
    // Each picture of an animation has its own parts, after 16 bytes about its place and time.
    offset += type === 'ANMF' ? 24 : 8 + size + (size % 2)
  }
  return false
}

/** Some pictures of an animation, to find out which quality all of them need. */
const samplesOf = (count: number): number[] => [
  ...new Set([0, Math.floor(count / 2), count - 1].filter((index) => index >= 0)),
]

/** Encoders put pictures together that look the same, so a picture can have another number then. */
function samePage(page: number, delay: number[], count: number, written: number[]): number {
  if (count === delay.length) return page
  let rest = delay.slice(0, page).reduce((sum, time) => sum + time, 0)
  const found = written.findIndex((time) => (rest -= time) < 0)
  return found === -1 ? count - 1 : found
}

/** Reads the pixels of images with the same size, one below the other. */
async function readPixels(images: Sharp[], hasAlpha: boolean, columns?: number): Promise<Pixels> {
  const parts = await Promise.all(
    images.map(async (image) => {
      // One after the other, because sharp only resizes once.
      const file = await image.png({ compressionLevel: 1 }).toBuffer()
      const flat = sharp(file).toColourspace('srgb')
      if (columns) flat.resize(columns)
      return (hasAlpha ? flat.ensureAlpha() : flat.removeAlpha()).raw().toBuffer({ resolveWithObject: true })
    }),
  )
  const { width, height, channels } = parts[0]!.info
  return {
    data: Buffer.concat(parts.map(({ data }) => data)),
    width,
    height: height * parts.length,
    channels,
  }
}

/** Files that were prepared but may not exist yet, for all instances of the plugin. */
const prepared = new Set<string>()
export const isPrepared = (file: string): boolean => prepared.has(path.normalize(file))

export class Encoder {
  readonly #config: EncoderConfig
  readonly #cache: Cache
  readonly #sources = new Map<string, { stamp: string; image: Promise<SourceImage> }>()
  readonly #prepared = new Map<string, Prepared>()

  constructor(config: EncoderConfig) {
    this.#config = config
    this.#cache = new Cache({
      dir: config.cacheDir,
      concurrency: config.concurrency,
      refresh: config.refresh,
    })
  }

  async inspect(file: string): Promise<SourceImage> {
    const info = await stat(file)
    const stamp = `${info.mtimeMs}:${info.size}`
    const known = this.#sources.get(file)
    if (known?.stamp === stamp) return known.image
    const image = this.#read(file)
    this.#sources.set(file, { stamp, image })
    return image
  }

  async #read(file: string): Promise<SourceImage> {
    const bytes = await readFile(file)
    const meta = await sharp(bytes).metadata()
    const format = (meta.format as string) === 'heif' ? 'avif' : (meta.format as string)
    if (!(format in MIME)) throw new Error(`unsupported image format "${format}"`)
    const turned = (meta.orientation ?? 1) >= 5
    const animated = (meta.pages ?? 1) > 1 || (format === 'png' && isAnimatedPng(bytes))
    // sharp cannot turn all pictures of an animation.
    const canMove = /^(?:gif|png|webp)$/.test(format) && (meta.orientation ?? 1) === 1
    const stays =
      animated && !canMove
        ? 'animated image'
        : format === 'gif' && hasGaps(bytes)
          ? 'a GIF that does not say where it is transparent'
          : undefined
    return {
      file,
      hash: digest(bytes),
      bytes: bytes.length,
      format: format as SourceFormat,
      width: turned ? meta.height : meta.width,
      height: turned ? meta.width : meta.height,
      animated,
      ...(stays && { stays }),
      hasMetadata: Boolean(meta.exif || meta.icc || meta.xmp || meta.iptc),
      compressed: format === 'avif' || (format === 'webp' && isLossyWebp(bytes)),
    }
  }

  /** Encodes an image, or returns the cached result of an earlier build. */
  async encode(source: SourceImage, format: OutputFormat, width: number, quality?: number): Promise<Variant> {
    const { key, name, settings } = this.#describe(source, format, width, quality)
    const done = await this.store(key, name, async () => {
      const input = await readFile(source.file)
      const output = source.animated
        ? await this.#animation(source, input, format, width, settings, quality !== undefined)
        : this.#config.measure && (format !== 'png' || this.#config.measure.search)
          ? await this.#measured(source, input, format, width, settings, quality !== undefined)
          : await this.#smaller(
              sharp(input).autoOrient().resize({ width, withoutEnlargement: true }),
              format,
              settings,
            )
      const sameImage = format === source.format && width === source.width && !source.hasMetadata
      return sameImage && output.length >= input.length ? input : output
    })
    this.#config.onVariant?.(done)
    return done
  }

  /** Decides on the name of a file, but only creates it when `find` leads to it. */
  prepare(source: SourceImage, format: OutputFormat, width: number, quality?: number): string {
    const { key, name } = this.#describe(source, format, width, quality)
    const file = path.join(this.#config.cacheDir, key, name)
    const create = (): Promise<Variant> => this.encode(source, format, width, quality)
    this.#prepared.set(`${key}/${name}`, { file, key, format, source, create })
    prepared.add(file)
    return file
  }

  /** Finds a prepared file by a URL or path that ends with its folder and name. */
  find(url: string): Prepared | undefined {
    const [, tail] = /[/\\]([\da-f]{16}[/\\][^/\\]+)$/.exec(url.split(/[?#]/)[0]!) ?? []
    if (!tail) return undefined
    const name = tail.replace('\\', '/')
    try {
      return this.#prepared.get(name) ?? this.#prepared.get(decodeURIComponent(name))
    } catch {
      return undefined
    }
  }

  /** The folder and name of a file in the cache. They stay the same when the cache is somewhere else. */
  shortName(file: string): string | undefined {
    const [key = '', name, ...rest] = path.relative(this.#config.cacheDir, file).split(path.sep)
    return /^[\da-f]{16}$/.test(key) && name && rest.length === 0 ? `${key}/${name}` : undefined
  }

  /** Finds a file in the cache by a relative URL with its `shortName`. */
  locate(url: string): string | undefined {
    const [, key, name] = /^\.\/([\da-f]{16})\/([^/\\?#]+)(?:\?|$)/.exec(url) ?? []
    if (!key || !name) return undefined
    const names = [name]
    try {
      names.push(decodeURIComponent(name))
    } catch {
      // The name itself contains a percent sign.
    }
    return names.map((known) => path.join(this.#config.cacheDir, key, known)).find((file) => existsSync(file))
  }

  #describe(source: SourceImage, format: OutputFormat, width: number, quality?: number) {
    const { measure } = this.#config
    const settings = { ...this.#config.encode[format], ...(quality && format !== 'png' ? { quality } : {}) }
    const key = digest(
      source.hash,
      format,
      String(width),
      JSON.stringify([settings, this.#config.alternative?.[format]]),
      sharp.versions.sharp ?? '',
      measure ? JSON.stringify([SEARCH_VERSION, measure.search, measure.chosen[format], quality]) : '',
      ...(source.animated && source.format !== 'gif' ? [ANIMATION_VERSION] : []),
    )
    return { key, name: `${safeStem(source.file, 'image')}-${width}w.${EXTENSION[format]}`, settings }
  }

  /** Photos get smaller with lossy frames, and recordings of a screen with lossless ones. */
  async #animation(
    source: SourceImage,
    input: Buffer,
    format: OutputFormat,
    width: number,
    settings: object,
    exact: boolean,
  ): Promise<Buffer> {
    const lossy = source.format === 'webp' && source.compressed
    // The pictures would only lose quality again.
    if (lossy && !exact && format === 'webp' && width === source.width) return clean(input, 'webp')
    const resize = (image: Sharp): Sharp => image.resize({ width, withoutEnlargement: true })
    const all = { animated: true, limitInputPixels: false }
    const still = source.format === 'png' ? await readAnimatedPng(input) : undefined
    const open = (): Sharp => {
      if (!still) return sharp(input, all)
      const { frames } = still
      return frames.length > 1 ? sharp(frames, { ...all, join: { animated: true } }) : sharp(frames[0])
    }
    const base = { minSize: true, ...settings, ...(still && { delay: still.delay, loop: still.loop }) }
    const encode = (changes: object): Promise<Buffer> =>
      this.#write(resize(open()), format, { ...base, ...changes })

    const { measure } = this.#config
    // GIF files only have 256 colors, but the others can have fine details.
    if (measure && source.format !== 'gif') {
      const { delay = [], pages = 1 } = still
        ? { delay: still.delay, pages: still.frames.length }
        : await sharp(input).metadata()
      const samples = samplesOf(pages)
      const originals = samples.map((page) =>
        resize(still ? sharp(still.frames[page]) : sharp(input, { page })),
      )
      const { hasAlpha, height } = await sharp(input).metadata()
      const pixels = width * ((height * width) / source.width) * samples.length
      const columns =
        pixels > COMPARED_PIXELS ? Math.ceil(width * Math.sqrt(COMPARED_PIXELS / pixels)) : undefined
      const alpha = still !== undefined || hasAlpha
      const kept = await keepDetails({
        format,
        settings: base,
        fixed: new Set([...measure.chosen[format], ...(exact ? ['quality'] : [])]),
        original: await readPixels(originals, alpha, columns),
        lossy,
        encode,
        // Mistakes add up from one picture to the next, so only the finished animation shows them.
        decode: async (file) => {
          const written = await sharp(file).metadata()
          const found = samples.map((page) => samePage(page, delay, written.pages ?? 1, written.delay ?? []))
          return readPixels(
            found.map((page) => sharp(file, { page })),
            alpha,
            columns,
          )
        },
      })
      return kept.file
    }

    const attempts = 'lossless' in settings || lossy ? [{}] : [{}, { lossless: true }]
    const files = await Promise.all(attempts.map(encode))
    return files.reduce((best, file) => (file.length < best.length ? file : best))
  }

  async #write(image: Sharp, format: OutputFormat, settings: object): Promise<Buffer> {
    if (format === 'jxl') checkJxl()
    // This counts for the whole process, so another tool may have changed it.
    sharp.concurrency(THREADS)
    return image[format](settings).toBuffer()
  }

  async #smaller(image: Sharp, format: OutputFormat, settings: object): Promise<Buffer> {
    const second = this.#config.alternative?.[format]
    const file = await this.#write(image.clone(), format, settings)
    if (!second) return file
    const other = await this.#write(image, format, { ...settings, ...second })
    return other.length < file.length ? other : file
  }

  /** Compares files with the source. `exact` means that the quality was chosen for this image. */
  async #measured(
    source: SourceImage,
    input: Buffer,
    format: OutputFormat,
    width: number,
    settings: object,
    exact: boolean,
  ): Promise<Buffer> {
    const { chosen, search } = this.#config.measure!
    if (search) this.#config.onSearch?.()
    // Every attempt starts from the same small image, so the source is only read once.
    const image = sharp(input).autoOrient().resize({ width, withoutEnlargement: true })
    const resized = await image.png({ compressionLevel: 1 }).toBuffer()
    const { hasAlpha, width: columns, height: rows } = await sharp(resized).metadata()
    // Single pixels do not matter in huge images, and comparing them would need a lot of memory.
    let shrink = 1
    while ((columns * rows) / shrink ** 2 > COMPARED_PIXELS) shrink *= 2
    const pixels = (file: Buffer): Promise<Pixels> =>
      readPixels([sharp(file)], hasAlpha, shrink > 1 ? Math.ceil(columns / shrink) : undefined)
    const trial: Trial = {
      format,
      settings: { ...settings },
      fixed: new Set([...chosen[format], ...(exact ? ['quality'] : [])]),
      original: await pixels(resized),
      lossy: source.compressed || source.format === 'jpeg',
      encode: (changes) => this.#write(sharp(resized), format, changes),
      decode: pixels,
    }
    const kept = await keepDetails(trial, this.#config.alternative?.[format])
    return search ? findSmallest(trial, kept) : kept.file
  }

  /** Creates a file in the cache, unless this or an earlier build already did. The key identifies its content. */
  store(key: string, name: string, create: () => Promise<Buffer>): Promise<Variant> {
    return this.#cache.store(key, name, create)
  }
}
