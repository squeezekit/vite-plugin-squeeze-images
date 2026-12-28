import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import react from '@vitejs/plugin-react'
import vue from '@vitejs/plugin-vue'
import { createBuilder, createServer, type InlineConfig, type Plugin, type PluginOption } from 'vite'
import { describe, expect, it } from 'vite-plus/test'
import squeezeImages, { type ImageOptions } from '../src/index.ts'
import { fast, fixture, jpeg, photo } from './helpers.ts'

const svg = (color = '#1d5fc4'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${color}"/></svg>`

type Files = Record<string, string | Buffer>
type Link = Record<string, string>

/** Reads the links in HTML. */
const parse = (html: string): Link[] =>
  [...html.matchAll(/<link\b([^>]*)>/g)].map(([, attributes = '']) =>
    Object.fromEntries(
      [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name!, value!]),
    ),
  )

const summary = (links: Link[]): string[] =>
  links.map(({ rel, href, sizes, media }) =>
    [rel, /\.\w+$/.exec(href!)?.[0] ?? href, sizes ?? '-', ...(media ? [media.slice(23, -1)] : [])].join(' '),
  )

const FULL = [
  'icon .ico 16x16 32x32 48x48',
  'icon .png 192x192',
  'icon .svg -',
  'apple-touch-icon .png 180x180',
]

/** Builds `src/entry` for a server and calls its `links()`, which returns HTML or objects. */
async function linksOf(
  files: Files,
  plugins: PluginOption[] = [],
  options: ImageOptions = {},
  config: InlineConfig = {},
) {
  const entry = Object.keys(files).find((name) => /^src\/entry\.\w+$/.test(name))!
  const site = await fixture({ 'src/logo.svg': svg(), ...files }, options, plugins)
  const build = { ssr: entry, emitAssets: true, ...config.build }
  const output = await site.build({ ...config, build })
  const name = output.files.find((file) => /^entry\.m?js$/.test(file))!
  const module = (await import(pathToFileURL(path.join(output.dir, name)).href)) as {
    links(): string | Link[]
  }
  const result = module.links()
  const links = typeof result === 'string' ? parse(result) : result
  // Every link has to lead to a file.
  for (const { href } of links) {
    if (href!.startsWith('/assets/')) await readFile(path.join(output.dir, href!))
  }
  return { site, output, links, html: typeof result === 'string' ? result : '' }
}

const jsx = (component: string): Files => ({
  'src/App.tsx': component,
  'src/entry.tsx': `import { renderToStaticMarkup } from 'react-dom/server'\nimport App from './App'\nexport const links = () => renderToStaticMarkup(<App />)`,
})
const inSvelte = (component: string): Files => ({
  'src/App.svelte': component,
  'src/entry.js': `import { render } from 'svelte/server'\nimport App from './App.svelte'\nexport const links = () => render(App).head`,
})

