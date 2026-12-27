import path from 'node:path'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import react from '@vitejs/plugin-react'
import vue from '@vitejs/plugin-vue'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { createServer, type InlineConfig, type PluginOption } from 'vite'
import squeezeImages, { type ImageOptions } from '../src/index.ts'
import { fast, fixture, jpeg, photo, type Output } from './helpers.ts'

let hero: Buffer
let small: Buffer
let logo: Buffer
beforeAll(async () => {
  ;[hero, small, logo] = await Promise.all([jpeg(400, 300), jpeg(200, 150), photo(256, 256).png().toBuffer()])
})

type Attributes = Record<string, string>

const attributesOf = (tag: string): Attributes =>
  Object.fromEntries(
    [...tag.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [name, value]),
  )
const tags = (html: string, name: string): Attributes[] =>
  Array.from(html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g')), ([tag]) => attributesOf(tag))
const preloads = (html: string): Attributes[] => tags(html, 'link').filter(({ rel }) => rel === 'preload')

const LINK = '<link rel="preload" as="image" href="/src/hero.jpg">'
const page = (head: string, body = ''): string =>
  `<!doctype html>\n<html><head>\n  ${head}\n</head><body>${body}</body></html>\n`

interface Settings {
  options?: ImageOptions
  files?: Record<string, string | Buffer>
  plugins?: PluginOption[]
  config?: InlineConfig
}

async function render(html: string, { options, files, plugins, config }: Settings = {}) {
  const site = await fixture(
    {
      'index.html': html,
      'src/hero.jpg': hero,
      'src/small.jpg': small,
      'public/pub.jpg': hero,
      ...files,
    },
    options,
    plugins,
  )
  const output = await site.build(config)
  const result = await output.read('index.html')
  return { html: result, links: preloads(result), output, site }
}

const originals = ({ files }: Output): string[] => files.filter((file) => /hero-[\w-]{8}\.jpg$/.test(file))

/** A link has to say the same as the element, or browsers load two files. */
function expectSame({ link, element }: { link: Attributes; element: Attributes }): void {
  expect(link.imagesrcset).toBe(element.srcset)
  expect(link.imagesizes).toBe(element.sizes)
  expect(link.type).toBe(element.type)
  expect(link).not.toHaveProperty('href')
}

describe('a preload for an image in the same page', () => {
  it('loads what the first <source> loads, and not the original', async () => {
    const { html, links, output } = await render(page(LINK, '<img src="./src/hero.jpg" alt="">'))
    const [source] = tags(html, 'source')
    expect(source!.type).toBe('image/avif')
    expect(source!.srcset).toMatch(/ 100w, .* 200w$/)
    expect(links).toHaveLength(1)
    expectSame({ link: links[0]!, element: source! })
    expect(originals(output)).toEqual([])
  })

  it('keeps the other attributes', async () => {
    const link = LINK.replace('>', ' fetchpriority="high" media="(min-width: 1px)" type="image/jpeg">')
    const { links } = await render(page(link, '<img src="./src/hero.jpg" alt="">'))
    expect(links[0]).toMatchObject({ fetchpriority: 'high', media: '(min-width: 1px)', type: 'image/avif' })
  })

  it('has a plain href when there is only one file', async () => {
    const body = '<img src="./src/small.jpg" alt="">'
    const { html, links } = await render(page(LINK.replace('hero', 'small'), body), {
      options: { widths: [800] },
    })
    expect(links).toEqual([
      { rel: 'preload', as: 'image', type: 'image/avif', href: tags(html, 'source')[0]!.srcset },
    ])
  })

  it('has no type when there is only one format', async () => {
    const link = LINK.replace('>', ' type="image/jpeg">')
    const { html, links } = await render(page(link, '<img src="./src/hero.jpg" alt="">'), {
      options: { formats: ['webp'] },
    })
    expectSame({ link: links[0]!, element: tags(html, 'img')[0]! })
  })

  it.each([
    ['own sizes', 'sizes="50vw"', '50vw'],
    ['a width', 'width="150"', '(max-width: 150px) 100vw, 150px'],
    ['late loading', 'loading="lazy"', '(max-width: 400px) 100vw, 400px'],
  ])('uses the sizes of an image with %s', async (_, attributes, sizes) => {
    const { links } = await render(page(LINK, `<img src="./src/hero.jpg" ${attributes} alt="">`))
    expect(links[0]!.imagesizes).toBe(sizes)
  })

  it('follows an image that does not load late', async () => {
    const body = ['loading="lazy" sizes="10vw"', 'sizes="20vw"', 'sizes="30vw"']
      .map((attributes) => `<img src="./src/hero.jpg" ${attributes} alt="">`)
      .join('')
    const { links } = await render(page(LINK, body))
    expect(links[0]!.imagesizes).toBe('20vw')
  })

  it('works with a srcset that the author wrote', async () => {
    const list = './src/small.jpg 200w, ./src/hero.jpg 400w'
    const link = `<link rel="preload" as="image" imagesrcset="${list}" imagesizes="50vw">`
    const { html, links } = await render(
      page(link, `<img src="./src/hero.jpg" srcset="${list}" sizes="50vw" alt="">`),
      { options: { formats: ['avif', 'webp'] } },
    )
    expectSame({ link: links[0]!, element: tags(html, 'source')[0]! })
    expect(links[0]!.imagesrcset).toMatch(/ 100w, .* 200w, .* 400w$/)
  })

  it('works with densities', async () => {
    const body = '<img src="./src/small.jpg" srcset="./src/hero.jpg 2x" alt="">'
    const { html, links } = await render(page(LINK, body))
    const [source] = tags(html, 'source')
    expect(source!.srcset).toMatch(/avif, .*avif 2x$/)
    expect(links[0]!.imagesrcset).toBe(source!.srcset)
    expect(links[0]).not.toHaveProperty('imagesizes')
  })

  it('works with a <picture> for different screens', async () => {
    const link = (name: string, media: string): string =>
      `<link rel="preload" as="image" href="/src/${name}.jpg" media="${media}">`
    const { html, links } = await render(
      page(
        link('small', '(max-width: 600px)') + link('hero', '(min-width: 601px)'),
        '<picture><source media="(max-width: 600px)" srcset="./src/small.jpg"><img src="./src/hero.jpg" alt=""></picture>',
      ),
    )
    const sources = tags(html, 'source').filter(({ type }) => type === 'image/avif')
    expect(sources.map(({ media }) => media)).toEqual(['(max-width: 600px)', undefined])
    for (const [index, element] of sources.entries()) expectSame({ link: links[index]!, element })
    expect(links.map(({ media }) => media)).toEqual(['(max-width: 600px)', '(min-width: 601px)'])
  })

  it('stays when a file of the author comes first', async () => {
    const avif = await photo(400, 300).avif({ effort: 0 }).toBuffer()
    const link = '<link rel="preload" as="image" type="image/avif" href="/src/own.avif">'
    const { links } = await render(
      page(
        link,
        '<picture><source type="image/avif" srcset="./src/own.avif"><img src="./src/hero.jpg" alt=""></picture>',
      ),
      { files: { 'src/own.avif': avif } },
    )
    expect(links[0]!.href).toMatch(/^\/assets\/own-[\w-]+\.avif$/)
    expect(links[0]!.type).toBe('image/avif')
  })

  it.each(['/alt/', './'])('works for files in public/ with base %s', async (base) => {
    const { html, links } = await render(
      page('<link rel="preload" as="image" href="/pub.jpg">', '<img src="/pub.jpg" alt="">'),
      { config: { base } },
    )
    expectSame({ link: links[0]!, element: tags(html, 'source')[0]! })
    expect(links[0]!.imagesrcset).toContain(`${base}assets/pub-100w-`)
  })

  it('goes when the image becomes a part of the page', async () => {
    const { html, output } = await render(page(`${LINK}\n  <title>a</title>`, '<img src="./src/hero.jpg">'), {
      config: { build: { assetsInlineLimit: 1e6 } },
    })
    expect(html).toContain('<img width="400" height="300" src="data:image/')
    expect(html).toContain('<head>\n  <title>a</title>')
    expect(output.files.toSorted()).toEqual(['index.html', 'pub.jpg'])
  })

  it('works for SVG files', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><!-- ${'x'.repeat(5000)} --><path d="M0 0h9v9z"/></svg>`
    const { html, links } = await render(
      page('<link rel="preload" as="image" href="/src/a.svg">', '<img src="./src/a.svg" alt="">'),
      {
        files: { 'src/a.svg': svg },
        options: { svg: true },
        config: { build: { assetsInlineLimit: 0 } },
      },
    )
    expect(links).toEqual([{ rel: 'preload', as: 'image', href: tags(html, 'img')[0]!.src }])
  })
})

describe('a preload stays as it is', () => {
  it('for an image that no element shows', async () => {
    const { links } = await render(page(LINK, '<img src="./src/small.jpg" alt="">'))
    expect(links).toEqual([
      { rel: 'preload', as: 'image', href: expect.stringMatching(/hero-[\w-]+\.jpg$/) as string },
    ])
  })

  it('for an image that stays as it is', async () => {
    const { links } = await render(page(LINK, '<img src="./src/hero.jpg" data-srcset-ignore alt="">'))
    expect(links[0]!.href).toMatch(/hero-[\w-]+\.jpg$/)
  })

  it('for other kinds of files, other servers and other links', async () => {
    const head = [
      '<link rel="preload" as="fetch" href="/pub.jpg">',
      '<link rel="prefetch" as="image" href="/pub.jpg">',
      '<link rel="preload" as="image" href="https://example.com/pub.jpg">',
    ]
    const { html } = await render(page(head.join('\n'), '<img src="/pub.jpg" alt="">'))
    for (const link of head) expect(html).toContain(link)
  })

  it.each([
    ['data-srcset-ignore', /^\/assets\/hero-[\w-]+\.jpg$/],
    ['vite-ignore', /^\/src\/hero\.jpg$/],
  ])('with %s, and does not change what happens to icons', async (attribute, href) => {
    const link = LINK.replace('>', ` ${attribute}>`)
    const { html, links } = await render(
      page(`<link rel="icon" href="/src/logo.png">${link}`, '<img src="./src/hero.jpg" alt="">'),
      { files: { 'src/logo.png': logo } },
    )
    expect(links).toEqual([{ rel: 'preload', as: 'image', href: expect.stringMatching(href) as string }])
    expect(html).toContain('rel="apple-touch-icon"')
  })

  it('and other settings on it are an error', async () => {
    const link = LINK.replace('>', ' data-srcset-widths="100">')
    await expect(render(page(link, '<img src="./src/hero.jpg" alt="">'))).rejects.toThrow(
      '"data-srcset-widths" does not work on <link>. Available: data-srcset-ignore.',
    )
    const { links } = await render(page(link, '<img src="./src/hero.jpg" alt="">'), {
      options: { onError: 'warn' },
    })
    expect(Object.keys(links[0]!)).toEqual(['rel', 'as', 'href'])
  })
})

describe('a preload for an image in a component', () => {
  const body = '<div id="app"></div><script type="module" src="/src/main.js"></script>'
  const all = String.raw`hero-100w-[\w-]+\.avif 100w, \S+hero-200w-[\w-]+\.avif 200w`
  const kinds: Record<string, Settings> = {
    React: {
      plugins: [react()],
      files: {
        'src/main.js': `import App from './App.jsx'\nconsole.log(App)`,
        'src/App.jsx': `import hero from './hero.jpg'\nexport default () => <img src={hero} sizes="50vw" alt="" />`,
      },
    },
    Vue: {
      plugins: [vue()],
      files: {
        'src/main.js': `import App from './App.vue'\nconsole.log(App)`,
        'src/App.vue': `<template><img src="./hero.jpg" :sizes="'50vw'" alt=""></template>`,
      },
    },
    Svelte: {
      plugins: [svelte({ configFile: false })],
      files: {
        'src/main.js': `import App from './App.svelte'\nconsole.log(App)`,
        'src/App.svelte': `<script>import hero from './hero.jpg'</script>\n<img src={hero} sizes="50vw" alt="">`,
      },
    },
  }

  it.each(Object.keys(kinds))('loads what %s loads', async (kind) => {
    const { links } = await render(page(LINK, body), kinds[kind])
    expect(links).toEqual([
      {
        rel: 'preload',
        as: 'image',
        type: 'image/avif',
        imagesrcset: expect.stringMatching(new RegExp(`^/assets/${all}$`)) as string,
        imagesizes: '50vw',
      },
    ])
  })

  it.each<[name: string, config: InlineConfig, start: string]>([
    ['base /alt/', { base: '/alt/' }, '/alt/assets/'],
    ['a relative base', { base: './' }, './assets/'],
    ['base on a CDN', { base: 'https://cdn.example.com/a/' }, 'https://cdn.example.com/a/assets/'],
    [
      'renderBuiltUrl',
      { experimental: { renderBuiltUrl: (name, { hostType }) => `https://${hostType}.example.com/${name}` } },
      'https://html.example.com/assets/',
    ],
  ])('works with %s', async (_, config, start) => {
    const { links } = await render(page(LINK, body), { ...kinds.React, config })
    expect(links[0]!.imagesrcset).toMatch(new RegExp(`^${start}${all}$`))
  })

  it('works in a page in a folder', async () => {
    const site = await fixture(
      { 'deep/a/index.html': page(LINK, body), 'src/hero.jpg': hero, ...kinds.React!.files },
      {},
      kinds.React!.plugins,
    )
    const output = await site.build({
      base: './',
      build: { rolldownOptions: { input: path.join(site.root, 'deep/a/index.html') } },
    })
    const [link] = preloads(await output.read('deep/a/index.html'))
    expect(link!.imagesrcset).toMatch(new RegExp(String.raw`^\.\./\.\./assets/${all}$`))
  })

  it('follows the first image, whichever is ready first', async () => {
    const App = `import hero from './hero.jpg'
      export default () => <><img src={hero} loading="lazy" sizes="10vw" /><img src={hero} sizes="20vw" /><img src={hero} sizes="30vw" /></>`
    const { links } = await render(page(LINK, body), {
      ...kinds.React,
      files: { ...kinds.React!.files, 'src/App.jsx': App },
    })
    expect(links[0]!.imagesizes).toBe('20vw')
  })

  it('stays when nobody knows the sizes', async () => {
    const App = `import hero from './hero.jpg'\nexport default ({ sizes }) => <img src={hero} sizes={sizes} />`
    const { links } = await render(page(LINK, body), {
      ...kinds.React,
      files: { ...kinds.React!.files, 'src/App.jsx': App },
    })
    expect(links[0]!.href).toMatch(/hero-[\w-]+\.jpg$/)
  })

  it('stays with data-srcset-ignore', async () => {
    const link = LINK.replace('>', ' data-srcset-ignore>')
    const { links } = await render(page(link, body), kinds.React)
    expect(links).toEqual([
      { rel: 'preload', as: 'image', href: expect.stringMatching(/hero-[\w-]+\.jpg$/) as string },
    ])
  })

  it('does not mistake a file on another server for its own', async () => {
    const link = '<link rel="preload" as="image" href="https://example.com/pub.jpg">'
    const App = `export default () => <img src="/pub.jpg" />`
    const files = { ...kinds.React!.files, 'src/App.jsx': App }
    const other = await render(page(link, body), { ...kinds.React, files })
    expect(other.html).toContain(link)
    const own = await render(page(link.replace('https://example.com', ''), body), { ...kinds.React, files })
    expect(own.links[0]!.imagesrcset).toContain('/assets/pub-100w-')
  })

  it('works without images in CSS, but not without HTML', async () => {
    const css = await render(page(LINK, body), { ...kinds.React, options: { css: false } })
    expect(css.links[0]).toHaveProperty('imagesrcset')
    const none = await render(page(LINK, body), { ...kinds.React, options: { html: false } })
    expect(none.links[0]!.href).toMatch(/hero-[\w-]+\.jpg$/)
  })

  it('leaves no original in an app', async () => {
    const { links, output } = await render(page(LINK, body), {
      ...kinds.React,
      options: { app: true, formats: 'auto', widths: [200] },
      config: { build: { assetsInlineLimit: 0 } },
    })
    expect(links).toEqual([
      { rel: 'preload', as: 'image', href: expect.stringMatching(/hero-200w-[\w-]+\.avif$/) as string },
    ])
    expect(originals(output)).toEqual([])
  })

  it('works when the plugin is used twice', async () => {
    const App = `import hero from './hero.jpg'\nimport small from './small.jpg'\nexport default () => <><img src={hero} /><img src={small} /></>`
    const { links } = await render(
      page(LINK + LINK.replace('hero', 'small') + LINK.replace('>', ' data-srcset-ignore>'), body),
      {
        plugins: kinds.React!.plugins!,
        files: { ...kinds.React!.files, 'src/App.jsx': App },
        options: { exclude: '**/hero.jpg' },
        config: { plugins: [squeezeImages({ ...fast, formats: ['webp'], include: '**/hero.jpg' })] },
      },
    )
    expect(links[0]!.imagesrcset).toMatch(/hero-100w-[\w-]+\.webp 100w/)
    expect(links[0]).not.toHaveProperty('type')
    expect(links[1]!.imagesrcset).toMatch(/small-100w-[\w-]+\.avif 100w/)
    expect(Object.keys(links[2]!)).toEqual(['rel', 'as', 'href'])
  })
})

