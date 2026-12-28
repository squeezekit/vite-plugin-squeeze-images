import MagicString from 'magic-string'
import { parseSync } from 'vite'
import type { Context } from '../context.ts'
import type { ResolveId } from '../resolve.ts'
import { declaredNames, findImages, rewriteJsxImage } from './jsx.ts'
import {
  Imports,
  importedImages,
  removeUnusedImports,
  walk,
  type Node,
  type ResolveImport,
} from './shared.ts'

/** What MDX calls the function that renders a file. */
export const COMPILED_MDX = /\b_createMdxContent\b/

/** The functions of a JSX runtime, by the names that a file gives them. */
interface Runtime {
  source: string
  names: Map<string, string>
}

function findRuntime(body: Node[]): Runtime | undefined {
  for (const { type, source, specifiers } of body) {
    if (type !== 'ImportDeclaration' || !/\/jsx-(?:dev-)?runtime$/.test(source.value)) continue
    const functions = specifiers.filter((s: Node) => /^jsx(?:s|DEV)?$/.test(s.imported?.name))
    const names = new Map<string, string>(functions.map((s: Node) => [s.local.name, s.imported.name]))
    if (names.size > 0) return { source: source.value, names }
  }
  return undefined
}

/** `_components.img` for an image in Markdown, because users can replace it, and `'img'` for a tag. */
function tagOf(call: Node): string | undefined {
  const type = call.arguments[0]
  if (type?.type === 'Literal') return typeof type.value === 'string' ? type.value : undefined
  if (type?.type !== 'MemberExpression' || type.object.name !== '_components') return undefined
  return type.property.name === 'img' ? 'img' : undefined
}

const nameOf = (property: Node): string => String(property.key.name ?? property.key.value)

const quoted = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name))

/**
 * Rewrites images in the output of the MDX compiler. The source would be easier to change, but
 * a new `<picture>` in it is no image in Markdown any more: MDX then does not put it into a
 * paragraph, and ignores the component that users can set for `img`.
 */
export async function transformMdx(
  context: Context,
  code: string,
  id: string,
  resolve: { url: ResolveId; import: ResolveImport },
): Promise<MagicString | undefined> {
  const { program, errors } = parseSync(`${id}.js`, code) as { program: Node; errors: unknown[] }
  const runtime = findRuntime(program.body)
  if (errors.length > 0 || !runtime) return undefined

  const slice = (node: Node): string => code.slice(node.start, node.end)
  const isElement = (node: Node | null): node is Node =>
    node?.type === 'CallExpression' &&
    runtime.names.has(node.callee.name) &&
    node.arguments[1]?.type === 'ObjectExpression'

  const calls: { call: Node; img: Node }[] = []
  walk(program, (node) => {
    if (!isElement(node)) return
    const tag = tagOf(node)
    if (tag === 'img') calls.push({ call: node, img: node })
    if (tag !== 'picture') return
    walk(node.arguments[1], (child) => {
      if (isElement(child) && tagOf(child) === 'img') calls.push({ call: node, img: child })
    })
    return false
  })
  if (calls.length === 0) return undefined

  /** Writes a call as JSX, so that the transform for JSX can change it. */
  const toJsx = (call: Node): string => {
    const tag = tagOf(call)
    if (!isElement(call) || !tag) return `{${slice(call)}}`
    const [, props, key] = call.arguments
    const attributes = key && key.name !== 'undefined' ? [`key={${slice(key)}}`] : []
    let children: Node[] = []
    for (const property of props.properties) {
      if (property.type === 'SpreadElement') attributes.push(`{...${slice(property.argument)}}`)
      else if (property.computed || property.method || property.kind !== 'init') return `{${slice(call)}}`
      else if (nameOf(property) !== 'children')
        attributes.push(`${nameOf(property)}={${slice(property.value)}}`)
      else children = property.value.type === 'ArrayExpression' ? property.value.elements : [property.value]
    }
    const content = children
      .filter((child) => !(child.type === 'Literal' && !String(child.value).trim()))
      .map(toJsx)
    return `<${[tag, ...attributes].join(' ')}>${content.join('')}</${tag}>`
  }

  const { files, statements: own } = await importedImages(program.body, resolve.import)
  const shadowed = files.size > 0 ? declaredNames(program) : new Set<string>()
  const imports = Imports.forElements(calls, code)
  const output = new MagicString(code)
  let jsxs = [...runtime.names].find(([, name]) => name === 'jsxs')?.[0]
  let added = ''
  /** A function for several children. `jsx` would ask for a `key` on each of them. */
  const forSeveral = (): string => {
    if (jsxs) return jsxs
    jsxs = '__jsxs'
    while (code.includes(jsxs)) jsxs = `_${jsxs}`
    added = `import { jsxs as ${jsxs} } from ${JSON.stringify(runtime.source)};\n`
    return jsxs
  }

  const results = await Promise.all(
    calls.map(async ({ call, img }, index) => {
      const jsx = toJsx(call)
      const file = `${id}.jsx`
      const parsed = parseSync(file, jsx) as { program: Node; errors: unknown[] }
      const [image] = findImages(parsed.program)
      if (parsed.errors.length > 0 || !image) return undefined
      const changed = new MagicString(jsx)
      const fileOf = (name: string) => (shadowed.has(name) ? undefined : files.get(name))
      const job = { context, code: jsx, id, output: changed, resolve: resolve.url, fileOf }
      await rewriteJsxImage(job, image, imports[index]!)
      return changed.hasChanged() ? { call, img, jsx: changed.toString() } : undefined
    }),
  )

  for (const { call, img, jsx } of results.filter((result) => result !== undefined)) {
    const used: string = call.callee.name
    const development = runtime.names.get(used) === 'jsxDEV'
    /** Writes JSX as a call again. */
    const toCall = (element: Node): string => {
      const { name, attributes } = element.openingElement
      let key: string | undefined
      const props: string[] = []
      for (const attribute of attributes) {
        if (attribute.type === 'JSXSpreadAttribute') {
          props.push(`...${jsx.slice(attribute.argument.start, attribute.argument.end)}`)
          continue
        }
        const { value } = attribute
        const prop = jsx.slice(attribute.name.start, attribute.name.end)
        let text = 'true'
        if (value?.type === 'JSXExpressionContainer') {
          text = jsx.slice(value.expression.start, value.expression.end)
        } else if (value) {
          // Only the transform writes these, with `escapeAttribute`.
          const escaped = jsx.slice(value.start + 1, value.end - 1)
          text = JSON.stringify(escaped.replaceAll('&quot;', '"').replaceAll('&amp;', '&'))
        }
        if (prop === 'key') key = text
        else props.push(`${quoted(prop)}: ${text}`)
      }
      const children = element.children.filter((child: Node) => child.type === 'JSXElement').map(toCall)
      if (children.length > 0) {
        props.push(`children: ${children.length > 1 ? `[${children.join(', ')}]` : children[0]}`)
      }
      const type = name.name === 'img' ? slice(img.arguments[0]) : JSON.stringify(name.name)
      const args = [type, `{ ${props.join(', ')} }`]
      if (development) {
        args.push(key ?? 'undefined', String(children.length > 1), ...call.arguments.slice(4).map(slice))
      } else if (key) args.push(key)
      return `${development || children.length < 2 ? used : forSeveral()}(${args.join(', ')})`
    }
    const { program: changed } = parseSync(`${id}.jsx`, jsx) as { program: Node }
    output.overwrite(call.start, call.end, toCall(changed.body[0].expression))
  }
  if (!output.hasChanged()) return undefined
  removeUnusedImports(output, own)
  output.prepend(added + imports.join(''))
  return output
}
