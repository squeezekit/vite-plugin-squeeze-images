import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import vue from '@vitejs/plugin-vue'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import type { Plugin } from 'vite'
import { clean } from '../src/clean.ts'
import squeezeImages from '../src/index.ts'
import { resolveOptions, type ImageOptions } from '../src/options.ts'
import { fast, fixture, photo } from './helpers.ts'

const GPS = { IFD0: { Copyright: 'Somebody' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '41/1 0/1 0/1' } }
const PAGE = '<h1>Nothing here</h1>'

const pixels = (file: Buffer): Promise<Buffer> => sharp(file).ensureAlpha().raw().toBuffer()

/** Adds parts to a PNG file, right after its header. */
function withParts(file: Buffer, ...parts: [type: string, data: Buffer][]): Buffer {
  const added = parts.map(([type, data]) => {
    const part = Buffer.alloc(12 + data.length)
    part.writeUInt32BE(data.length)
    part.write(type, 4, 'latin1')
    data.copy(part, 8)
    part.writeUInt32BE(crc32(part.subarray(4, 8 + data.length)), 8 + data.length)
    return part
  })
  return Buffer.concat([file.subarray(0, 33), ...added, file.subarray(33)])
}

const number = (value: number): Buffer => {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(value)
  return data
}

let logo: Buffer
let picture: Buffer
beforeAll(async () => {
  logo = await photo(120, 90).png({ compressionLevel: 1 }).withExif(GPS).toBuffer()
  picture = await photo(300, 200).jpeg({ quality: 95 }).withExif(GPS).toBuffer()
})

async function build(files: Record<string, Buffer | string>, options: ImageOptions = {}, plugins?: Plugin[]) {
  const names = Object.keys(files)
  const inPublic = Object.fromEntries(names.map((name) => [`public/${name}`, files[name]!]))
  const site = await fixture({ 'index.html': PAGE, ...inPublic }, options)
  const { dir } = await site.build(plugins ? { plugins } : {})
  const output = await Promise.all(names.map((name) => readFile(path.join(dir, name))))
  return { site, output, text: site.messages.join('\n') }
}

