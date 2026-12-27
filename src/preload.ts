import path from 'node:path'
import { builtUrl, findOutput, textOf } from '@squeezekit/core'
import MagicString from 'magic-string'
import type { ResolvedConfig, Rolldown } from 'vite'
import type { Context } from './context.ts'
import { MIME, type SourceFormat } from './encoder.ts'
import type { Candidate } from './picture.ts'
import { PREFIX, checkLink, explain, find, hasRel, lineAt, removal, type Job, type Tag } from './rewrite.ts'
import { descriptor, parseSrcset } from './srcset.ts'
import { escapeAttribute, relativeUrls } from './transforms/shared.ts'

/** What browsers load first for an image that the plugin changed. */
export interface Shown {
  /** Where the element starts. Images of one file are ready in any order. */
  start: number
  /** The files that the author wrote. */
  originals: string[]
  candidates: Candidate[]
  /** Missing when all browsers can show it. Others ignore a preload with a type they do not know. */
  type?: string | undefined
  sizes?: string | undefined
  lazy: boolean
}

const IGNORE = `${PREFIX}ignore`

export const isImagePreload = (link: Tag): boolean =>
  hasRel(link, /^preload$/i) && find(link, 'as')?.value?.trim().toLowerCase() === 'image'

/** The URLs that a link would load. */
function urlsOf(link: Tag): string[] {
  const srcset = parseSrcset(find(link, 'imagesrcset')?.value ?? '')
  const href = find(link, 'href')?.value?.trim()
  return srcset?.length ? srcset.map(({ url }) => url) : href ? [href] : []
}

/** Finds the image that a link is for. Nobody preloads an image that loads late. */
function choose(shown: Shown[], files: string[]): Shown | undefined {
  const wanted = new Set(files.map((file) => path.normalize(file)))
  const matching = shown.filter(({ originals }) => originals.some((file) => wanted.has(path.normalize(file))))
  return matching.find(({ lazy }) => !lazy) ?? matching[0]
}

/**
 * Lets a link load what the image loads. Browsers only use a preloaded file when they would
 * choose the same one again, so the link needs the same files, sizes and type.
 */
