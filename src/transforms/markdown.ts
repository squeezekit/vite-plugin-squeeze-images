import type { SyntaxNode } from '@lezer/common'
import MagicString from 'magic-string'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import type * as Compiler from 'vue/compiler-sfc'
import type { Context } from '../context.ts'
import type { ResolveId } from '../resolve.ts'
import { Skip } from '../picture.ts'
import { PREFIX, explain, lineAt } from '../rewrite.ts'
import { escapeAttribute, type ResolveImport } from './shared.ts'
import { transformVue } from './vue.ts'

type HtmlNode = DefaultTreeAdapterTypes.ChildNode

/** What this transform needs to know about the settings of VitePress. */
export interface MarkdownSettings {
  /** Whether `{width=300}` after an image sets its attributes. */
  attributes: boolean
  /** Whether images in Markdown get `loading="lazy"`. */
  lazy: boolean
}

type Attributes = [name: string, value: string | undefined][]

const OPEN = '<template>'
const CLOSE = '</template>'

const children = (node: SyntaxNode): SyntaxNode[] => {
  const list: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) list.push(child)
  return list
}

const decodeEntity = (text: string): string => {
  const [node] = parseFragment(text).childNodes
  return node && 'value' in node ? node.value : text
}

const FORMATTING = /^(?:Emphasis|StrongEmphasis|Strikethrough|InlineCode)$/

/** The text of a part of the source, without Markdown syntax. Undefined when it contains links or HTML. */
function plainText(code: string, nodes: SyntaxNode[], from: number, to: number): string | undefined {
  let text = ''
  let position = from
  for (const node of nodes) {
    text += code.slice(position, node.from)
    position = node.to
    if (node.name === 'Escape') text += code.slice(node.from + 1, node.to)
    else if (node.name === 'Entity') text += decodeEntity(code.slice(node.from, node.to))
    else if (FORMATTING.test(node.name)) {
      const inner = plainText(code, children(node), node.from, node.to)
      if (inner === undefined) return undefined
      text += inner
    } else if (!node.name.endsWith('Mark')) return undefined
  }
  return text + code.slice(position, to)
}