describe('icons in JSX', () => {
  it.each([
    ['an import', `import logo from './logo.svg'`, '{logo}'],
    ['a relative URL', '', '"./logo.svg"'],
    ['a file in public/', '', '"/pub.svg"'],
  ])('come from %s', async (_, statement, href) => {
    const { links, output } = await linksOf(
      {
        ...jsx(`${statement}
          export default () => <html><head><link rel="icon" href=${href} /><title>a</title></head></html>`),
        'public/pub.svg': svg(),
      },
      [react()],
    )
    expect(summary(links)).toEqual(FULL)
    // Vite would put this small file into the page, where Chromium does not know that it is an SVG.
    expect(output.files.some((file) => /^assets\/logo-.*\.svg$/.test(file))).toBe(!href.includes('pub'))
  })

  it('replace a large PNG, and nothing imports the old one', async () => {
    const { links, output } = await linksOf(
      {
        ...jsx(`import logo from './logo.png'
          export default () => <><link rel="icon" type="image/x-icon" href={logo} /></>`),
        'src/logo.png': await photo(600, 600).png().toBuffer(),
      },
      [react()],
    )
    expect(summary(links)).toEqual([FULL[0], FULL[1], FULL[3]])
    expect(links[1]!['type']).toBe('image/png')
    expect(output.files.some((file) => /logo-[^/]+\.png$/.test(file))).toBe(false)
  })

  it('support dark mode', async () => {
    const { links } = await linksOf(
      {
        ...jsx(`import logo from './logo.svg'
          import dark from './dark.svg'
          export default () => <head>
            <link rel="icon" href={dark} media="(prefers-color-scheme: dark)" />
            <link rel="icon" href={logo} media="(prefers-color-scheme: light)" />
          </head>`),
        'src/dark.svg': svg('#fff'),
      },
      [react()],
    )
    expect(summary(links)).toEqual([
      'icon .ico 16x16 32x32 48x48 dark',
      'icon .png 192x192 dark',
      'icon .ico 16x16 32x32 48x48 light',
      'icon .png 192x192 light',
      'icon .svg - dark',
      'icon .svg - light',
      'apple-touch-icon .png 180x180',
    ])
  })

  it.each([
    ['without a neighbor', `export default () => <link rel="icon" href="/pub.svg" />`, undefined],
    [
      'with a spread',
      `const props = { href: '/pub.svg' }; export default () => <><link rel="icon" href="/a.svg" {...props} /></>`,
      'a spread may override href',
    ],
    [
      'that depend on a condition',
      `const dark = true; export default () => <><link rel="icon" href={dark ? '/pub.svg' : '/b.svg'} /></>`,
      'href is only known at runtime',
    ],
    [
      'in several places',
      `export default () => <><div><link rel="icon" href="/pub.svg" /></div><link rel="icon" href="/pub.svg" /></>`,
      'icons in several places of one file',
    ],
    [
      'with data-srcset-ignore',
      `export default () => <><link rel="icon" href="/pub.svg" data-srcset-ignore /></>`,
      'data-srcset-ignore',
    ],
  ])('stay the same %s', async (_, component, reason) => {
    const { links, html, site } = await linksOf({ ...jsx(component), 'public/pub.svg': svg() }, [react()], {
      report: 'verbose',
    })
    expect(new Set(links.map(({ href }) => href))).toEqual(new Set(['/pub.svg']))
    expect(html).not.toContain('data-srcset')
    if (reason) expect(site.messages.join('\n')).toContain(reason)
  })

  it('stay the same with "favicon: false"', async () => {
    const component = `export default () => <><link rel="icon" href="/pub.svg" /></>`
    const { links } = await linksOf({ ...jsx(component), 'public/pub.svg': svg() }, [react()], {
      favicon: false,
    })
    expect(links).toEqual([{ rel: 'icon', href: '/pub.svg' }])
  })

  it('leave an imported ICO file alone', async () => {
    const { links } = await linksOf(
      {
        ...jsx(`import icon from './own.ico'
          export default () => <><link rel="icon" href={icon} /><img src={icon} alt="" /></>`),
        'src/own.ico': Buffer.alloc(5000, 1),
      },
      [react()],
    )
    // React adds a link that preloads the image.
    expect(summary(links)).toEqual(['preload .ico -', 'icon .ico -'])
  })
})

describe('icons in lists of objects', () => {
  it('work like the links of React Router', async () => {
    const { links } = await linksOf({
      'src/entry.tsx': `import logo from './logo.svg'
        export const links = () => [
          { rel: 'stylesheet', href: '/a.css' },
          { rel: 'icon', href: logo },
          { rel: 'manifest', href: '/site.webmanifest' },
        ]`,
      'public/site.webmanifest': '{}',
    })
    expect(summary(links)).toEqual(['stylesheet .css -', ...FULL, 'manifest .webmanifest -'])
  })

  it.each([`{ rel: 'icon', href }`, `{ 'rel': "icon", 'href': href, type: 'image/svg+xml' as const }`])(
    'understands %s',
    async (link) => {
      const { links } = await linksOf({
        'src/entry.tsx': `import href from './logo.svg'\nexport const links = () => [${link}]`,
      })
      expect(summary(links)).toEqual(FULL)
    },
  )

  it.each([
    [`[{ rel: 'icon', href: '/pub.svg', 'data-srcset-ignore': true }]`],
    [`[{ rel: 'icon', 'data-srcset-ignore': true, href: '/pub.svg' }]`],
  ])('keeps %s', async (list) => {
    const { links } = await linksOf({
      'src/entry.tsx': `export const links = () => ${list}`,
      'public/pub.svg': svg(),
    })
    expect(links).toEqual([{ rel: 'icon', href: '/pub.svg' }])
  })

  it('ignores a parameter with the name of an import', async () => {
    const { links } = await linksOf({
      'src/entry.tsx': `import logo from './logo.svg'
        const list = (logo: string) => [{ rel: 'icon', href: logo }]
        export const links = () => list('/other.svg') || logo`,
    })
    expect(links).toEqual([{ rel: 'icon', href: '/other.svg' }])
  })

  it('works with useHead() in Vue, and other scripts stay the same', async () => {
    const vueFiles = {
      'src/head.ts': `export const list: unknown[] = []\nexport const useHead = (head: { link: unknown[] }) => list.push(...head.link)`,
      'src/App.vue': `<script setup lang="ts">
        import { useHead } from './head'
        import logo from './logo.svg'
        useHead({ link: [{ rel: 'icon', href: logo }] })
      </script>
      <template><p>a</p></template>
      <style scoped>p { color: red }</style>`,
      'src/entry.ts': `import { createSSRApp } from 'vue'
        import { renderToString } from 'vue/server-renderer'
        import App from './App.vue'
        import { list } from './head'
        void renderToString(createSSRApp(App))
        export const links = () => list`,
    }
    const { links } = await linksOf(vueFiles, [vue()])
    expect(summary(links)).toEqual(FULL)
  })
})

