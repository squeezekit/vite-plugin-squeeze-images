import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import mdx from '@mdx-js/rollup'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import vue from '@vitejs/plugin-vue'
import { mdsvex } from 'mdsvex'
import vueMarkdown from 'unplugin-vue-markdown/vite'
import { build as buildSite, createServer as createSite, disposeMdItInstance } from 'vitepress'
import type { PluginOption } from 'vite'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import type { ImageOptions } from '../src/index.ts'
import { checkMarkup, fast, fixture, jpeg } from './helpers.ts'

let hero: Buffer
beforeAll(async () => {
  hero = await jpeg(400, 300)
})

const all = ['image/avif', 'image/webp', undefined]
const types = async (html: string, dir: string) =>
  (await checkMarkup(html.replace(/<!--.*?-->/g, ''), dir)).map((tag) => tag.type)

/** The markup without attributes, except for those named. */
const outline = (html: string, ...names: string[]): string =>
  html
    .replace(/<!--.*?-->/g, '')
    .replace(/<(\w+)([^>]*)>/g, (_, tag: string, attributes: string) => {
      const kept = [...attributes.matchAll(/ ([\w-]+)="([^"]*)"/g)].filter(([, name]) =>
        names.includes(name!),
      )
      return `<${tag}${kept.map(([all]) => all).join('')}>`
    })
    .replace(/(?:<source>)+/g, '')
    .replace(/\s*\n\s*/g, '')

interface Settings {
  /** One plugin for each. */
  options?: ImageOptions | ImageOptions[]
  /** Settings for Markdown in `.vitepress/config.mjs`. */
  markdown?: object
}

async function vitepressSite(page: string, { options = {}, markdown = {} }: Settings = {}) {
  const site = await fixture({ 'index.md': page, 'hero.jpg': hero, 'a b.jpg': hero, 'public/pub.jpg': hero })
  const plugins = [options]
    .flat()
    .map((own) => `squeezeImages(${JSON.stringify({ ...fast, ...own, report: false })})`)
  const plugin = JSON.stringify(path.join(import.meta.dirname, '../src/index.ts'))
  await mkdir(path.join(site.root, '.vitepress'))
  await writeFile(
    path.join(site.root, '.vitepress/config.mjs'),
    `import squeezeImages from ${plugin}
export default {
  markdown: ${JSON.stringify(markdown)},
  vite: {
    logLevel: 'silent',
    plugins: [${plugins.join()}],
    build: { assetsInlineLimit: 0 },
  },
}`,
  )
  return site
}

async function vitepress(page: string, settings?: Settings) {
  const { root } = await vitepressSite(page, settings)
  // VitePress keeps what renders Markdown, with the settings of the first site.
  disposeMdItInstance()
  await buildSite(root)
  const dir = path.join(root, '.vitepress/dist')
  const html = await readFile(path.join(dir, 'index.html'), 'utf8')
  const [, content = ''] = /<main[^>]*>(.*)<\/main>/s.exec(html) ?? []
  const [, inner = ''] = /<div[^>]*class="vp-doc[^>]*><div>(.*)<\/div><\/div>/s.exec(content) ?? []
  return { html: inner, dir }
}

