import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  removeUnused,
  sourceFinder,
  stopPrefetching,
  textOf,
  updateMetadata,
  withPublicDir,
} from '@squeezekit/core'
import type MagicString from 'magic-string'
import { normalizePath, type Plugin, type ResolvedConfig, type Rolldown } from 'vite'
import type * as VueCompiler from 'vue/compiler-sfc'
import { createContext, type Context } from './context.ts'
import { MIME, checkJxl, type Prepared, type SourceFormat } from './encoder.ts'
import { writeIcons } from './favicon.ts'
import { resolveOptions, type ImageOptions } from './options.ts'
import { finishPreloads } from './preload.ts'
import { writePublic } from './public.ts'
import { lineAt } from './rewrite.ts'
import { defaultConfig, loadGenerated, resolveGenerated } from './standalone.ts'
import { SvgOptimizer } from './svg.ts'
import { markCss, shrinkInlined, transformCss, transformScript, type CssOutput } from './transforms/css.ts'
import { linksIn, transformHtml } from './transforms/html.ts'
import { transformJsx } from './transforms/jsx.ts'
import { transformMarkdown, type MarkdownSettings } from './transforms/markdown.ts'
import { COMPILED_MDX, transformMdx } from './transforms/mdx.ts'
import { transformSvelte } from './transforms/svelte.ts'
import { SVELTEKIT_TEMPLATE, appTemplateOf, transformAppHtml } from './transforms/sveltekit.ts'
import { transformVue } from './transforms/vue.ts'

export type {
  Effort,
  EffortOptions,
  EncodeOptions,
  FaviconOptions,
  ImageFormat,
  ImageOptions,
} from './options.ts'

const NAME = '@squeezekit/vite-plugin-squeeze-images'
const IMAGE_FILE = /\.(?:png|jpe?g|webp|avif|gif|svg)$/i

/** Loads a compiler from the user's project, so it matches the version they build with. */
async function loadCompiler<T extends { parse: unknown }>(root: string, name: string): Promise<T> {
  const file = createRequire(path.join(root, 'package.json')).resolve(name)
  const module = (await import(pathToFileURL(file).href)) as T & { default?: T }
  return typeof module.parse === 'function' ? module : module.default!
}

/** Encodes an image that the browser asks for in dev, and sends it. */
async function sendPrepared(
  { key, source, format, create }: Prepared,
  { report, config }: Context,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  for (const [name, value] of Object.entries(config.server.headers ?? {})) {
    if (value !== undefined) response.setHeader(name, value)
  }
  // The key is a fingerprint of the content, so the browser can keep the file until it changes.
  const tag = `"${key}"`
  response.setHeader('Cache-Control', 'no-cache')
  let type: SourceFormat = format
  let content: Buffer
  try {
    const cached = request.headers['if-none-match'] === tag
    const { file } = await create()
    response.setHeader('ETag', tag)
    if (cached) {
      response.writeHead(304).end()
      return
    }
    content = await readFile(file)
  } catch (error) {
    // The original is better than a missing image while somebody works on the page.
    report.warn(`${report.relative(source.file)} ${error instanceof Error ? error.message : String(error)}`)
    content = await readFile(source.file)
    type = source.format
  }
  response.setHeader('Content-Type', MIME[type])
  response.setHeader('Content-Length', content.length)
  response.end(request.method === 'HEAD' ? undefined : content)
}

/** A tool that compiles Markdown files, and what it creates from them. */
type MarkdownTool =
  /** Compiles Markdown and Vue in one step, so images have to change before it. */
  | { kind: 'vitepress'; settings: MarkdownSettings }
  /** Creates a component that another plugin compiles, so images have to change between the two. */
  | { kind: 'vue' | 'svelte'; name: string; extensions: string[] }

/** The settings of VitePress that change what an image in Markdown becomes. */
interface VitePressConfig {
  vitepress?: { markdown?: { html?: boolean; attrs?: unknown; image?: false | { lazyLoad?: boolean } } }
}

function findMarkdownTools(config: ResolvedConfig): MarkdownTool[] {
  const tools: MarkdownTool[] = []
  const { vitepress } = config as VitePressConfig
  const { html, attrs, image } = vitepress?.markdown ?? {}
  // Without HTML in Markdown, a <picture> would be shown as text.
  if (vitepress && html !== false) {
    tools.push({
      kind: 'vitepress',
      settings: { attributes: attrs !== false, lazy: Boolean(image && image.lazyLoad) },
    })
  }
  const has = (name: string) => config.plugins.some((plugin) => plugin.name === name)
  if (has('unplugin-vue-markdown')) {
    tools.push({ kind: 'vue', name: 'unplugin-vue-markdown', extensions: ['.md'] })
  }
  if (has('mdsvex')) {
    // Other plugins can read Markdown files too. These are the ones that become components.
    const svelte = config.plugins.find((plugin) => plugin.api?.options?.extensions)
    const extensions: string[] = svelte?.api.options.extensions ?? []
    tools.push({
      kind: 'svelte',
      name: 'mdsvex',
      extensions: extensions.filter((name) => name !== '.svelte'),
    })
  }
  return tools
}

