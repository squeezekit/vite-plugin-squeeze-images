import path from 'node:path'
import MagicString from 'magic-string'
import { parseSync } from 'vite'
import type { Context } from '../context.ts'
import { rewriteIconGroups } from '../favicon.ts'
import { resolveImage, type ResolveId } from '../resolve.ts'
import { rewriteImage, type Attribute, type Dialect, type ImageMarkup, type Tag } from '../rewrite.ts'
import { descriptor } from '../srcset.ts'
import { linkObjects, objectDialect, type LinkObject } from './links.ts'
import {
  Imports,
  constant,
  escapeAttribute,
  importedImages,
  removeUnusedImports,
  unwrap,
  walk,
  type Node,
  type ResolveImport,
} from './shared.ts'

const REACT_NAMES: Record<string, string> = { srcset: 'srcSet', class: 'className' }

/** `display: contents` -> `{ display: "contents" }` */
function styleObject(css: string): string {
  const entries = css
    .split(';')
    .map((declaration) => declaration.split(/:(.*)/s).map((part) => part.trim()))
    .filter(([name, value]) => name && value)
    .map(([name, value]) => [
      name!.startsWith('--')
        ? name!
        : name!.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      value!,
    ])
  return JSON.stringify(Object.fromEntries(entries))
}

/** Names that are declared anywhere below the top level imports, and may shadow them. */
export function declaredNames(program: Node): Set<string> {
  const names = new Set<string>()
  const add = (pattern: Node): void =>
    walk(pattern, (node) => {
      if (node.type === 'Identifier') names.add(node.name)
    })
  walk(program, (node) => {
    if (node.type === 'VariableDeclarator') add(node.id)
    else if (Array.isArray(node.params)) add(node.params)
    else if (node.params?.items) add(node.params.items)
    else if (node.type === 'CatchClause') add(node.param)
  })
  return names
}

/** An `<img>`, with the `<picture>` around it when there is one. */
export interface JsxImage {
  node: Node
  picture: Node | undefined
}

export function findImages(program: Node): JsxImage[] {
  const found: JsxImage[] = []
  const visit = (root: Node, picture: Node | undefined): void =>
    walk(root, (node) => {
      if (node.type !== 'JSXElement') return
      const name = node.openingElement.name.name
      if (name === 'img') found.push({ node, picture })
      if (name !== 'picture') return
      visit(node.children, node)
      return false
    })
  visit(program, undefined)
  return found
}

export interface JsxJob {
  context: Context
  code: string
  id: string
  output: MagicString
  resolve: ResolveId
  /** The file behind the name of an imported image. */
  fileOf(name: string): string | undefined
}

function toTag({ code, fileOf }: JsxJob, element: Node): Tag {
  const { name, attributes } = element.openingElement
  const list: Attribute[] = []
  let spread: number | undefined
  for (const node of attributes) {
    if (node.type === 'JSXSpreadAttribute') {
      spread = node.start
      continue
    }
    const expression =
      node.value?.type === 'JSXExpressionContainer' ? unwrap(node.value.expression) : undefined
    list.push({
      name: String(node.name.name?.name ?? node.name.name).toLowerCase(),
      start: node.start,
      end: node.end,
      raw: code.slice(node.start, node.end),
      value: constant(node.value),
      file: expression?.type === 'Identifier' ? fileOf(expression.name) : undefined,
    })
  }
  return { start: element.start, end: element.end, nameEnd: name.end, attributes: list, spread }
}

