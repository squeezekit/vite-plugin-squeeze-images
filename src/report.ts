import { Messages, formatBytes } from '@squeezekit/core'
import type { Logger } from 'vite'
import type { FormatSet } from './picture.ts'
import type { SourceImage } from './encoder.ts'
import type { ResolvedOptions } from './options.ts'

const NAME = '@squeezekit/vite-plugin-squeeze-images'
const SERVER_RECIPE =
  'https://github.com/squeezekit/vite-plugin-squeeze-images/blob/main/docs/recipes.md#prerendered-and-server-rendered-sites'

export interface NamedFile {
  name: string
  bytes: number
}

interface Entry {
  before: number
  after: number
  files: Set<string>
}

function alreadyCompressed(files: string[]): string {
  const [first, second, third, ...rest] = files
  const list =
    [first, second, third].filter(Boolean).join(', ') + (rest.length > 0 ? ` and ${rest.length} more` : '')
  const [subject, them] = files.length === 1 ? ['This image was', 'it'] : ['These images were', 'them']
  return (
    `${subject} already compressed, and converting ${them} again loses quality: ${list}. ` +
    'Use the original PNG or JPEG if you have it. Turn this warning off with "sourceWarning: false".'
  )
}

function alsoCopied(files: Map<string, number>): string {
  const total = [...files.values()].reduce((sum, bytes) => sum + bytes, 0)
  const [first, second, third, ...rest] = [...files.keys()].toSorted()
  const list =
    [first, second, third].filter(Boolean).join(', ') + (rest.length > 0 ? ` and ${rest.length} more` : '')
  return (
    `The app also contains the originals of images in the public folder (${formatBytes(total)}): ${list}. ` +
    'Vite copies that folder as it is. Move the images next to your code to leave the originals out.'
  )
}

/** Collects what happened during a build and prints it once at the end. */
export class Report extends Messages {
  readonly #images = new Map<string, Entry>()
  readonly #icons = new Map<string, Map<string, number>>()
  readonly #compressed = new Set<string>()
  readonly #copied = new Map<string, number>()
  readonly #public = new Map<string, { before: number; after: number }>()
  #searching = false

  constructor(root: string, logger: Logger, level: ResolvedOptions['report']) {
    super(NAME, root, logger, level)
  }

  optimized(image: Pick<SourceImage, 'file' | 'bytes'>, sets: Pick<FormatSet, 'candidates'>[]): void {
    const best = sets.find((set) => set.candidates.length > 0)?.candidates.at(-1)
    if (!best) return
    const entry = this.#images.get(image.file) ?? {
      before: image.bytes,
      after: image.bytes,
      files: new Set(),
    }
    entry.after = Math.min(entry.after, best.bytes)
    for (const set of sets)
      for (const { file } of set.candidates) if (file !== image.file) entry.files.add(file)
    this.#images.set(image.file, entry)
  }

  /** Lists files that were created from the icon of a site. */
  icon(source: string, files: NamedFile[]): void {
    const known = this.#icons.get(source) ?? new Map<string, number>()
    for (const { name, bytes } of files) known.set(name, bytes)
    this.#icons.set(source, known)
  }

  /** Remembers an image that lost quality before it was used here. Dev says so at once. */
  compressed(file: string, now: boolean): void {
    if (now) this.warn(alreadyCompressed([this.relative(file)]))
    else this.#compressed.add(this.relative(file))
  }

  /** Remembers an original that is a part of an app next to its smaller version. */
  copied({ file, bytes }: Pick<SourceImage, 'file' | 'bytes'>): void {
    this.#copied.set(this.relative(file), bytes)
  }

  /** Remembers an image in `public/` that got smaller under its own name. */
  inPublic(file: string, before: number, after: number): void {
    this.#public.set(file, { before, after })
  }

  /** Explains once why encoding takes so long. */
  searching(): void {
    if (this.#searching || this.level === false) return
    this.#searching = true
    this.info(
      `Trying many settings for each image, because "effort" is "paranoid". ` +
        'This can take minutes. The next build uses the results from the cache.',
    )
  }

  /** `written` is false for a build that only refers to image files, like most server builds. */
  print(written = true): void {
    if (this.level !== false && this.#compressed.size > 0) {
      this.warn(alreadyCompressed([...this.#compressed].toSorted()))
    }
    this.#compressed.clear()
    if (this.level !== false && this.#copied.size > 0) this.warn(alsoCopied(this.#copied))
    this.#copied.clear()
    const changes = this.#images.size + this.reasons.size + this.#icons.size + this.#public.size
    if (this.level === false || changes === 0) return
    const lines: string[] = []
    if (this.level === 'verbose') {
      for (const [file, { before, after, files }] of this.#images) {
        lines.push(
          `  ${this.relative(file)}  ${formatBytes(before)} -> ${formatBytes(after)}  (${files.size} files)`,
        )
      }
      for (const [where, reason] of this.reasons) lines.push(`  skipped ${where}: ${reason}`)
    }
    const entries = [...this.#images.values()]
    if (entries.length > 0) {
      const before = entries.reduce((sum, entry) => sum + entry.before, 0)
      const after = entries.reduce((sum, entry) => sum + entry.after, 0)
      const saved = Math.round((1 - after / before) * 100)
      const images = `${entries.length} image${entries.length === 1 ? '' : 's'}`
      const files = new Set(entries.flatMap((entry) => [...entry.files])).size
      lines.unshift(
        `${images} -> ${files} files, ${formatBytes(before)} -> ${formatBytes(after)} at full size (-${saved}%), ` +
          `${this.counts.created} encoded, ${this.counts.cached} from cache`,
      )
      if (!written && files > 0) {
        lines.push(
          '  This server build does not write the image files. That is fine for images that the client build ' +
            `has too. Images that only the server uses will be missing: ${SERVER_RECIPE}`,
        )
      }
    } else if (lines.length > 0) lines.unshift('no images optimized')
    const icons = [...this.#icons].map(([source, files]) => {
      const total = [...files.values()].reduce((sum, bytes) => sum + bytes, 0)
      const list = [...files].map(([name, bytes]) => `\n  ${name}  ${formatBytes(bytes)}`)
      const count = `${files.size} icon${files.size === 1 ? '' : 's'}`
      return `${this.relative(source)} -> ${count}, ${formatBytes(total)}${this.level === 'verbose' ? list.join('') : ''}`
    })
    for (const line of icons) this.info(line)
    if (this.#public.size > 0) this.info(this.#publicLines())
    if (lines.length > 0) this.info(lines.join('\n'))
    this.#images.clear()
    this.clear()
    this.#icons.clear()
    this.#public.clear()
  }

  #publicLines(): string {
    const files = [...this.#public].toSorted(([a], [b]) => (a < b ? -1 : 1))
    const total = (key: 'before' | 'after'): number => files.reduce((sum, [, file]) => sum + file[key], 0)
    const change = (before: number, after: number): string =>
      `${formatBytes(before)} -> ${formatBytes(after)}`
    const images = `${files.length} image${files.length === 1 ? '' : 's'} in public/`
    const list = files.map(
      ([file, { before, after }]) => `\n  ${this.relative(file)}  ${change(before, after)}`,
    )
    return `${images}  ${change(total('before'), total('after'))}${this.level === 'verbose' ? list.join('') : ''}`
  }
}
