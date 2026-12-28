import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Context } from './context.ts'
import type { Variant } from './encoder.ts'
import { ICO_LIMIT, IconMaker, TOUCH_SIZE, readIcon, type IconSource } from './icons.ts'
import type { FaviconOptions } from './options.ts'
import { Skip, planWidths } from './picture.ts'
import type { ResolveRequest } from './resolve.ts'
import {
  PREFIX,
  checkLink,
  explain,
  find,
  hasRel,
  lineAt,
  removal,
  type Dialect,
  type Edit,
  type Job,
  type Tag,
} from './rewrite.ts'

/** What the icons of one file need when the output is written. */
export interface PageIcons {
  /** The generated ICO file, for requests to `/favicon.ico`. */
  ico?: string
  /** Web app manifests in the public folder, with the icon they can use. */
  manifests: Map<string, IconSource>
}

const ICONS: NonNullable<ResolveRequest['only']> = {
  pattern: /\.(?:svg|png|jpe?g|webp|avif|ico)$/i,
  name: 'SVG, PNG, JPEG, WebP, AVIF or ICO',
}
const MANIFESTS: NonNullable<ResolveRequest['only']> = {
  pattern: /\.(?:json|webmanifest)$/i,
  name: 'JSON or WEBMANIFEST',
}
/** Android uses the small one on the home screen and the large one while an app starts. */
const MANIFEST_SIZES = [192, 512]

/** Whether a link is for the icons of a site. */
export const isIconLink = (link: Tag): boolean => isIcon(link) || isTouchIcon(link) || isManifest(link)

const isIcon = (link: Tag): boolean => hasRel(link, /^icon$/i)
const isTouchIcon = (link: Tag): boolean => hasRel(link, /^apple-touch-icon(?:-precomposed)?$/i)
const isManifest = (link: Tag): boolean => hasRel(link, /^manifest$/i)

const square = (size: number): string => `${size}x${size}`

/** The size an author wrote, when it is a single one. */
function declaredSize(link: Tag): number | undefined {
  const [, width, height] = /^\s*(\d+)x(\d+)\s*$/i.exec(find(link, 'sizes')?.value ?? '') ?? []
  return width && width === height ? Number(width) : undefined
}

/** The colors a visitor chose for all websites. An empty one means that the link is for both. */
type Scheme = 'light' | 'dark' | ''

/** Undefined for media that say something else, for example the size of the window. */
function schemeOf(link: Tag): Scheme | undefined {
  const media = find(link, 'media')?.value ?? ''
  if (/^\s*(?:all\s*)?$/i.test(media)) return ''
  const [, scheme] = /^\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*$/i.exec(media) ?? []
  return scheme?.toLowerCase() as Scheme | undefined
}

interface OwnIcon {
  link: Tag
  /** Undefined for ICO files, which are too small to create others from. */
  icon: IconSource | undefined
  scheme: Scheme
}

/** Icons that are created from one source. */
interface IconSet {
  source: IconSource
  /** Empty when all visitors get the same icons. */
  scheme: Scheme
}

/** The best source is the one with the most pixels. */
const largest = (icons: OwnIcon[]): IconSource | undefined =>
  icons
    .flatMap(({ icon }) => icon ?? [])
    .reduce<IconSource | undefined>((best, icon) => (best && best.size >= icon.size ? best : icon), undefined)

/**
 * Which icons have to be created, with the default ones last. Safari and Firefox do not look at
 * `media`, and take the last one of several that fit. Chromium would show an icon without `media`
 * in dark mode too when its size fits better, so then all of them have one.
 */
function planSets(own: OwnIcon[]): IconSet[] {
  const of = (scheme: Scheme): IconSource | undefined => largest(own.filter((icon) => icon.scheme === scheme))
  const both = of('')
  if (own.every(({ scheme }) => !scheme)) return both ? [{ source: both, scheme: '' }] : []
  const [dark, light] = [of('dark') ?? both, of('light') ?? both]
  if (!light) return []
  return [...(dark ? [{ source: dark, scheme: 'dark' as const }] : []), { source: light, scheme: 'light' }]
}

/** Points an existing link at a generated PNG file. */
function pointTo({ dialect }: Job, link: Tag, href: string, size: number): Edit {
  const values: [name: string, text: string][] = [
    ['href', href],
    ['type', dialect.attribute('type', 'image/png')],
    ['sizes', dialect.attribute('sizes', square(size))],
  ]
  return (output) => {
    for (const [name, text] of values) {
      const attribute = find(link, name)
      if (attribute) output.overwrite(attribute.start, attribute.end, text)
      else output.appendLeft(link.nameEnd, dialect.objects ? ` ${text},` : ` ${text}`)
    }
  }
}

