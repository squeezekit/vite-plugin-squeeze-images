import type { Attribute, Dialect, Tag } from '../rewrite.ts'
import { constant, unwrap, walk, type Imports, type Node } from './shared.ts'

/**
 * Many frameworks want links as objects: `links` in React Router and TanStack Start, and
 * `useHead()` in Nuxt. They all have the names of the HTML attributes, and are in a list.
 */
export interface LinkObject {
  toTag(code: string, fileOf: (name: string) => string | undefined): Tag
}

const nameOf = (property: Node): string | undefined =>
  property.type !== 'Property' || property.computed
    ? undefined
    : String(property.key.name ?? property.key.value)

const isLink = (node: Node | null): node is Node =>
  node?.type === 'ObjectExpression' &&
  node.properties.some((property: Node) => {
    return nameOf(property) === 'rel' && constant(property.value) !== undefined
  })

/** Finds objects with `rel` in lists. `offset` is where the script starts in its file. */
export function linkObjects(program: Node, offset = 0): LinkObject[][] {
  const groups: LinkObject[][] = []
  walk(program, (node) => {
    if (node.type !== 'ArrayExpression') return
    const links = node.elements.filter(isLink)
    if (links.length > 0) groups.push(links.map((link: Node) => ({ toTag: tagOf(link, offset) })))
  })
  return groups
}

const tagOf =
  (link: Node, offset: number): LinkObject['toTag'] =>
  (code, fileOf) => {
    const attributes: Attribute[] = []
    let spread: number | undefined
    for (const property of link.properties) {
      const start = offset + property.start
      let end = offset + property.end
      const name = nameOf(property)?.toLowerCase()
      if (name === undefined) {
        // Nobody knows which names it has.
        spread = start
        continue
      }
      // The plugin removes these, and the comma has to go too.
      if (name.startsWith('data-')) end += /^\s*,/.exec(code.slice(end))?.[0].length ?? 0
      const value = unwrap(property.value)
      attributes.push({
        name,
        start,
        end,
        raw: code.slice(start, end),
        value: constant(value),
        file: value.type === 'Identifier' ? fileOf(value.name) : undefined,
      })
    }
    const start = offset + link.start
    return { start, end: offset + link.end, nameEnd: start + 1, attributes, spread }
  }

/** Writes links as objects. */
export const objectDialect = (dialect: Dialect, names: Pick<Imports, 'name'>): Dialect => ({
  ...dialect,
  attribute: (name, value) => `${name}: ${JSON.stringify(value)}`,
  files: (name, candidates) => `${name}: ${names.name(candidates[0]!)}`,
  objects: true,
})
