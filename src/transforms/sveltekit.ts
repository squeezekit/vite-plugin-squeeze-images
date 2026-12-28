import path from 'node:path'
import MagicString from 'magic-string'
import { parseSync, type ResolvedConfig } from 'vite'
import type { Context } from '../context.ts'
import { resolveImage } from '../resolve.ts'
import type { Candidate } from '../picture.ts'
import { descriptor } from '../srcset.ts'
import { transformHtml, type HtmlFiles } from './html.ts'
import { Imports, walk, type Node } from './shared.ts'

/** What SvelteKit writes into the module that contains `app.html`. */
export const SVELTEKIT_TEMPLATE = 'app_template_contains_nonce'

/** The path of `app.html`. Undefined when a project does not use SvelteKit. */
export function appTemplateOf({ root, plugins }: ResolvedConfig): string | undefined {
  const template = plugins.map((plugin) => plugin.api?.options?.files?.appTemplate).find(Boolean)
  return typeof template === 'string' ? path.resolve(root, template) : undefined
}

/** Returns the parts of `"<html>" + head + "</html>"`. */
function partsOf(node: Node): Node[] {
  return node.type === 'BinaryExpression' && node.operator === '+'
    ? [...partsOf(node.left), ...partsOf(node.right)]
    : [node]
}

/**
 * Changes `app.html`. SvelteKit reads it without Vite, and writes it into a script for the
 * server: `app: ({ head, body, assets }) => "<!doctype html>" + head + …`. This makes HTML
 * from that, with a mark for each expression, and then a script again.
 */
export async function transformAppHtml(
  context: Context,
  code: string,
  template: string,
): Promise<MagicString | undefined> {
  const { program, errors } = parseSync('template.js', code) as { program: Node; errors: unknown[] }
  if (errors.length > 0) return undefined
  let body: Node | undefined
  walk(program, (node) => {
    if (node.type !== 'Property' || node.key.name !== 'templates') return
    body = node.value.properties?.find((property: Node) => property.key?.name === 'app')?.value.body
    return false
  })
  if (!body) return undefined

  let mark = 'sqk'
  while (code.includes(mark)) mark += 'k'
  /** The expressions that the marks stand for. */
  const expressions: string[] = []
  const markFor = (expression: string): string => `${mark}${expressions.push(expression) - 1}_`
  let assets = ''
  const html = partsOf(body)
    .map((part) => {
      if (part.type === 'Literal' && typeof part.value === 'string') return part.value
      if (part.type !== 'Identifier' || part.name !== 'assets')
        return markFor(code.slice(part.start, part.end))
      assets ||= markFor('assets')
      return assets
    })
    .join('')

  /** The new files, by the number of their mark. */
  const created = new Map<number, Candidate>()
  const files: HtmlFiles = {
    async resolve(url, only) {
      // `%sveltekit.assets%` leads to the folder `static`.
      const name = assets && url.startsWith(`${assets}/`) ? url.slice(assets.length) : url
      if (name.includes(mark)) return { skip: 'the URL is only known at runtime' }
      if (!name.startsWith('/')) return { skip: 'a relative URL in app.html, use %sveltekit.assets%' }
      return resolveImage({
        url: name,
        from: path.dirname(template),
        config: context.config,
        html: true,
        only,
      })
    },
    urls: (candidates) =>
      candidates
        .map((candidate) => {
          created.set(expressions.length, candidate)
          return markFor('') + descriptor(candidate)
        })
        .join(', '),
  }
  const changed = await transformHtml(context, html, template, files)
  if (changed === html) return undefined

  // Images are ready in any order, so the names come from their order in the HTML.
  const [names] = Imports.forElements([undefined], code)
  const text = changed
    .split(new RegExp(`(${mark}\\d+_)`))
    .map((part, index) => {
      if (index % 2 === 0) return part && JSON.stringify(part)
      const number = Number(part.slice(mark.length, -1))
      const candidate = created.get(number)
      return candidate ? names!.name(candidate) : expressions[number]
    })
    .filter(Boolean)
    .join(' + ')
  const output = new MagicString(code)
  output.overwrite(body.start, body.end, text)
  output.prepend(names!.toString())
  return output
}