function pointTo(
  { code, output }: Pick<Job, 'code' | 'output'>,
  link: Tag,
  { candidates, type, sizes }: Pick<Shown, 'candidates' | 'type' | 'sizes'>,
  write: (candidates: Candidate[]) => string,
): void {
  if (candidates.every(({ inline }) => inline)) {
    // The image is a part of the page now, so there is nothing to load.
    removal(code, link)(output)
    return
  }
  const [only] = candidates
  const values: [name: string, value: string | undefined][] =
    candidates.length === 1 && only!.w === undefined
      ? [['href', write([{ file: only!.file, bytes: only!.bytes }])]]
      : // No `href`: browsers that do not know `imagesrcset` would load a file that the page does not use.
        [
          ['imagesrcset', write(candidates)],
          ['imagesizes', sizes],
        ]
  const text = [['type', type] as const, ...values]
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}="${escapeAttribute(value!)}"`)
    .join(' ')
  const [first, ...others] = ['href', 'imagesrcset', 'imagesizes', 'type'].flatMap(
    (name) => find(link, name) ?? [],
  )
  output.overwrite(first!.start, first!.end, text)
  for (const attribute of others) removal(code, attribute)(output)
}

/** Step 1: changes links to images that are in the same HTML file. */
export async function rewritePreloads(job: Job, links: Tag[]): Promise<void> {
  const { context, dialect, code, id, output } = job
  const shown = (context.shown.get(id) ?? []).toSorted((a, b) => a.start - b.start)
  await Promise.all(
    links.map(async (link) => {
      try {
        checkLink(link.attributes)
        const found = await Promise.all(urlsOf(link).map((url) => dialect.resolve(url)))
        const image = choose(
          shown,
          found.flatMap((resolution) => ('file' in resolution ? resolution.file : [])),
        )
        if (image) pointTo(job, link, image, (candidates) => relativeUrls(path.dirname(id), candidates))
      } catch (error) {
        explain(context, error, id, lineAt(code, link.start), find(link, 'href')?.value ?? '<link>')
        // Step 2 and other instances of the plugin have to know about it too.
        const keep = !context.dev || !context.last
        for (const attribute of link.attributes) {
          if (!attribute.name.startsWith(PREFIX) || (keep && attribute.name === IGNORE)) continue
          removal(code, attribute)(output)
        }
        if (keep && !find(link, IGNORE)) output.appendLeft(link.nameEnd, ` ${IGNORE}`)
      }
    }),
  )
}

/** The part of Rolldown's bundle that step 2 needs. */
export interface PreloadOutput {
  bundle: Rolldown.OutputBundle
  /** Finds the source file of an emitted or public file. */
  sourceOf(outputName: string): string | undefined
  /** Finds the links in an HTML file. */
  linksIn(html: string): Tag[]
  /** The files that stylesheets use instead of an old one, the best first. */
  inStyles: ReadonlyMap<string, ReadonlySet<string>>
}

const typeOf = (name: string): string | undefined => {
  const extension = path.extname(name).slice(1).toLowerCase()
  return MIME[(extension === 'jpg' ? 'jpeg' : extension) as SourceFormat]
}

/**
 * Step 2: changes links to images that are in components and stylesheets, which Vite reads after
 * the HTML. Returns the names of files that these links do not load any more.
 */
export function finishPreloads(context: Context, output: PreloadOutput): string[] {
  const { bundle, sourceOf, linksIn, inStyles } = output
  const { config } = context
  const { base, publicDir, root } = config
  const render = config.experimental.renderBuiltUrl
  const experimental: ResolvedConfig['experimental'] = {
    ...config.experimental,
    ...(render && { renderBuiltUrl: (name, host) => render(name, { ...host, hostType: 'html' }) }),
  }
  const pages = Object.values(bundle).flatMap((file) => {
    if (file.type !== 'asset' || !file.fileName.endsWith('.html')) return []
    const html = textOf(file.source)
    return /\bpreload\b/i.test(html) ? [{ file, html }] : []
  })
  if (pages.length === 0) return []

  const names = new Map(
    Object.values(bundle).flatMap((file) =>
      file.type === 'asset'
        ? file.originalFileNames.map((name) => [path.resolve(root, name), file.fileName] as const)
        : [],
    ),
  )
  const nameOf = ({ file }: Candidate): string | undefined => {
    const inPublic = publicDir ? path.relative(publicDir, file) : '..'
    if (!inPublic.startsWith('..') && !path.isAbsolute(inPublic)) return inPublic.replaceAll(path.sep, '/')
    return names.get(path.normalize(file))
  }
  const shown = [...context.shown]
    .filter(([id]) => !id.endsWith('.html'))
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([, images]) => images.toSorted((a, b) => a.start - b.start))
    // Components that nothing uses any more leave no files.
    .filter(({ candidates }) => candidates.every((one) => one.inline || nameOf(one)))
  const old: string[] = []

  for (const { file, html } of pages) {
    const page = file.fileName
    const changed = new MagicString(html)
    const url = (name: string): string => builtUrl({ base, experimental }, name, page)
    /** Other servers can have files with the same name. */
    const isOwn = (href: string): boolean =>
      !/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(href) || Boolean(render) || href.startsWith(base)
    for (const link of linksIn(html).filter(isImagePreload)) {
      const ignored = find(link, IGNORE)
      if (ignored) {
        if (context.last) removal(html, ignored)(changed)
        continue
      }
      const found = urlsOf(link).flatMap((href) =>
        isOwn(href) ? (findOutput(href, page, sourceOf) ?? []) : [],
      )
      // Step 1 was faster.
      if (found.some(({ file }) => !context.accepts(file))) continue
      const job = { code: html, output: changed }
      const image = choose(
        shown,
        found.map(({ file }) => file),
      )
      if (image) {
        pointTo(job, link, image, (candidates) =>
          candidates.map((one) => url(nameOf(one)!) + descriptor(one)).join(', '),
        )
      } else {
        const [current] = found
        const styles = current && inStyles.get(current.name)
        if (!styles) continue
        const [best] = styles
        if (best === current.name) continue
        const candidate = { file: best ?? '', bytes: 0, inline: best === undefined }
        const type = styles.size > 1 ? typeOf(best!) : undefined
        pointTo(job, link, { candidates: [candidate], type }, () => url(best!))
      }
      old.push(...found.map(({ name }) => name))
    }
    if (changed.hasChanged()) file.source = changed.toString()
  }
  return old
}