/** Finds the line of an image in a file, when a transform only gets what a tool made from it. */
const lineFinder = (file: string): NonNullable<Context['lineOf']> => {
  let source: string | undefined
  return (url) => {
    try {
      source ??= readFileSync(file, 'utf8')
    } catch {
      source = ''
    }
    return lineAt(source, Math.max(0, source.indexOf(url)))
  }
}

/** Reports the images that a file uses, because it only refers to their new versions. */
const watching = (context: Context, watch: (file: string) => void): Context => ({
  ...context,
  watch,
  plan(request) {
    for (const { file } of request.entries) watch(file)
    return context.plan(request)
  },
  svg:
    context.svg &&
    ((file) => {
      watch(file)
      return context.svg!(file)
    }),
})

/**
 * Turns images into responsive AVIF and WebP versions at build time. Works on
 * plain `<img>` tags, on a `srcset` or `<picture>` you already wrote, and on CSS
 * backgrounds. Also creates all icons a site needs from its `<link rel="icon">`.
 *
 * @example
 * import { defineConfig } from 'vite'
 * import squeezeImages from '@squeezekit/vite-plugin-squeeze-images'
 *
 * export default defineConfig({
 *   plugins: [squeezeImages()],
 * })
 */
export function squeezeImages(options: ImageOptions = {}): Plugin[] {
  const resolved = resolveOptions(options)
  if (resolved.disabled) return []

  let context: Context
  /** Images in HTML files, so that `vite build --watch` notices when they change. */
  const inHtml = new Set<string>()
  const compilers = new Map<string, Promise<unknown>>()
  const compiler = <T extends { parse: unknown }>(name: string): Promise<T> => {
    let loading = compilers.get(name) as Promise<T> | undefined
    if (!loading) {
      loading = loadCompiler<T>(context.config.root, name)
      compilers.set(name, loading)
    }
    return loading
  }

  /** `app.html` of SvelteKit. */
  let template: string | undefined
  /** True when Rolldown or Rollup runs the plugin without Vite. */
  let standalone = false
  const start = async (config: ResolvedConfig, last: boolean): Promise<void> => {
    const svgo = resolved.svg ? await SvgOptimizer.load(config.root) : undefined
    context = createContext(resolved, withPublicDir(config), last, svgo)
    const { markup: inMarkup, css: inCss } = context.formats
    if ([...inMarkup.formats, ...inCss.formats].includes('jxl')) checkJxl()
  }

  /** The files that visitors download code from. Undefined until the build for browsers is done. */
  let inBrowser: Set<string> | undefined
  /**
   * Whether only the server uses a file, and its build does not write images. New ones would be
   * missing on the website.
   */
  const serverOnly = ({ environment }: Rolldown.TransformPluginContext, file: string): boolean => {
    if (standalone || context.dev || environment.config.consumer !== 'server') return false
    return !environment.config.build.emitAssets && inBrowser !== undefined && !inBrowser.has(file)
  }

  /** What a transform needs to find images for one file. */
  const jobFor = (hook: Rolldown.TransformPluginContext, id: string) => {
    const resolveId = async (url: string): Promise<string | undefined> => (await hook.resolve(url, id))?.id
    const resolve = {
      url: resolveId,
      async import(specifier: string): Promise<string | undefined> {
        const [name = '', query] = specifier.split('?')
        if (!/\.ico$/i.test(name) && !IMAGE_FILE.test(name)) return undefined
        if (query && query !== 'url') return undefined
        const target = (await resolveId(name))?.split('?')[0]
        return target && existsSync(target) ? target : undefined
      },
    }
    const file = id.split('?')[0]!
    context.shown.delete(file)
    const watched = watching(context, (image) => hook.addWatchFile(image))
    if (serverOnly(hook, file)) watched.stays = 'only the server uses this file, and it writes no images'
    return { file, resolve, watched }
  }
  const resultOf = (output: MagicString | undefined, id: string) =>
    output && { code: output.toString(), map: output.generateMap({ hires: 'boundary', source: id }) }

  const markup: Plugin = {
    name: `${NAME}:markup`,
    enforce: 'pre',
    async configResolved(config) {
      template = appTemplateOf(config)
      // SvelteKit never calls this hook, and warns about all plugins that have it. This comes
      // before the first `await`, because SvelteKit looks at the plugins right after.
      if (template) delete markup.transformIndexHtml
      const instances = config.plugins.filter((plugin) => plugin.name === markup.name)
      await start(config, instances.at(-1) === markup)
    },
    async buildStart() {
      if (context as Context | undefined) return
      standalone = true
      await start(await defaultConfig(), true)
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? ''
        // With `?import`, a script asks for the URL of an image and not for the image.
        const prepared = /[?&]import\b/.test(url) ? undefined : context.encoder.find(url)
        if (!prepared || !/^(?:GET|HEAD)$/.test(request.method ?? '')) return next()
        sendPrepared(prepared, context, request, response).catch(next)
      })
    },
    resolveId: {
      order: 'pre',
      filter: { id: /\.(?:avif|webp|jpe?g|png|jxl|gif|svg|ico)(?:\?(?:no-)?inline)?$/i },
      handler(id, importer) {
        const cached = context.encoder.locate(id)
        if (cached) return normalizePath(cached) + (/\?.*$/.exec(id)?.[0] ?? '')
        if (standalone) return resolveGenerated(id, importer)
        // In dev, scripts import files that do not exist until the browser asks for them.
        // Vite also looks for each of them without the query, to watch it for changes.
        const prepared = context.encoder.find(id)
        return prepared && normalizePath(prepared.file) + (id.endsWith('?no-inline') ? '?no-inline' : '')
      },
    },
    load: {
      filter: { id: /\?(?:no-)?inline$/ },
      handler(id) {
        return standalone ? loadGenerated(id, (asset) => this.emitFile(asset)) : undefined
      },
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html, { filename }) =>
        resolved.html
          ? transformHtml(
              watching(context, (file) => inHtml.add(file)),
              html,
              filename,
            )
          : html,
    },
    buildEnd() {
      // Vite gives us no way to do this while it reads the HTML.
      for (const file of inHtml) this.addWatchFile(file)
    },
    transform: {
      order: 'pre',
      filter: {
        // Queries other than Vite's own cache busters mean this is only a part of the file.
        id: { include: /\.(?:[jt]sx|vue|svelte)(?:\?(?:t|v)=[^&]*)?$/, exclude: /\/node_modules\// },
        code: /<img\b|["'\s]icon["']/,
      },
      async handler(code, id) {
        const { file, resolve, watched } = jobFor(this, id)
        const kind = path.extname(file).slice(1)
        let output
        if (kind === 'vue') {
          if (resolved.vue)
            output = await transformVue(watched, code, file, await compiler('vue/compiler-sfc'), resolve)
        } else if (kind === 'svelte') {
          if (resolved.svelte) {
            output = await transformSvelte(watched, code, file, await compiler('svelte/compiler'), resolve)
          }
        } else if (resolved.jsx) output = await transformJsx(watched, code, file, resolve)
        return resultOf(output, id)
      },
    },
  }

  let tools: MarkdownTool[] = []
  const markdown: Plugin = {
    name: `${NAME}:markdown`,
    // Without `order`, because tools that create a component have to run first.
    enforce: 'pre',
    configResolved(config) {
      tools = resolved.markdown ? findMarkdownTools(config) : []
      const names = config.plugins.map((plugin) => plugin.name)
      for (const tool of tools) {
        if (tool.kind === 'vitepress' || names.indexOf(tool.name) < config.plugins.indexOf(markdown)) continue
        context.report.warn(
          `Images in Markdown files stay as they are, because ${tool.name} runs later. ` +
            'Move squeezeImages() behind it in "plugins".',
        )
      }
    },
    transform: {
      filter: {
        id: { include: /\.\w+(?:\?(?:t|v)=[^&]*)?$/, exclude: /\/node_modules\// },
        code: /<img\b|!\[/,
      },
      async handler(code, id) {
        const extension = path.extname(id.split('?')[0]!)
        for (const tool of tools) {
          const extensions = tool.kind === 'vitepress' ? ['.md'] : tool.extensions
          if (!extensions.includes(extension)) continue
          const { file, resolve, watched } = jobFor(this, id)
          let output
          if (tool.kind === 'vitepress') {
            const vue = await compiler<typeof VueCompiler>('vue/compiler-sfc')
            output = await transformMarkdown(watched, code, file, vue, resolve, tool.settings)
          } else {
            const created = { ...watched, lineOf: lineFinder(file) }
            output =
              tool.kind === 'vue'
                ? await transformVue(created, code, file, await compiler('vue/compiler-sfc'), resolve)
                : await transformSvelte(created, code, file, await compiler('svelte/compiler'), resolve)
          }
          return resultOf(output, id)
        }
        return undefined
      },
    },
  }

  const mdx: Plugin = {
    name: `${NAME}:mdx`,
    // The MDX plugin can be anywhere in the config.
    enforce: 'post',
    transform: {
      filter: { id: { include: /\.mdx?(?:\?|$)/, exclude: /\/node_modules\// }, code: COMPILED_MDX },
      async handler(code, id) {
        if (!resolved.markdown) return undefined
        const { file, resolve, watched } = jobFor(this, id)
        return resultOf(await transformMdx({ ...watched, lineOf: lineFinder(file) }, code, file, resolve), id)
      },
    },
  }

  const sveltekit: Plugin = {
    name: `${NAME}:sveltekit`,
    transform: {
      order: 'pre',
      filter: { id: /\/generated\/(?:build|dev)\/[^/]+\.js(?:\?|$)/, code: SVELTEKIT_TEMPLATE },
      async handler(code, id) {
        if (!resolved.html || !template) return undefined
        const { watched } = jobFor(this, template)
        return resultOf(await transformAppHtml(watched, code, template), id)
      },
    },
  }

  const css: Plugin = {
    name: `${NAME}:css`,
    apply: 'build',
    transform: {
      filter: {
        id: {
          include: /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|sss)(?:$|\?)/,
          exclude: /[?&](?:inline|raw|url|html-proxy)\b/,
        },
        code: /background/i,
      },
      async handler(code, id) {
        if (standalone || !resolved.css || this.environment.config.consumer === 'server') return undefined
        const shrunk = await shrinkInlined(context, code, id.split('?')[0]!)
        const marked = markCss(shrunk, context.id, (reference) => this.getFileName(reference))
        return marked === code ? undefined : { code: marked, map: null }
      },
    },
  }

  const output: Plugin = {
    name: `${NAME}:output`,
    apply: 'build',
    enforce: 'post',
    async generateBundle(_, bundle) {
      if (standalone || this.environment.config.consumer === 'server') return
      inBrowser = new Set([...this.getModuleIds()].map((id) => id.split('?')[0]!))
      const emit = (name: string, source: string | Buffer): string =>
        this.getFileName(this.emitFile({ type: 'asset', name, source }))
      await writeIcons(context, {
        has: (fileName) => fileName in bundle,
        write: (fileName, source) => void this.emitFile({ type: 'asset', fileName, source }),
        emit,
      })
      const replaced = new Map<string, Set<string>>()
      const sourceOf = sourceFinder(bundle, context.config, IMAGE_FILE)
      const outputFor = (fileName: string): CssOutput => ({
        fileName,
        sourceOf,
        emit,
        replaced: (name, by) => void replaced.set(name, new Set([...(replaced.get(name) ?? []), ...by])),
      })
      for (const [fileName, file] of resolved.css ? Object.entries(bundle) : []) {
        if (file.type === 'chunk') {
          if (file.code.includes('#sqk-')) {
            file.code = await transformScript(context, file.code, outputFor(fileName))
          }
        } else if (fileName.endsWith('.css')) {
          const source = textOf(file.source)
          if (source.includes('#sqk-')) file.source = await transformCss(context, source, outputFor(fileName))
        }
      }
      const links = resolved.html ? { bundle, sourceOf, linksIn, inStyles: replaced } : undefined
      const unlinked = links ? finishPreloads(context, links) : []
      updateMetadata(bundle, replaced, this.environment.config.build)
      const inStyles = [...replaced.values()].flatMap((names) => [...names])
      stopPrefetching(bundle, context.config, context.cacheDir, inStyles)
      if (resolved.app) removeUnused(bundle, [...replaced.keys(), ...unlinked])
    },
    writeBundle() {
      if (standalone) context.report.print()
    },
    closeBundle() {
      if (standalone) return
      const { consumer, build } = this.environment.config
      context.report.print(consumer === 'client' || build.emitAssets)
    },
  }

  /** Files that other plugins wrote in this build. A build can have several outputs in one folder. */
  const written = new Set<string>()
  const inPublic: Plugin = {
    name: `${NAME}:public`,
    apply: 'build',
    // Rolldown calls `buildStart` again for each output, so that is too often.
    watchChange() {
      written.clear()
    },
    generateBundle: {
      // Other plugins can write files with the same name, such as textures of a game. Those win.
      order: 'post',
      async handler(_, bundle) {
        if (standalone) return
        const { consumer, build } = this.environment.config
        if (consumer === 'server' || !build.copyPublicDir) return
        for (const fileName of Object.keys(bundle)) written.add(fileName)
        await writePublic(context, {
          has: (fileName) => written.has(fileName),
          // A file with the same name replaces the copy of the original.
          write: (fileName, source) => void this.emitFile({ type: 'asset', fileName, source }),
        })
      },
    },
  }

  return [markup, markdown, mdx, sveltekit, css, output, inPublic]
}

export default squeezeImages