/** Text in which a backslash and an entity stand for another character, such as a URL. */
const unescape = (text: string): string =>
  text.replace(/\\([!-/:-@[-`{-~])|&(?:#\d+|#x[\da-f]+|\w+);/gi, (match, character?: string) =>
    character === undefined ? decodeEntity(match) : character,
  )

interface Target {
  url: string
  title: string | undefined
}

const targetOf = (code: string, nodes: SyntaxNode[]): Target | undefined => {
  const url = nodes.find((node) => node.name === 'URL')
  if (!url) return undefined
  const title = nodes.find((node) => node.name === 'LinkTitle')
  return {
    url: unescape(code.slice(url.from, url.to).replace(/^<(.*)>$/s, '$1')),
    title: title && unescape(code.slice(title.from + 1, title.to - 1)),
  }
}

const labelOf = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase()

/** Reads attributes such as `{width=300 .wide}`. Undefined when something about them is unusual. */
function readAttributes(text: string): Attributes | undefined {
  const result: Attributes = []
  const classes: string[] = []
  let rest = text.trim()
  while (rest) {
    const match =
      /^(?:\.([\w-]+)|#([\w-]+)|([\w:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'{}]+)))?)(?:\s+|$)/.exec(rest)
    if (!match) return undefined
    const [all, className, id, name, ...values] = match
    if (className) classes.push(className)
    else if (id) result.push(['id', id])
    else if (name === 'class') classes.push(values.find((value) => value !== undefined) ?? '')
    else if (name) result.push([name, values.find((value) => value !== undefined)])
    rest = rest.slice(all.length)
  }
  return classes.length > 0 ? [...result, ['class', classes.join(' ')]] : result
}

/** Hides the metadata at the top from the parser, which would read it as Markdown. */
const hideMetadata = (code: string): string =>
  code.replace(/^---[ \t]*\r?\n[\s\S]*?\n---[ \t]*(?=\r?\n|$)/, (text) => text.replace(/[^\r\n]/g, ' '))

const tag = (attributes: Attributes): string =>
  `<img ${attributes
    .map(([name, value]) => (value === undefined ? name : `${name}="${escapeAttribute(value)}"`))
    .join(' ')}>`

interface Found {
  start: number
  end: number
  /** The image as HTML. */
  html: string
  /** Turns the new HTML into what the file should contain. */
  finish(html: string): string
}

/**
 * Rewrites images in the Markdown files of VitePress. It compiles Markdown and Vue without a step
 * in between, so this happens in the source. Each image becomes a small Vue template of its own.
 */
export async function transformMarkdown(
  context: Context,
  code: string,
  id: string,
  compiler: typeof Compiler,
  resolve: { url: ResolveId; import: ResolveImport },
  settings: MarkdownSettings,
): Promise<MagicString | undefined> {
  const { parser, GFM } = await import('@lezer/markdown')
  const tree = parser.configure([GFM]).parse(hideMetadata(code))

  const images: SyntaxNode[] = []
  const definitions = new Map<string, Target>()
  let html = ''
  tree.iterate({
    enter({ name, from, to, node }) {
      if (name === 'Image') {
        images.push(node)
        return false
      }
      if (name === 'LinkReference') {
        const nodes = children(node)
        const label = nodes.find((child) => child.name === 'LinkLabel')
        const target = targetOf(code, nodes)
        const key = label && labelOf(code.slice(label.from + 1, label.to - 1))
        // The first one counts.
        if (key && target && !definitions.has(key)) definitions.set(key, target)
      }
      if (name !== 'HTMLBlock' && name !== 'HTMLTag') return undefined
      // Everything that is not HTML becomes a space, so that positions stay the same.
      html += code.slice(html.length, from).replace(/[^\n]/g, ' ') + code.slice(from, to)
      return undefined
    },
  })

  const found: Found[] = []

  /** The closest block around a position, such as a paragraph or a heading. */
  const blockAt = (position: number): SyntaxNode | null => {
    let node: SyntaxNode | null = tree.resolveInner(position, 1)
    while (node && !/^(?:HTMLBlock|Paragraph|TableCell|(?:ATX|Setext)Heading\d)$/.test(node.name)) {
      node = node.parent
    }
    return node
  }

  /** Whether Markdown reads a tag as a block. Without `HTMLBlock`, because Lezer forgets `<img />`. */
  const isBlock = (start: number, end: number): boolean => {
    const block = blockAt(start)
    if (!block || code.slice(block.from, start).trim()) return false
    if (block.name === 'HTMLBlock') return true
    const alone = !code.slice(start, end).includes('\n') && /^[ \t]*(?:\r?\n|$)/.test(code.slice(end))
    return block.name === 'Paragraph' && alone
  }

  const addImage = (node: SyntaxNode): void => {
    const nodes = children(node)
    const [open, close] = nodes.filter((child) => child.name === 'LinkMark')
    if (!open || !close) return
    const alt = plainText(
      code,
      nodes.filter((child) => child.from >= open.to && child.to <= close.from),
      open.to,
      close.from,
    )
    const reference = nodes.find((child) => child.name === 'LinkLabel')
    const label = reference && code.slice(reference.from + 1, reference.to - 1)
    const target = targetOf(code, nodes) ?? definitions.get(labelOf(label || code.slice(open.to, close.from)))
    if (alt === undefined || !target) return
    if (blockAt(node.from)?.name.includes('Heading')) {
      const reason = new Skip('an image in a heading, because its text is a part of the link to the heading')
      explain(context, reason, id, lineAt(code, node.from), target.url)
      return
    }

    // VitePress reads all of these URLs as relative.
    const external = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target.url)
    const src = external || /^\.*\//.test(target.url) ? target.url : `./${target.url}`
    const attributes: Attributes = [
      ['src', src.replaceAll(' ', '%20')],
      ['alt', alt.replace(/\s*\n\s*/g, ' ')],
    ]
    if (target.title !== undefined) attributes.push(['title', target.title.replace(/\s*\n\s*/g, ' ')])
    const braces = settings.attributes ? /^\{(?!\{)([^{}\n]*)\}/.exec(code.slice(node.to)) : null
    const own = braces ? readAttributes(braces[1]!) : []
    if (!own) return
    attributes.push(...own)
    if (settings.lazy && !own.some(([name]) => name === 'loading')) attributes.push(['loading', 'lazy'])

    const isOurs = ([name]: Attributes[number]): boolean => name.startsWith(PREFIX)
    const unchanged = tag(attributes.filter((attribute) => !isOurs(attribute)))
    const source = code.slice(node.from, node.to)
    found.push({
      start: node.from,
      end: node.to + (braces?.[0].length ?? 0),
      html: tag(attributes),
      finish(html) {
        if (html === unchanged && braces) {
          const kept = braces[1]!.replace(/(?:^|\s+)data-srcset-[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?/g, '')
          return source + (kept.trim() ? `{${kept.trim()}}` : '')
        }
        // A tag alone on a line is a block for Markdown, and loses the paragraph around it.
        const inline = html.startsWith('<img') ? `<picture>${html}</picture>` : html
        // In tables, this character starts the next cell.
        return inline.replaceAll('|', '&#124;')
      },
    })
  }

  const addHtml = (node: HtmlNode): void => {
    const location = node.sourceCodeLocation
    if ('tagName' in node && location && (node.tagName === 'img' || node.tagName === 'picture')) {
      const { startOffset: start, endOffset: end } = location
      const before = code.slice(code.lastIndexOf('\n', start - 1) + 1, start)
      found.push({
        start,
        end,
        html: code.slice(start, end),
        finish(html) {
          const inline = html.replaceAll('|', '&#124;')
          // Only a tag that is alone on its line starts a block of HTML.
          if (node.tagName !== 'img' || !isBlock(start, end)) return inline
          return inline.replace(/^<picture[^>]*>/, (open) => `${open}\n${before.replace(/[^>\s]/g, ' ')}`)
        },
      })
      return
    }
    if ('content' in node) node.content.childNodes.forEach(addHtml)
    if ('childNodes' in node) node.childNodes.forEach(addHtml)
  }

  images.forEach(addImage)
  if (/<img\b/i.test(html)) parseFragment(html, { sourceCodeLocationInfo: true }).childNodes.forEach(addHtml)
  if (found.length === 0) return undefined

  const output = new MagicString(code)
  await Promise.all(
    found.map(async ({ start, end, html, finish }) => {
      const line = lineAt(code, start)
      const template = OPEN + html + CLOSE
      const changed = await transformVue({ ...context, lineOf: () => line }, template, id, compiler, resolve)
      if (!changed) return
      output.overwrite(start, end, finish(changed.toString().slice(OPEN.length, -CLOSE.length)))
    }),
  )
  return output.hasChanged() ? output : undefined
}