/** Writes a new link. */
const writeLink = ({ objects, close }: Dialect, attributes: string[]): string =>
  objects ? `{ ${attributes.join(', ')} }` : `<link ${attributes.join(' ')}${close}`

/** Finds the file of a link. */
async function fileOf({ dialect }: Job, link: Tag, only: ResolveRequest['only']): Promise<string> {
  const href = find(link, 'href')
  if (href?.file) return href.file
  if (href && href.value === undefined) throw new Skip('href is only known at runtime')
  const url = href?.value?.trim()
  if (!url) throw new Skip('no href')
  const resolution = await dialect.resolve(url, only)
  if ('file' in resolution) return resolution.file
  throw Object.assign(new Skip(resolution.skip), { url, missing: resolution.missing })
}

/** Imports the author's own relative file, for file types where Vite leaves it alone. */
async function importIcon(job: Job, link: Tag): Promise<Edit[]> {
  const { dialect } = job
  const href = find(link, 'href')
  if (!dialect.needsImports || !href?.value || href.value.trim().startsWith('/')) return []
  const resolution = await dialect.resolve(href.value.trim(), ICONS)
  if (!('file' in resolution)) return []
  const text = dialect.files('href', [{ file: resolution.file, bytes: 0 }])
  return [(output) => output.overwrite(href.start, href.end, text)]
}

/**
 * Links to the author's own file. Vite puts small files that a script imports into the page, but
 * Chromium only prefers an SVG over the other icons when its URL ends with `.svg`.
 */
function keepFile({ dialect }: Job, link: Tag, { file, bytes }: IconSource): Edit[] {
  const href = find(link, 'href')!
  if (!dialect.needsImports || href.value?.trim().startsWith('/')) return []
  const text = dialect.files('href', [{ file, bytes }])
  return [(output) => output.overwrite(href.start, href.end, text)]
}