describe('Markdown files in VitePress', () => {
  it('get a <picture> for each image, and stay the same otherwise', async () => {
    const { html, dir } = await vitepress(`---
description: '![no](./hero.jpg)'
---

![Alone](./hero.jpg)

Text ![*A* \\* &copy; "q"](hero.jpg "T & t") more ![public](/pub.jpg)

| a | b |
| - | - |
| ![x \\| y](./hero.jpg) | c |

> - ![Quote](<./a b.jpg>)

[![Linked](./hero.jpg)](https://example.com)

![one][ref] ![Ref][] ![ref] ![nope]

[ref]: ./hero.jpg 'From below'

\`![code](./hero.jpg)\`
`)
    expect(outline(html, 'alt', 'title')).toBe(
      [
        '<p><picture><img alt="Alone"></picture></p>',
        '<p>Text <picture><img alt="A * © &quot;q&quot;" title="T &amp; t"></picture> more ',
        '<picture><img alt="public"></picture></p>',
        '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr>',
        '<td><picture><img alt="x | y"></picture></td><td>c</td></tr></tbody></table>',
        '<blockquote><ul><li><picture><img alt="Quote"></picture></li></ul></blockquote>',
        '<p><a><picture><img alt="Linked"></picture></a></p>',
        '<p><picture><img alt="one" title="From below"></picture> ',
        '<picture><img alt="Ref" title="From below"></picture> ',
        '<picture><img alt="ref" title="From below"></picture> ![nope]</p>',
        '<p><code>![code](./hero.jpg)</code></p>',
      ].join(''),
    )
    expect(await types(html, dir)).toEqual(Array.from({ length: 9 }, () => all).flat())
    expect(html.match(/width="400" height="300"/g)).toHaveLength(9)
  })

  it('keep the attributes in braces, and use those of the plugin', async () => {
    const { html, dir } = await vitepress(`![a](./hero.jpg){width=200 .wide #first data-srcset-widths="100"}

![b](./hero.jpg){.wide data-srcset-ignore}

![c](./hero.jpg){{ 1 + 1 }}

![d](./hero.jpg){width=200 "?"}
`)
    const [a, b, c, d] = html.split('</p>')
    expect(await types(a!, dir)).toContain('image/webp')
    expect(a).toContain('-100w.')
    expect(a).not.toContain('-200w.')
    expect(a).toMatch(/<img height="150" [^>]*alt="a" width="200" id="first" class="wide"/)
    expect(b).toMatch(/<p><img src="[^"]+\.jpg" alt="b" class="wide"/)
    expect(b).not.toContain('data-srcset')
    expect(c).toMatch(/<\/picture>2$/)
    expect(d).not.toContain('<picture')
  })

  it('can contain HTML', async () => {
    const { html, dir } = await vitepress(`<img src="./hero.jpg" alt="block">

> <img src="./hero.jpg" alt="quote">

<div align="center">

<img src="./hero.jpg" alt="open">

**Text**

</div>

Text <img src="./hero.jpg" alt="inline"> and <picture><img src="./hero.jpg" alt="own"></picture>

<div>

<img src="./hero.jpg" alt="closed" />

</div>

<!-- <img src="./missing.jpg"> -->
`)
    expect(outline(html, 'alt')).toBe(
      [
        '<picture><img alt="block"></picture>',
        '<blockquote><picture><img alt="quote"></picture></blockquote>',
        '<div><picture><img alt="open"></picture><p><strong>Text</strong></p></div>',
        '<p>Text <picture><img alt="inline"></picture> and <picture><img alt="own"></picture></p>',
        '<div><picture><img alt="closed"></picture></div>',
      ].join(''),
    )
    expect(await types(html, dir)).toEqual(Array.from({ length: 6 }, () => all).flat())
  })

  it('stay as they are in a heading, or links to it would break', async () => {
    const { html } = await vitepress(
      '## Logo ![New](./hero.jpg)\n\n### Tag <img src="./hero.jpg" alt="b">\n\n![c](./hero.jpg)\n===',
    )
    expect(html).toContain('<h2 id="logo-new"')
    expect(html).toContain('<h3 id="tag"')
    expect(html).toContain('<h1 id="c"')
    expect(outline(html, 'alt').match(/(?:<picture>)?<img[^>]*>/g)).toEqual([
      '<img alt="New">',
      '<picture><img alt="b">',
      '<img alt="c">',
    ])
  })

  it('stay inside their paragraph when there is only one format', async () => {
    const { html } = await vitepress('![a](./hero.jpg)', { options: { formats: ['webp'] } })
    expect(outline(html)).toBe('<p><picture><img></picture></p>')
    expect(html).toMatch(/srcset="[^"]+\.webp 100w/)
  })

  it('work when the plugin is there twice', async () => {
    const { html, dir } = await vitepress(
      '![a](./hero.jpg)\n\n![b](<./a b.jpg>){data-srcset-quality=70}\n\n<img src="./a b.jpg" alt="c">',
      {
        options: [
          { exclude: '**/a b.jpg', formats: ['webp'] },
          { include: '**/a b.jpg', formats: ['avif'] },
        ],
      },
    )
    expect(outline(html)).toBe('<p><picture><img></picture></p><p><picture><img></picture></p><img>')
    expect([...html.matchAll(/ src="[^"]+\.(\w+)"/g)].map(([, extension]) => extension)).toEqual([
      'webp',
      'avif',
      'avif',
    ])
    await checkMarkup(html, dir)
    expect(html).not.toContain('data-srcset')
  })

  it('follow the settings of VitePress', async () => {
    const lazy = await vitepress('![a](./hero.jpg)\n\n![b](./hero.jpg){loading=eager}', {
      markdown: { image: { lazyLoad: true } },
    })
    const escaped = await vitepress('![a](./hero.jpg)', { markdown: { html: false } })
    const literal = await vitepress('![a](./hero.jpg){.wide}', { markdown: { attrs: false } })
    expect(lazy.html.match(/loading="\w+"/g)).toEqual(['loading="lazy"', 'loading="eager"'])
    expect(outline(escaped.html)).toBe('<p><img></p>')
    expect(outline(literal.html)).toBe('<p><picture><img></picture>{.wide}</p>')
  })

  it('stay as they are with markdown: false', async () => {
    const { html } = await vitepress('![a](./hero.jpg)', { options: { markdown: false } })
    expect(outline(html)).toBe('<p><img></p>')
  })

  it('work in dev', async () => {
    const { root } = await vitepressSite('![a](./hero.jpg)\n\n<img src="./hero.jpg">')
    const server = await createSite(root, { middlewareMode: true, ws: false } as object)
    const http = createHttpServer(server.middlewares)
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    try {
      const { code } = (await server.transformRequest('/index.md'))!
      const urls = [...code.matchAll(/[^\s"'`(,]*\/[\da-f]{16}\/[^\s"'`),\\]+/g)].map(([url]) => url)
      expect(new Set(urls).size).toBe(6)
      const { port } = http.address() as AddressInfo
      const response = await fetch(new URL(urls[0]!, `http://127.0.0.1:${port}`))
      expect(response.headers.get('content-type')).toBe('image/avif')
    } finally {
      http.close()
      await server.close()
    }
  })
})

/** Builds a page for a server, and returns what it renders. */
async function render(
  files: Record<string, string>,
  server: string,
  plugins: PluginOption[],
  options: ImageOptions = {},
) {
  const site = await fixture(
    { ...files, 'src/hero.jpg': hero, 'public/pub.jpg': hero, 'src/server.js': server },
    { report: 'verbose', ...options },
    plugins,
  )
  const { dir, files: output } = await site.build({ build: { ssr: 'src/server.js', ssrEmitAssets: true } })
  const entry = output.find((file) => /^server\.m?js$/.test(file))!
  const module = (await import(pathToFileURL(path.join(dir, entry)).href)) as {
    html(): string | Promise<string>
  }
  const html = (await module.html()).replace(/<link rel="preload"[^>]*>/g, '')
  return { html, dir, files: output, messages: site.messages.join('\n') }
}

const page = `# Title

![Alone](./hero.jpg)

Text ![inline](./hero.jpg "T & t") more ![public](/pub.jpg)

![Missing](./nope.jpg)
`

describe('Markdown files with unplugin-vue-markdown', () => {
  const server = `import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import Page from './page.md'
export const html = () => renderToString(createSSRApp(Page))`
  const plugins = () => [vue({ include: [/\.vue$/, /\.md$/] }), vueMarkdown({})]

  it('get a <picture> for each image', async () => {
    const { html, dir } = await render({ 'src/page.md': page.replace(/!\[Missing.*/, '') }, server, plugins())
    expect(outline(html, 'alt', 'title')).toContain(
      '<p><picture><img alt="Alone"></picture></p><p>Text <picture><img alt="inline" title="T &amp; t"></picture> more <picture><img alt="public"></picture></p>',
    )
    expect(await types(html, dir)).toEqual(Array.from({ length: 3 }, () => all).flat())
  })
})

describe('Markdown files with mdsvex', () => {
  const server = `import { render } from 'svelte/server'
import Page from './page.svx'
export const html = () => render(Page).body`
  const extensions = ['.svelte', '.svx']
  const plugins = () => [mdsvex(), svelte({ configFile: false, extensions })]

  it('get a <picture> for each image', async () => {
    const { html, dir, files } = await render(
      { 'src/page.svx': page.replace(/!\[Missing.*/, '') },
      server,
      plugins(),
    )
    expect(outline(html, 'alt', 'title')).toBe(
      '<h1>Title</h1><p><picture><img alt="Alone"></picture></p><p>Text <picture><img alt="inline" title="T &amp; t"></picture> more <picture><img alt="public"></picture></p>',
    )
    expect(await types(html, dir)).toEqual(Array.from({ length: 3 }, () => all).flat())
    // The import that mdsvex adds is not needed any more.
    expect(files.filter((file) => /hero-\w+\.jpg$/.test(file) && !/\d+w/.test(file))).toEqual([])
  })

  it('leaves files alone that do not become components', async () => {
    const { html } = await render(
      { 'src/page.md': '<img src="./hero.jpg"> ![a](./hero.jpg)' },
      `import text from './page.md'\nexport const html = () => text`,
      [
        {
          name: 'text',
          transform: (code: string, id: string) =>
            id.endsWith('.md') ? `export default ${JSON.stringify(code)}` : undefined,
        },
        plugins(),
      ],
    )
    expect(html).toBe('<img src="./hero.jpg"> ![a](./hero.jpg)')
  })
})

describe('MDX files', () => {
  const server = (props = '{}') => `import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Page from './page.mdx'
export const html = () => renderToStaticMarkup(createElement(Page, ${props}))`

  it.each([
    ['before', false],
    ['after', true],
  ])('get a <picture> for each image, also when the plugin comes %s MDX', async (_, first) => {
    const files = {
      'src/page.mdx': `import photo from './hero.jpg'\n\n${page}
<img src={photo} alt="imported" className="wide" />

<div>
  ![nested](./hero.jpg)
</div>

<picture><source media="(width > 1px)" srcSet="./hero.jpg" /><img src="./hero.jpg" alt="own" /></picture>

{[1, 2].map((n) => <img key={n} src="./hero.jpg" alt={'n' + n} />)}
`,
    }
    const plugins: PluginOption[] = [mdx()]
    const { html, dir, messages, files: output } = await render(files, server(), first ? [mdx()] : plugins)
    expect(outline(html, 'alt', 'title', 'class')).toBe(
      [
        '<h1>Title</h1><p><picture><img alt="Alone"></picture></p>',
        '<p>Text <picture><img alt="inline" title="T &amp; t"></picture> more ',
        '<picture><img alt="public"></picture></p>',
        '<p><img alt="Missing"></p>',
        '<picture><img alt="imported" class="wide"></picture>',
        '<div><p><picture><img alt="nested"></picture></p></div>',
        '<picture><img alt="own"></picture>',
        '<picture><img alt="n1"></picture><picture><img alt="n2"></picture>',
      ].join(''),
    )
    expect(await types(html.replace(/<p><img[^>]*Missing[^>]*><\/p>/, ''), dir)).toEqual([
      ...Array.from({ length: 5 }, () => all).flat(),
      ...all,
      ...all,
      ...all,
      ...all,
    ])
    // In the file of the author, not in what MDX creates from it.
    expect(messages).toContain('src/page.mdx:9 Image not found: ./nope.jpg')
    // Nothing uses the import any more.
    expect(output.filter((file) => /^assets\/hero-[\w-]{8}\.jpg$/.test(file))).toEqual([])
  })

  it('can be .md files that MDX compiles', async () => {
    const { html, dir } = await render(
      { 'src/page.md': 'Text ![a](./hero.jpg)' },
      server().replace('page.mdx', 'page.md'),
      [mdx()],
    )
    expect(outline(html)).toBe('<p>Text <picture><img></picture></p>')
    expect(await types(html, dir)).toEqual(all)
  })

  it('still use the components that replace images', async () => {
    const component = `(props) => createElement('b', { title: props.alt }, createElement('img', props))`
    const { html, dir } = await render(
      { 'src/page.mdx': '![a](./hero.jpg)\n\n<img src="./hero.jpg" alt="b" />' },
      server(`{ components: { img: ${component} } }`),
      [mdx()],
    )
    expect(outline(html, 'alt', 'title')).toBe(
      '<p><picture><b title="a"><img alt="a"></b></picture></p><picture><img alt="b"></picture>',
    )
    expect(await types(html, dir)).toEqual([...all, ...all])
  })

  it('stay as they are with markdown: false', async () => {
    const { html } = await render({ 'src/page.mdx': '![a](/pub.jpg)' }, server(), [mdx()], {
      markdown: false,
    })
    expect(html).toBe('<p><img src="/pub.jpg" alt="a"/></p>')
  })
})

it('warns when a Markdown plugin runs too late', async () => {
  const site = await fixture({ 'index.html': '<p>' }, {}, [])
  await site.build({ plugins: [mdsvex()] })
  expect(site.messages.join('\n')).toContain('because mdsvex runs later')
})
