import path from 'node:path'
import { walk, type Node } from '@squeezekit/core'
import type MagicString from 'magic-string'
import { normalizePath, parseSync } from 'vite'
import type { Candidate } from '../picture.ts'
import { descriptor } from '../srcset.ts'

export const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

/** Tells Vite what to do with a file. Without it, Vite would decide by the path in our cache. */
const query = ({ inline }: Candidate): string => (inline ? '?inline' : '?no-inline')

/**
 * Writes files as URLs relative to `from`, for file types where Vite resolves those.
 * `shorten` can replace the path of a file with one that only this plugin resolves.
 */
export function relativeUrls(
  from: string,
  candidates: Candidate[],
  shorten?: (file: string) => string | undefined,
): string {
  return candidates
    .map((candidate) => {
      const relative = shorten?.(candidate.file) ?? normalizePath(path.relative(from, candidate.file))
      const url = encodeURI(relative.startsWith('.') ? relative : `./${relative}`).replace(/,/g, '%2C')
      return `${url}${query(candidate)}${descriptor(candidate)}`
    })
    .join(', ')
}

/** Collects `import` statements for the generated files of one element. */
export class Imports {
  readonly #names = new Map<string, { name: string; candidate: Candidate }>()
  readonly #prefix: string

  private constructor(prefix: string) {
    this.#prefix = prefix
  }

  /**
   * Creates one list for each element, with names that do not occur in `code`. Which image is
   * ready first depends on the computer, so elements that share a list would change the code.
   */
  static forElements(elements: unknown[], code: string): Imports[] {
    let prefix = '__image'
    while (code.includes(prefix)) prefix = `_${prefix}`
    return elements.map((_, index) => new Imports(`${prefix}${index}_`))
  }

  name(candidate: Candidate): string {
    const url = normalizePath(candidate.file) + query(candidate)
    const known = this.#names.get(url)
    if (known) return known.name
    const name = `${this.#prefix}${this.#names.size}`
    this.#names.set(url, { name, candidate })
    return name
  }

  /** `write` can use another URL than the path of the file. */
  toString(write?: (candidate: Candidate) => string): string {
    return [...this.#names]
      .map(([url, { name, candidate }]) => {
        const { file, bytes, inline } = candidate
        const used = write?.({ file, bytes, ...(inline ? { inline } : {}) }) ?? url
        return `import ${name} from ${JSON.stringify(used)};\n`
      })
      .join('')
  }
}

export { walk, type Node }

export function unwrap(node: Node): Node {
  while (
    node &&
    /^(?:ParenthesizedExpression|TSAsExpression|TSNonNullExpression|TSSatisfiesExpression)$/.test(node.type)
  ) {
    node = node.expression
  }
  return node
}

/** The value of an expression that is always the same. */
export function constant(value: Node): string | undefined {
  // An attribute without a value, like `hidden`.
  if (value === null) return ''
  const node = unwrap(value.type === 'JSXExpressionContainer' ? value.expression : value)
  if (node.type === 'Literal' && /^(?:string|number)$/.test(typeof node.value)) return String(node.value)
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked
  return undefined
}

/** Resolves an import of an image to its file, or `undefined` when it is something else. */
export type ResolveImport = (specifier: string) => Promise<string | undefined>

/** An import of nothing but an image. */
export interface ImageImport {
  name: string
  start: number
  end: number
}

export interface ImportedImages {
  /** The files behind the names of default imports. */
  files: Map<string, string>
  statements: ImageImport[]
}

export const noImages: ImportedImages = { files: new Map(), statements: [] }

/** Finds images that a script imports. `offset` is where the script starts in its file. */
export async function importedImages(
  body: Node[],
  resolve: ResolveImport,
  offset = 0,
): Promise<ImportedImages> {
  const found = await Promise.all(
    body
      .filter((node) => node.type === 'ImportDeclaration' && node.importKind !== 'type')
      .map(async (node) => {
        const name = node.specifiers.find((s: Node) => s.type === 'ImportDefaultSpecifier')?.local.name
        return { node, name, file: name && (await resolve(node.source.value)) }
      }),
  )
  const files = new Map<string, string>()
  const statements: ImageImport[] = []
  for (const { node, name, file } of found) {
    if (!file) continue
    files.set(name, file)
    if (node.specifiers.length > 1) continue
    statements.push({ name, start: offset + node.start, end: offset + node.end })
  }
  return { files, statements }
}

/**
 * Removes imports of images that are not used any more. Vite would still copy
 * them to the output. An import stays when its name shows up anywhere else, even
 * in a comment. Call this before adding new imports.
 */
export function removeUnusedImports(output: MagicString, statements: ImageImport[]): void {
  for (const { name, start, end } of statements) {
    // The names of new files often contain the name of the import.
    const rest = output
      .clone()
      .remove(start, end)
      .toString()
      .replace(/\/[\da-f]{16}\/[^\s"',]+/g, '')
    const used = new RegExp(`(?<!\\w)${name.replaceAll('$', '\\$')}(?!\\w)`).test(rest)
    if (!used) output.remove(start, end)
  }
}

/** Parses a script that is embedded in another file. */
export function parseScript(code: string, language: string | undefined): Node[] {
  const extension = language && /^[cm]?[jt]sx?$/.test(language) ? language : 'js'
  return parseSync(`script.${extension}`, code).program.body as Node[]
}