async function planIcons(job: Job, links: Tag[], favicon: Required<FaviconOptions>): Promise<Edit[]> {
  const { context, code, id, dialect } = job
  const { config, encoder, options, report } = context
  const maker = new IconMaker(encoder, options.encode.png, favicon)
  const inPublic = (name: string): boolean =>
    Boolean(config.publicDir) && existsSync(path.join(config.publicDir, name))

  const locate = async (link: Tag) => {
    if (link.spread !== undefined) throw new Skip('a spread may override href')
    const file = await fileOf(job, link, ICONS)
    if (!context.accepts(file)) throw new Skip('excluded by include/exclude')
    context.watch?.(file)
    return { link, icon: /\.ico$/i.test(file) ? undefined : await readIcon(encoder, file) }
  }

  const icons = links.filter(isIcon)
  const schemes = icons.map(schemeOf)
  if (schemes.includes(undefined)) throw new Skip('an icon with a media attribute that is not a color scheme')
  const [own, ownTouch] = await Promise.all([
    Promise.all(
      icons.map(async (link, i): Promise<OwnIcon> => ({ ...(await locate(link)), scheme: schemes[i]! })),
    ),
    Promise.all(links.filter(isTouchIcon).map(locate)),
  ])
  if (own.every(({ icon }) => !icon)) {
    throw new Skip('an ICO file is too small to create other icons from, use an SVG or a large PNG')
  }
  if (own.some(({ icon }) => icon?.animated)) throw new Skip('animated image')
  const sets = planSets(own)
  if (sets.length === 0) throw new Skip('there is only an icon for dark mode')
  // Home screens, manifests and `/favicon.ico` only have one icon for all visitors.
  const source = largest(own.filter(({ scheme }) => !scheme)) ?? sets.at(-1)!.source
  const sizesOf = ({ size, vector }: IconSource): number[] =>
    vector ? favicon.sizes : planWidths(size, favicon.sizes)

  const page: PageIcons = { manifests: new Map() }
  const edits: Edit[] = []
  const before: string[] = []
  const after: string[] = []
  const href = (variant: Variant, { file }: IconSource): string => {
    report.icon(file, [{ name: path.basename(variant.file), bytes: variant.bytes }])
    return dialect.files('href', [{ file: variant.file, bytes: variant.bytes }])
  }

  // PNG links the author wrote keep their place, but do not need more pixels than they promise.
  const present: Record<Scheme, Set<number>> = { '': new Set(), light: new Set(), dark: new Set() }
  for (const { link, icon, scheme } of own) {
    if (!icon) {
      edits.push(...(await importIcon(job, link)))
      continue
    }
    if (icon.vector) {
      const smaller = await context.svg?.(icon.file)
      if (smaller && smaller.file !== icon.file) {
        const attribute = find(link, 'href')!
        const text = dialect.files('href', [{ file: smaller.file, bytes: smaller.bytes }])
        edits.push((output) => output.overwrite(attribute.start, attribute.end, text))
      } else edits.push(...keepFile(job, link, icon))
      continue
    }
    const best = largest(own.filter((other) => other.scheme === scheme)) ?? icon
    const size = Math.min(declaredSize(link) ?? sizesOf(best).at(-1)!, icon.size)
    present[scheme].add(size)
    const png = await maker.png(icon, size)
    if (icon.size > size || png.bytes < icon.bytes) edits.push(pointTo(job, link, href(png, icon), size))
    else edits.push(...keepFile(job, link, icon))
  }

  const small = (icon: IconSource): number[] => sizesOf(icon).filter((size) => size <= ICO_LIMIT)
  /** Whether the author has an ICO file for these visitors. */
  const hasIco = (scheme: Scheme): boolean =>
    inPublic('favicon.ico') || own.some((link) => !link.icon && (!link.scheme || link.scheme === scheme))
  if (small(source).length > 0 && !hasIco('')) page.ico = (await maker.ico(source, small(source))).file
  for (const { source: icon, scheme } of sets) {
    const media = scheme ? [dialect.attribute('media', `(prefers-color-scheme: ${scheme})`)] : []
    const rel = dialect.attribute('rel', 'icon')
    if (small(icon).length > 0 && !hasIco(scheme)) {
      const ico = await maker.ico(icon, small(icon))
      const sizes = dialect.attribute('sizes', small(icon).map(square).join(' '))
      before.push(writeLink(dialect, [rel, href(ico, icon), sizes, ...media]))
    }
    for (const size of sizesOf(icon)) {
      if (size <= ICO_LIMIT || present[scheme].has(size) || present[''].has(size)) continue
      const png = await maker.png(icon, size)
      const [type, sizes] = [dialect.attribute('type', 'image/png'), dialect.attribute('sizes', square(size))]
      before.push(writeLink(dialect, [rel, type, sizes, href(png, icon), ...media]))
    }
  }

  for (const { link, icon } of ownTouch) {
    if (!icon) continue
    if (icon.vector) {
      // iOS ignores SVG files here.
      edits.push(pointTo(job, link, href(await maker.touch(icon)!, icon), TOUCH_SIZE))
      continue
    }
    const size = Math.min(declaredSize(link) ?? TOUCH_SIZE, icon.size)
    const png = await maker.png(icon, size, 'apple-touch-icon')
    if (icon.size > size || png.bytes < icon.bytes) edits.push(pointTo(job, link, href(png, icon), size))
    else edits.push(...keepFile(job, link, icon))
  }
  if (ownTouch.length === 0 && !inPublic('apple-touch-icon.png')) {
    const touch = maker.touch(source)
    if (touch) {
      const [rel, sizes] = [
        dialect.attribute('rel', 'apple-touch-icon'),
        dialect.attribute('sizes', square(TOUCH_SIZE)),
      ]
      after.push(writeLink(dialect, [rel, sizes, href(await touch, source)]))
    } else {
      const where = `${report.relative(id)}:${lineAt(code, icons[0]!.start)}`
      report.skipped(where, 'apple-touch-icon', `the icon is smaller than ${TOUCH_SIZE}px`)
    }
  }

  for (const link of links.filter(isManifest)) {
    const resolution = await dialect.resolve(find(link, 'href')?.value?.trim() ?? '', MANIFESTS)
    // Vite does not read manifests, so only those in the public folder can point to icons at all.
    if (!('file' in resolution) || !config.publicDir) continue
    if (resolution.file.startsWith(path.join(config.publicDir, path.sep))) {
      page.manifests.set(resolution.file, source)
    }
  }
  context.icons.set(id, page)

  // New links go on their own line when the author's links do.
  const line = /\r?\n[ \t]*$/.exec(code.slice(0, icons[0]!.start))?.[0]
  const separator = dialect.objects ? `,${line ?? ' '}` : (line ?? '')
  edits.push((output) => {
    output.appendLeft(icons[0]!.start, before.map((link) => link + separator).join(''))
    output.appendLeft(icons.at(-1)!.end, after.map((link) => separator + link).join(''))
  })
  return edits
}

/**
 * Completes the icons of a page. `links` are those that belong together, in the order of the file.
 * Nothing is changed when any step fails.
 */
