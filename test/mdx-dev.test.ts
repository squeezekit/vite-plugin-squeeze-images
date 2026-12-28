import mdx from '@mdx-js/rollup'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { createServer } from 'vite'
import squeezeImages from '../src/index.ts'
import { fast, fixture, jpeg } from './helpers.ts'

afterEach(() => vi.restoreAllMocks())

// A build in the same file would switch React to its production version.
it.each([true, false])(
  'images in MDX create no warnings in React, with development: %s',
  async (development) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { root } = await fixture({
      'src/page.mdx': '![a](./hero.jpg)\n\n<img src="./hero.jpg" alt="b" />\n',
      'src/hero.jpg': await jpeg(400, 300),
    })
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      optimizeDeps: { noDiscovery: true },
      plugins: [squeezeImages(fast), mdx({ development })],
    })
    try {
      const { default: Page } = (await server.ssrLoadModule('/src/page.mdx')) as { default: () => null }
      const html = renderToStaticMarkup(createElement(Page))
      expect(html.match(/<source /g)).toHaveLength(4)
      expect(errors.mock.calls).toEqual([])
    } finally {
      await server.close()
    }
  },
)