describe('icons in Svelte', () => {
  it('work in <svelte:head>', async () => {
    const { links } = await linksOf(
      inSvelte(`<script>
          import logo from './logo.svg'
        </script>
        <svelte:head>
          <link rel="icon" href={logo} />
          <title>a</title>
        </svelte:head>`),
      [svelte({ configFile: false })],
    )
    expect(summary(links)).toEqual(FULL)
  })

  it('work in one branch of a condition', async () => {
    const { links } = await linksOf(
      inSvelte(`<svelte:head>{#if true}<link rel="icon" href="./logo.svg">{/if}</svelte:head>`),
      [svelte({ configFile: false })],
    )
    expect(summary(links)).toEqual(FULL)
  })
})

it('gives a component the same result in every build', async () => {
  const code = async () => {
    const { output, site } = await linksOf(
      jsx(`import logo from './logo.svg'
        export default () => <><link rel="icon" href={logo} /><img src="./logo.svg" alt="" /></>`),
      [react()],
    )
    return (await output.read(/^entry\.m?js$/)).replaceAll(path.basename(site.root), '')
  }
  expect(await code()).toBe(await code())
})

it('also answers requests to /favicon.ico when only a component has the icon', async () => {
  const site = await fixture(
    {
      'src/client.tsx': `export const links = [{ rel: 'icon', href: '/pub.svg' }, { rel: 'manifest', href: '/site.webmanifest' }]\nconsole.log(links)`,
      'public/pub.svg': svg(),
      'public/site.webmanifest': '{ "name": "a" }',
    },
    {},
  )
  const output = await site.build({ build: { rolldownOptions: { input: 'src/client.tsx' } } })
  expect(output.files).toContain('favicon.ico')
  expect(JSON.parse(await output.read('site.webmanifest'))).toMatchObject({ name: 'a', icons: [{}, {}, {}] })
})

describe('files that only the server uses', () => {
  const files = {
    'src/client.ts': `console.log(1)`,
    'src/entry.tsx': `export const links = () => [{ rel: 'icon', href: '/pub.svg' }]`,
    'public/pub.svg': svg(),
  }
  /** Builds both in one process, the client first, like most frameworks. */
  const both = async (emitAssets: boolean) => {
    const site = await fixture(files, { report: 'verbose' })
    const builder = await createBuilder({
      root: site.root,
      configFile: false,
      logLevel: 'silent',
      plugins: [squeezeImages(fast)],
      environments: {
        client: { build: { outDir: 'dist/client', rolldownOptions: { input: 'src/client.ts' } } },
        ssr: { build: { outDir: 'dist/server', emitAssets, rolldownOptions: { input: 'src/entry.tsx' } } },
      },
    })
    await builder.build(builder.environments['client']!)
    await builder.build(builder.environments['ssr']!)
    return readFile(path.join(site.root, 'dist/server/entry.js'), 'utf8')
  }

  it('keep their icons, because new ones would be missing', async () => {
    const code = await both(false)
    expect(code).toContain('/pub.svg')
    expect(code).not.toContain('.ico')
  })

  it('get new icons when the server writes them', async () => {
    expect(await both(true)).toContain('.ico')
  })
})