describe('images in public/', () => {
  it('get smaller under the same name, with the same pixels', async () => {
    const { output, text } = await build({ 'logos/a.png': logo, 'b.jpg': picture }, { report: 'verbose' })
    for (const [i, original] of [logo, picture].entries()) {
      expect(output[i]!.length).toBeLessThan(original.length)
      expect((await pixels(output[i]!)).equals(await pixels(original))).toBe(true)
      expect((await sharp(output[i]).metadata()).exif).toBeUndefined()
    }
    expect((await sharp(output[0]).metadata()).format).toBe('png')
    expect(text).toMatch(/2 images in public\/ {2}[\d.]+ kB -> [\d.]+ kB/)
    expect(text).toMatch(/public\/logos\/a\.png {2}[\d.]+ kB -> /)
  })

  it('lose what nobody sees with "encode", and keep their format and size', async () => {
    const lossless = await photo(300, 200).webp({ lossless: true }).toBuffer()
    const small = await photo(300, 200).jpeg({ quality: 40, mozjpeg: true }).toBuffer()
    const { output } = await build(
      { 'a.jpg': picture, 'b.webp': lossless, 'c.jpg': small, 'd.png': logo },
      { public: 'encode' },
    )
    expect(output[0]!.length).toBeLessThan(picture.length * 0.8)
    expect(await sharp(output[0]).metadata()).toMatchObject({ format: 'jpeg', width: 300, height: 200 })
    expect(output[1]!.length).toBeLessThan(lossless.length * 0.8)
    expect(await sharp(output[1]).metadata()).toMatchObject({ format: 'webp', width: 300, height: 200 })
    // Another round of compression is not worth it, and PNG files never lose anything.
    expect(output[2]).toEqual(small)
    expect((await pixels(output[3]!)).equals(await pixels(logo))).toBe(true)
  })

  it.each<[string, ImageOptions]>([
    ['public: false', { public: false }],
    ['exclude', { exclude: '**/logos/**' }],
    ['minSize', { minSize: 1e6 }],
  ])('stay as they are with %s', async (_, options) => {
    const { output, text } = await build({ 'logos/a.png': logo }, options)
    expect(output[0]).toEqual(logo)
    expect(text).not.toContain('public/')
  })

  it('are not written when Vite does not copy the folder', async () => {
    const site = await fixture({ 'index.html': PAGE, 'public/a.png': logo })
    const { files } = await site.build({ build: { copyPublicDir: false } })
    expect(files).toEqual(['index.html'])
  })

  it('leave files alone that another plugin writes', async () => {
    const other: Plugin = {
      name: 'textures',
      enforce: 'post',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'a.png', source: 'texture' })
      },
    }
    const { output } = await build({ 'a.png': logo, 'b.png': logo }, {}, [other])
    expect(String(output[0])).toBe('texture')
    expect(output[1]!.length).toBeLessThan(logo.length)
  })

  it('leave files alone that another plugin only writes in the first of two outputs', async () => {
    const other: Plugin = {
      name: 'textures',
      enforce: 'post',
      generateBundle({ entryFileNames }) {
        if (String(entryFileNames).startsWith('first')) {
          this.emitFile({ type: 'asset', fileName: 'a.png', source: 'texture' })
        }
      },
      config: () => ({
        build: {
          rolldownOptions: {
            output: ['first', 'second'].map((name) => ({ entryFileNames: `${name}/[name].js` })),
          },
        },
      }),
    }
    const { output } = await build({ 'a.png': logo, 'b.png': logo }, {}, [other])
    expect(String(output[0])).toBe('texture')
    expect(output[1]!.length).toBeLessThan(logo.length)
  })

  it('are changed once when the plugin is used twice', async () => {
    const second = squeezeImages({ ...fast, public: 'encode' })
    const { output, text } = await build({ 'a.jpg': picture }, {}, second)
    expect((await pixels(output[0]!)).equals(await pixels(picture))).toBe(true)
    expect(text.match(/in public\//g)).toHaveLength(1)
  })

  it('only stop a build with "encode" when they are broken', async () => {
    const broken = { 'a.png': Buffer.concat([logo.subarray(0, 200), Buffer.alloc(5000)]) }
    const { output, text } = await build(broken)
    expect(output[0]).toEqual(broken['a.png'])
    expect(text).toContain('Cannot read public/a.png, so it stays as it is')
    await expect(build(broken, { public: 'encode' })).rejects.toThrow(/a\.png/)
    expect((await build(broken, { public: 'encode', onError: 'warn' })).output[0]).toEqual(broken['a.png'])
  })

  it('include SVG files with "svg", but not those that other files use parts of', async () => {
    const shape = '<!-- made by an editor -->\n<path   d="M 0.00000 0.00000 L 10.0000 10.00000 L 0 10 Z" />\n'
    const drawing = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${shape}</svg>`
    const sprite = drawing.replace('<path', '<symbol id="menu"><circle r="4"/></symbol><path')
    const { output } = await build({ 'a.svg': drawing, 'b.svg': sprite }, { svg: true })
    expect(output[0]!.length).toBeLessThan(drawing.length)
    expect(String(output[1])).toBe(sprite)
    const without = await build({ 'a.svg': drawing })
    expect(String(without.output[0])).toBe(drawing)
  })
})

describe('clean', () => {
  it('keeps how a JPEG is turned, its colors and its picture', async () => {
    const turned = await photo(300, 200)
      .withIccProfile('p3')
      .jpeg()
      .withMetadata({ orientation: 6, exif: GPS })
      .toBuffer()
    const output = await clean(turned, 'jpeg')
    const before = await sharp(turned).metadata()
    const after = await sharp(output).metadata()
    expect(output.length).toBeLessThan(turned.length)
    expect(after.orientation).toBe(6)
    expect(after.icc).toEqual(before.icc)
    expect(output.toString('latin1')).not.toContain('Somebody')
    const start = Buffer.from([0xff, 0xda])
    expect(output.subarray(output.lastIndexOf(start))).toEqual(turned.subarray(turned.lastIndexOf(start)))
  })

  it('leaves photos with a second picture for HDR screens alone', async () => {
    const list = Buffer.concat([Buffer.from([0xff, 0xe2, 0, 10]), Buffer.from('MPF\0\0\0\0\0', 'latin1')])
    const file = Buffer.concat([picture.subarray(0, 2), list, picture.subarray(2)])
    expect(await clean(file, 'jpeg')).toBe(file)
  })

  it('removes notes from WebP files', async () => {
    const file = await photo(100, 80).webp().withExif(GPS).toBuffer()
    const output = await clean(file, 'webp')
    expect(output.length).toBeLessThan(file.length)
    expect((await sharp(output).metadata()).exif).toBeUndefined()
    expect((await pixels(output)).equals(await pixels(file))).toBe(true)
  })

  it('keeps everything in a PNG that changes its colors', async () => {
    const plain = await photo(64, 64).png({ compressionLevel: 0 }).toBuffer()
    const file = withParts(plain, ['gAMA', number(100_000)], ['tEXt', Buffer.from('Author\0Somebody')])
    const text = (await clean(file, 'png')).toString('latin1')
    expect(text).toContain('gAMA')
    expect(text).not.toContain('Somebody')
  })

  it('keeps 16 bits, and transparent pixels with a color', async () => {
    const deep = await photo(64, 64).toColourspace('rgb16').png({ compressionLevel: 0 }).toBuffer()
    const output = await clean(deep, 'png')
    expect(output.length).toBeLessThan(deep.length)
    expect((await sharp(output).metadata()).depth).toBe('ushort')

    const raw = Buffer.from(Array.from({ length: 64 * 64 * 4 }, (_, i) => (i % 4 === 3 ? 0 : i % 251)))
    const size = { width: 64, height: 64, channels: 4 } as const
    const hidden = await sharp(raw, { raw: size }).png({ compressionLevel: 0 }).toBuffer()
    expect(
      (
        await sharp(await clean(hidden, 'png'))
          .raw()
          .toBuffer()
      ).equals(raw),
    ).toBe(true)
  })

  it('gives back other files', async () => {
    const file = await photo(64, 64).avif().toBuffer()
    expect(await clean(file, 'avif')).toBe(file)
    expect(await clean(Buffer.from('nothing'), 'gif')).toEqual(Buffer.from('nothing'))
  })
})

it('does not warn about a relative URL that leads to public/ at runtime', async () => {
  const page = `<template><img :src="'./logos/a.png'"><img :src="'./logos/nope.png'"></template>`
  const site = await fixture(
    {
      'index.html': '<div id="app"></div><script type="module" src="/main.js"></script>',
      'main.js': "import App from './src/App.vue'\nconsole.log(App)",
      'src/App.vue': page,
      'public/logos/a.png': logo,
    },
    { report: 'verbose' },
    [vue()],
  )
  await site.build()
  const text = site.messages.join('\n')
  expect(text).toContain('Image not found: ./logos/nope.png')
  expect(text).not.toContain('Image not found: ./logos/a.png')
  expect(text).toContain('a relative URL of a file in public/')
})

it('checks the option', () => {
  expect(resolveOptions({}, {}).public).toBe('clean')
  expect(() => resolveOptions({ public: 'lossy' as never }, {})).toThrow('"public" must be one of')
})