export async function rewriteFavicon(job: Job, links: Tag[]): Promise<void> {
  const { context, code, id, output } = job
  const { favicon } = context.options
  context.icons.delete(id)
  const first = links.find(isIcon)
  if (!favicon || !first) return
  const attributes = links.flatMap((link) => link.attributes)
  const own = attributes.filter(({ name }) => name.startsWith(PREFIX))
  let edits: Edit[] = []
  let skipped = false
  const fail = (error: unknown): void => {
    skipped = explain(context, error, id, lineAt(code, first.start), find(first, 'href')?.value ?? '<link>')
  }
  try {
    checkLink(attributes)
    try {
      if (context.stays) throw new Skip(context.stays)
      // Dev shows the icon as it is, like it does for all images.
      if (!context.dev) edits = await planIcons(job, links, favicon)
    } catch (error) {
      fail(error)
    }
    if (context.dev || skipped) {
      edits = (await Promise.all(links.map((link) => importIcon(job, link)))).flat()
    }
  } catch (error) {
    fail(error)
  }
  if (!skipped || context.last) for (const attribute of own) removal(code, attribute)(output)
  for (const edit of edits) edit(output)
}

/**
 * Completes the icons in a component. Each group has the links that are next to each other,
 * because new ones can only be written there.
 */
export async function rewriteIconGroups(job: Job, groups: Tag[][]): Promise<void> {
  const { context, code, id } = job
  const [group, ...others] = groups
    .map((links) => links.filter(isIconLink))
    .filter((links) => links.some(isIcon))
  if (!group || others.length === 0) return rewriteFavicon(job, group ?? [])
  context.icons.delete(id)
  if (!context.options.favicon) return
  explain(
    context,
    new Skip('icons in several places of one file'),
    id,
    lineAt(code, group[0]!.start),
    '<link>',
  )
}

/** How to add files to the output. */
export interface IconOutput {
  has(fileName: string): boolean
  /** Writes a file with a fixed name. */
  write(fileName: string, content: string | Buffer): void
  /** Writes an asset and returns its hashed file name. */
  emit(name: string, content: Buffer): string
}

/** Adds the icons that are found without a link in the HTML: `/favicon.ico` and those in manifests. */
export async function writeIcons(context: Context, output: IconOutput): Promise<void> {
  const { config, encoder, options, report } = context
  if (!options.favicon) return
  const home = path.normalize(path.join(config.root, 'index.html'))
  const isHome = (id: string): number => Number(path.normalize(id) === home)
  // Files are transformed in any order. Sort them, so every build gives the same result.
  const pages = [...context.icons]
    .toSorted(([a], [b]) => isHome(b) - isHome(a) || (a < b ? -1 : 1))
    .map(([, page]) => page)

  const ico = pages.find((page) => page.ico)?.ico
  if (ico && !output.has('favicon.ico')) output.write('favicon.ico', await readFile(ico))

  const maker = new IconMaker(encoder, options.encode.png, options.favicon)
  const manifests = new Map(pages.toReversed().flatMap((page) => [...page.manifests]))
  for (const [file, source] of manifests) {
    const name = path.relative(config.publicDir, file).replaceAll(path.sep, '/')
    try {
      const manifest = JSON.parse(await readFile(file, 'utf8')) as { icons?: unknown[] }
      if (manifest.icons?.length) {
        report.skipped(report.relative(file), 'icons', 'the manifest already has icons')
        continue
      }
      const icons: Record<string, string>[] = []
      const add = async (size: number, icon: Variant, purpose?: string): Promise<void> => {
        const emitted = output.emit(path.basename(icon.file), await readFile(icon.file))
        report.icon(source.file, [{ name: path.basename(icon.file), bytes: icon.bytes }])
        // URLs in a manifest are relative to the manifest, which also works with any `base`.
        const src = path.posix.relative(path.posix.dirname(name), emitted)
        icons.push({ src, sizes: square(size), type: 'image/png', ...(purpose ? { purpose } : {}) })
      }
      for (const size of MANIFEST_SIZES) {
        if (size <= source.size) await add(size, await maker.png(source, size))
      }
      const maskable = maker.maskable(source, MANIFEST_SIZES.at(-1)!)
      if (maskable) await add(MANIFEST_SIZES.at(-1)!, await maskable, 'maskable')
      if (icons.length > 0) output.write(name, JSON.stringify({ ...manifest, icons }))
      else report.skipped(report.relative(file), 'icons', `the icon is smaller than ${MANIFEST_SIZES[0]}px`)
    } catch (error) {
      context.fail(error, file, 1)
    }
  }
}