describe('app.html of SvelteKit', () => {
  /** What SvelteKit writes for a template. */
  const generated = (html: string): string => `export const options = {
	app_template_contains_nonce: false,
	templates: {
		app: ({ head, body, assets, nonce, env }) => ${JSON.stringify(html)
      .replace('%sveltekit.head%', '" + head + "')
      .replace('%sveltekit.body%', '" + body + "')
      .replaceAll('%sveltekit.assets%', '" + assets + "')
      .replace(/%sveltekit\.env\.([^%]+)%/g, (_, name) => `" + (env[${JSON.stringify(name)}] ?? "") + "`)},
	}
};\n`
  /** SvelteKit warns about plugins with this hook, because it never calls it. */
  let warnings: string[] = []
  const kit: Plugin = {
    name: 'kit',
    api: { options: { files: { appTemplate: 'src/app.html' } } },
    configResolved({ plugins }) {
      warnings = plugins.filter((plugin) => plugin.transformIndexHtml).map(({ name }) => name)
    },
  }
  const build = async (html: string, options: ImageOptions = {}) => {
    const site = await fixture(
      {
        '.svelte-kit/generated/build/server.js': generated(html),
        'src/app.html': html,
        'public/logo.svg': svg(),
        'public/splash.jpg': await jpeg(400, 300),
      },
      { report: 'verbose', ...options },
      [kit],
    )
    const output = await site.build({
      build: { ssr: '.svelte-kit/generated/build/server.js', emitAssets: true },
    })
    const { options: result } = (await import(pathToFileURL(path.join(output.dir, 'server.js')).href)) as {
      options: { templates: { app(values: object): string } }
    }
    const values = { head: '<title>a</title>', body: '<p>b</p>', assets: '/sub', env: { A: 'x' } }
    return { site, output, html: result.templates.app(values) }
  }

  it('gets icons and images', async () => {
    const { html, output, site } = await build(
      `<!doctype html>\n<html lang="%sveltekit.env.A%"><head>\n<link rel="icon" href="%sveltekit.assets%/logo.svg" />\n%sveltekit.head%</head>` +
        `<body><img src="%sveltekit.assets%/splash.jpg" alt="ş &quot;" />%sveltekit.body%</body></html>`,
    )
    expect(summary(parse(html))).toEqual(FULL)
    expect(html).toContain('href="/sub/logo.svg"')
    expect(html).toContain('<html lang="x">')
    expect(html).toContain('<title>a</title></head>')
    expect(html).toMatch(
      /<picture><source type="image\/avif"[^>]* srcset="\/assets\/splash-100w-[^ ]+ 100w, /,
    )
    expect(html).toMatch(/ alt="ş &quot;" \/><\/picture><p>b<\/p><\/body><\/html>$/)
    for (const [, url] of html.matchAll(/"(\/assets\/[^" ]+)/g)) await readFile(path.join(output.dir, url!))
    // Messages name the file of the author.
    expect(site.messages.join('\n')).toContain('public/logo.svg -> 3 icons')
  })

  it('stays the same when there is nothing to do', async () => {
    const text =
      '<img src="splash.jpg"><img src="%sveltekit.env.A%/splash.jpg">%sveltekit.head%%sveltekit.body%'
    const { html, site } = await build(text)
    expect(html).toBe('<img src="splash.jpg"><img src="x/splash.jpg"><title>a</title><p>b</p>')
    expect(site.messages.join('\n')).toMatch(/src\/app\.html:1 .*use %sveltekit\.assets%/)
  })

  it('is not processed with "html: false"', async () => {
    const { html } = await build(
      '<img src="%sveltekit.assets%/splash.jpg">%sveltekit.head%%sveltekit.body%',
      {
        html: false,
      },
    )
    expect(html).toContain('<img src="/sub/splash.jpg">')
  })

  it('does not cause a warning', async () => {
    await build('%sveltekit.head%%sveltekit.body%')
    expect(warnings.filter((name) => name.includes('squeeze'))).toEqual([])
  })
})

it('imports a relative icon in dev, and creates nothing', async () => {
  const site = await fixture({
    'src/logo.svg': svg(),
    'src/links.tsx': `export const links = [{ rel: 'icon', href: './logo.svg' }]`,
  })
  const server = await createServer({
    root: site.root,
    configFile: false,
    logLevel: 'silent',
    server: { middlewareMode: true, ws: false },
    plugins: [squeezeImages(fast)],
  })
  try {
    const { links } = (await server.ssrLoadModule('/src/links.tsx')) as { links: Link[] }
    expect(links).toEqual([{ rel: 'icon', href: expect.stringMatching(/^(?:\/src\/logo\.svg|data:)/) }])
  } finally {
    await server.close()
  }
})