describe('a preload for a background in CSS', () => {
  const body = '<link rel="stylesheet" href="/src/a.css"><div class="a"></div>'
  const files = { 'src/a.css': '.a { background: url(./hero.jpg) }' }

  it.each(['/', '/alt/', './'])('loads the best format with base %s', async (base) => {
    const { links, output } = await render(page(LINK, body), { files, config: { base } })
    const css = await output.read(/\.css$/)
    const name = /hero-400w-[\w-]+\.avif/.exec(css)![0]
    expect(links).toEqual([
      { rel: 'preload', as: 'image', type: 'image/avif', href: `${base}assets/${name}` },
    ])
    const { format } = await sharp(path.join(output.dir, 'assets', name)).metadata()
    expect(format).toBe('heif')
  })

  it('has no type when all browsers get the same file', async () => {
    const { links, output } = await render(page(LINK, body), {
      files,
      options: { app: true, formats: 'auto' },
      config: { build: { assetsInlineLimit: 0 } },
    })
    expect(links).toEqual([
      { rel: 'preload', as: 'image', href: expect.stringMatching(/hero-400w-[\w-]+\.avif$/) as string },
    ])
    expect(originals(output)).toEqual([])
  })

  it('goes when the new file becomes a part of the stylesheet', async () => {
    const { links } = await render(page(LINK, body), {
      files,
      options: { formats: 'auto' },
      config: { build: { assetsInlineLimit: hero.length - 1, target: 'chrome120' } },
    })
    expect(links).toEqual([])
  })

  it('stays when CSS stays as it is', async () => {
    const { links } = await render(page(LINK, body), { files, options: { css: false } })
    expect(links[0]!.href).toMatch(/hero-[\w-]+\.jpg$/)
  })

  it('prefers an element with the same image', async () => {
    const { html, links } = await render(page(LINK, `${body}<img src="./src/hero.jpg" alt="">`), { files })
    expectSame({ link: links[0]!, element: tags(html, 'source')[0]! })
  })
})

describe('a preload in dev', () => {
  async function serve(html: string, options: ImageOptions = {}, more: PluginOption[] = []): Promise<string> {
    const { root } = await fixture({ 'index.html': html, 'src/hero.jpg': hero })
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      cacheDir: path.join(root, 'node_modules/.vite'),
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      plugins: [squeezeImages({ ...fast, ...options }), more],
    })
    const result = await server.transformIndexHtml('/index.html', html)
    await server.close()
    return result
  }
  const html = page(LINK, '<img src="./src/hero.jpg" alt="">')

  it('loads what the image loads', async () => {
    const result = await serve(html)
    expectSame({ link: preloads(result)[0]!, element: tags(result, 'source')[0]! })
  })

  it('stays with effort.dev: false, and with data-srcset-ignore', async () => {
    const link = { rel: 'preload', as: 'image', href: '/src/hero.jpg' }
    expect(preloads(await serve(html, { effort: { dev: false } }))).toEqual([link])
    const ignored = html.replace('.jpg">', '.jpg" data-srcset-ignore>')
    expect(preloads(await serve(ignored))).toEqual([link])
    expect(preloads(await serve(ignored, { exclude: '**/*' }, [squeezeImages(fast)]))).toEqual([link])
  })
})