/** `names` collects the imports that an element needs. */
function dialectFor({ context, id, resolve }: JsxJob, names: Imports): Dialect {
  const from = path.dirname(id)
  return {
    resolve: (url, only) => resolveImage({ url, from, config: context.config, resolveId: resolve, only }),
    attribute: (name, value) =>
      name === 'style'
        ? `style={${styleObject(value)}}`
        : `${REACT_NAMES[name] ?? name}="${escapeAttribute(value)}"`,
    files(name, candidates) {
      if (name !== 'srcset') return `${name}={${names.name(candidates[0]!)}}`
      const list = candidates.map((candidate) => `\${${names.name(candidate)}}${descriptor(candidate)}`)
      return `srcSet={\`${list.join(', ')}\`}`
    },
    hoist: ({ name }) => name === 'key' || name === 'slot',
    close: ' />',
    needsImports: true,
  }
}

/** Rewrites one image. `names` collects the imports that it needs. */
export function rewriteJsxImage(job: JsxJob, { node, picture }: JsxImage, names: Imports): Promise<void> {
  const { context, code, id, output } = job
  const markup: ImageMarkup = { img: toTag(job, node) }
  if (picture) {
    const children = picture.children.filter((child: Node) => {
      if (child.type === 'JSXText') return child.value.trim() !== ''
      return !(child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression')
    })
    const sources = children.filter((child: Node) => child.openingElement?.name.name === 'source')
    markup.picture = {
      tag: toTag(job, picture),
      sources: sources.map((source: Node) => toTag(job, source)),
      dynamic: children.length !== sources.length + 1 || !children.includes(node),
    }
  }
  return rewriteImage({ context, dialect: dialectFor(job, names), code, id, output }, markup)
}

/** Finds links that are next to each other. New ones can only be written between other elements. */
function findLinks(program: Node): Node[][] {
  const groups: Node[][] = []
  walk(program, (node) => {
    if (node.type !== 'JSXElement' && node.type !== 'JSXFragment') return
    const links = node.children.filter((child: Node) => child.openingElement?.name.name === 'link')
    if (links.length > 0) groups.push(links)
  })
  return groups
}

/** Completes the icons, which can be elements or the objects that routers want. */
async function rewriteIcons(job: JsxJob, links: Node[][], objects: LinkObject[][], names: Imports) {
  const { context, code, id, output, fileOf } = job
  const elements = links.map((group) => group.map((link) => toTag(job, link)))
  const dialect = dialectFor(job, names)
  await rewriteIconGroups({ context, code, id, output, dialect }, elements)
  if (context.icons.has(id)) return
  const tags = objects.map((group) => group.map((link) => link.toTag(code, fileOf)))
  await rewriteIconGroups({ context, code, id, output, dialect: objectDialect(dialect, names) }, tags)
}

export async function transformJsx(
  context: Context,
  code: string,
  id: string,
  resolve: { url: ResolveId; import: ResolveImport },
): Promise<MagicString | undefined> {
  const { program, errors } = parseSync(id, code) as { program: Node; errors: unknown[] }
  // Leave syntax errors to the plugin that compiles the file. It explains them better.
  if (errors.length > 0) return undefined
  const found = findImages(program)
  const links = findLinks(program)
  const objects = linkObjects(program)
  if (found.length + links.length + objects.length === 0) return undefined

  const { files, statements: own } = await importedImages(program.body, resolve.import)
  const shadowed = files.size > 0 ? declaredNames(program) : new Set<string>()
  // The last one is for the icons.
  const imports = Imports.forElements([...found, undefined], code)
  const output = new MagicString(code)
  const fileOf = (name: string) => (shadowed.has(name) ? undefined : files.get(name))
  const job: JsxJob = { context, code, id, output, resolve: resolve.url, fileOf }
  await Promise.all([
    ...found.map((image, index) => rewriteJsxImage(job, image, imports[index]!)),
    rewriteIcons(job, links, objects, imports.at(-1)!),
  ])
  if (!output.hasChanged()) return undefined
  removeUnusedImports(output, own)

  const statements = imports.join('')
  if (statements) {
    // Directives such as 'use client' have to stay in front of the imports.
    const first = program.body.find((node: Node) => !node.directive)
    output.appendLeft(first ? first.start : code.length, first ? statements : `\n${statements}`)
  }
  return output
}
