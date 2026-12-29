import { spawn } from 'node:child_process'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { checkMarkup, jpeg } from '../helpers.ts'

/**
 * Builds small projects with real frameworks, and starts their dev servers. They read HTML and
 * public files in their own way, which can change in any version.
 */
const FOLDER = import.meta.dirname
const TMP = path.join(FOLDER, '.tmp')

interface App {
  name: string
  /** The command line program of the framework, and what it needs for a build and for dev. */
  bin: string
  build: string[]
  dev: string[]
  /** Where the photos go. The repository does not contain any. */
  photos: Record<'large' | 'small', string[]>
  output: string
  pages: { file: string; url: string; pictures: number; icons: string[] }[]
}

const FULL = ['.ico 16x16 32x32 48x48', '.png 192x192', '.svg', '.png 180x180']

const apps: App[] = [
  {
    name: 'sveltekit',
    bin: 'vite/bin/vite.js',
    build: ['build'],
    dev: ['dev'],
    photos: {
      large: ['src/lib/photo.jpg', 'src/routes/about/photo.jpg'],
      small: ['static/splash.jpg'],
    },
    output: 'build',
    pages: [
      { file: 'index.html', url: '/', pictures: 2, icons: FULL },
      { file: 'about.html', url: '/about', pictures: 2, icons: [...FULL, ...FULL] },
    ],
  },
  {
    name: 'react-router',
    bin: '@react-router/dev/bin.cjs',
    build: ['build'],
    dev: ['dev'],
    photos: { large: ['app/photo.jpg'], small: ['public/public.jpg'] },
    output: 'build/client',
    pages: [{ file: 'index.html', url: '/', pictures: 2, icons: FULL }],
  },
  {
    name: 'nuxt',
    bin: 'nuxt/bin/nuxt.mjs',
    build: ['generate'],
    dev: ['dev', '--no-fork'],
    photos: { large: ['app/assets/photo.jpg'], small: ['public/public.jpg'] },
    output: '.output/public',
    pages: [{ file: 'index.html', url: '/', pictures: 2, icons: FULL }],
  },
]

const start = (root: string, app: App, args: string[]) => {
  // The test runner sets these, and frameworks would build for tests.
  const { NODE_ENV: _, VITEST: __, TEST: ___, ...env } = process.env
  const child = spawn(process.execPath, [path.join(FOLDER, 'node_modules', app.bin), ...args], {
    cwd: root,
    env: { ...env, NUXT_TELEMETRY_DISABLED: '1' },
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => (log += text))
  const done = new Promise<number | null>((resolve) => child.once('exit', resolve))
  return { child, done, log: () => log }
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolve(port))
    })
  })

const pictures = (html: string): number => html.match(/<picture\b/g)?.length ?? 0

/** Icon links with the end of their URL and their sizes. */
const iconsIn = (html: string): { href: string; summary: string }[] =>
  [...html.matchAll(/<link\b[^>]*\brel="[^"]*icon"[^>]*>/g)].map(([tag]) => {
    const href = /\bhref="([^"]*)"/.exec(tag)![1]!
    const sizes = /\bsizes="([^"]*)"/.exec(tag)?.[1]
    return { href, summary: [/\.\w+$/.exec(href)?.[0], sizes].filter(Boolean).join(' ') }
  })

describe.each(apps)('$name', (app) => {
  const prepare = async (use: string): Promise<string> => {
    const root = path.join(TMP, `${app.name}-${use}`)
    await rm(root, { recursive: true, force: true })
    await mkdir(TMP, { recursive: true })
    await cp(path.join(FOLDER, 'apps', app.name), root, { recursive: true })
    const [large, small] = await Promise.all([jpeg(400, 300), jpeg(300, 200)])
    // Git does not keep empty folders, such as `public/`.
    const files = [...app.photos.large, ...app.photos.small]
    for (const file of files) await mkdir(path.dirname(path.join(root, file)), { recursive: true })
    for (const file of app.photos.large) await writeFile(path.join(root, file), large)
    for (const file of app.photos.small) await writeFile(path.join(root, file), small)
    return root
  }

  describe('build', () => {
    let root: string
    let log: string
    beforeAll(async () => {
      root = await prepare('build')
      const run = start(root, app, app.build)
      const code = await run.done
      log = run.log()
      expect(code, log).toBe(0)
    })

    it.each(app.pages)('$file has responsive images and all icons', async (page) => {
      const dir = path.join(root, app.output)
      const html = await readFile(path.join(dir, page.file), 'utf8')
      expect(pictures(html)).toBe(page.pictures)
      // Opens every file, and compares its real width and format with the markup.
      const tags = await checkMarkup(html.replaceAll('srcSet', 'srcset'), dir)
      expect(tags.filter(({ type }) => type === 'image/avif')).toHaveLength(page.pictures)
      expect(tags.every(({ widths }) => widths.length > 0)).toBe(true)
      const icons = iconsIn(html)
      expect(icons.map(({ summary }) => summary)).toEqual(page.icons)
      for (const { href } of icons) await readFile(path.join(dir, href))
    })

    it('does not make browsers load images that they do not need', async () => {
      const html = await readFile(path.join(root, app.output, 'index.html'), 'utf8')
      expect(
        html.match(/<link[^>]*rel="(?:prefetch|preload)"[^>]*\.(?:avif|webp|ico|png|jpg)[^>]*>/g),
      ).toBeNull()
    })

    it('has no warning about the plugin', () => {
      expect(log.split('\n').filter((line) => /^\s*-.*squeeze/.test(line))).toEqual([])
    })
  })

  it('shows all images in dev', async () => {
    const root = await prepare('dev')
    const port = await freePort()
    const run = start(root, app, [...app.dev, '--port', String(port)])
    try {
      const load = (url: string) => fetch(new URL(url, `http://localhost:${port}`))
      let ready = false
      for (const end = Date.now() + 60_000; !ready && Date.now() < end;) {
        if (run.child.exitCode !== null) break
        await setTimeout(200)
        ready = await load('/').then(
          ({ status }) => status === 200,
          () => false,
        )
      }
      expect(ready, run.log()).toBe(true)
      for (const page of app.pages) {
        const html = await (await load(page.url)).text()
        expect(pictures(html)).toBe(page.pictures)
        const urls = [...html.matchAll(/\bsrcset="([^"]+)"/gi)]
          .flatMap(([, list]) => list!.split(', '))
          .map((candidate) => candidate.split(' ')[0]!)
        expect(urls.length).toBeGreaterThanOrEqual(4 * page.pictures)
        for (const url of urls) {
          const response = await load(url)
          expect([response.status, response.headers.get('content-type')]).toEqual([
            200,
            `image/${/\.(\w+)(?:\?|$)/.exec(url)![1]}`,
          ])
        }
      }
    } finally {
      run.child.kill()
      await run.done
    }
  })
})
