import { readFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { beforeAll, describe, expect, it } from 'vite-plus/test'
import { isAnimatedPng, pngPart, readAnimatedPng } from '../src/apng.ts'
import type { ImageOptions } from '../src/index.ts'
import { checkMarkup, fixture, photo, type Output } from './helpers.ts'

interface Picture {
  file: Buffer
  left?: number
  top?: number
  delay?: [number, number]
  after?: 0 | 1 | 2
  over?: boolean
}

interface Settings {
  loop?: number
  /** Pixels for programs that cannot play animations. */
  poster?: Buffer
}

const chunks = (file: Buffer): { type: string; data: Buffer }[] => {
  const list = []
  for (let offset = 8; offset < file.length;) {
    const length = file.readUInt32BE(offset)
    const type = file.toString('latin1', offset + 4, offset + 8)
    list.push({ type, data: file.subarray(offset + 8, offset + 8 + length) })
    offset += 12 + length
  }
  return list
}
const pixelsOf = (file: Buffer): Buffer =>
  Buffer.concat(chunks(file).flatMap(({ type, data }) => (type === 'IDAT' ? [data] : [])))

/** Writes an animated PNG, because sharp cannot do it. */
function animatedPng(pictures: Picture[], { loop = 0, poster }: Settings = {}): Buffer {
  const first = chunks(poster ?? pictures[0]!.file)
  let sequence = 0
  const number = (value: number): Buffer => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32BE(value)
    return bytes
  }
  const parts = pictures.flatMap(({ file, left = 0, top = 0, delay = [1, 10], after = 0, over }, index) => {
    const header = chunks(file)[0]!.data
    const control = Buffer.alloc(26)
    control.writeUInt32BE(sequence++, 0)
    header.copy(control, 4, 0, 8)
    control.writeUInt32BE(left, 12)
    control.writeUInt32BE(top, 16)
    control.writeUInt16BE(delay[0], 20)
    control.writeUInt16BE(delay[1], 22)
    control[24] = after
    control[25] = over ? 1 : 0
    const isFirst = index === 0 && !poster
    return [
      pngPart('fcTL', control),
      isFirst
        ? pngPart('IDAT', pixelsOf(file))
        : pngPart('fdAT', Buffer.concat([number(sequence++), pixelsOf(file)])),
    ]
  })
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngPart('IHDR', first[0]!.data),
    pngPart('acTL', Buffer.concat([number(pictures.length), number(loop)])),
    ...(poster ? [pngPart('IDAT', pixelsOf(poster))] : []),
    ...parts,
    pngPart('IEND', Buffer.alloc(0)),
  ])
}

const box = (width: number, height: number, r: number, g: number, b: number, alpha = 1): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 4, background: { r, g, b, alpha } } })
    .png()
    .toBuffer()

/** The color of a pixel of each picture. */
const colorsAt = (frames: Buffer[], x: number, y: number): Promise<number[][]> =>
  Promise.all(
    frames.map(async (frame) => [
      ...(await sharp(frame)
        .extract({ left: x, top: y, width: 1, height: 1 })
        .ensureAlpha()
        .raw()
        .toBuffer()),
    ]),
  )

let red: Buffer
let small: Buffer
let glass: Buffer
beforeAll(async () => {
  red = await box(4, 4, 255, 0, 0)
  small = await box(2, 2, 0, 0, 255)
  glass = await box(2, 2, 0, 0, 255, 0.5)
})

const RED = [255, 0, 0, 255]
const BLUE = [0, 0, 255, 255]
const NOTHING = [0, 0, 0, 0]

describe('reading an animated PNG', () => {
  it('puts pictures on top of each other', async () => {
    const { frames } = await readAnimatedPng(
      animatedPng([{ file: red }, { file: small, left: 1, top: 1 }, { file: small, left: 2, top: 2 }]),
    )
    expect(frames).toHaveLength(3)
    expect(await colorsAt(frames, 0, 0)).toEqual([RED, RED, RED])
    expect(await colorsAt(frames, 1, 1)).toEqual([RED, BLUE, BLUE])
    expect(await colorsAt(frames, 3, 3)).toEqual([RED, RED, BLUE])
  })

  it('clears a place, or restores what was there', async () => {
    const { frames } = await readAnimatedPng(
      animatedPng([
        { file: red },
        { file: small, after: 2 },
        { file: small, left: 2, after: 1 },
        { file: small, top: 2 },
      ]),
    )
    expect(await colorsAt(frames, 0, 0)).toEqual([RED, BLUE, RED, RED])
    expect(await colorsAt(frames, 2, 0)).toEqual([RED, RED, BLUE, NOTHING])
    // There is nothing to restore after the first one.
    const first = await readAnimatedPng(animatedPng([{ file: red, after: 2 }, { file: small }]))
    expect(await colorsAt(first.frames, 3, 3)).toEqual([RED, NOTHING])
  })

  it('mixes transparent pixels, or replaces what is there', async () => {
    const pictures = (over: boolean) => animatedPng([{ file: red }, { file: glass, over }])
    const mixed = await colorsAt((await readAnimatedPng(pictures(true))).frames, 0, 0)
    expect(mixed[1]).toEqual([127, 0, 128, 255])
    const replaced = await colorsAt((await readAnimatedPng(pictures(false))).frames, 0, 0)
    expect(replaced[1]).toEqual([0, 0, 255, 128])
    // Two transparent colors on top of each other.
    const twice = await readAnimatedPng(animatedPng([{ file: glass }, { file: glass, over: true }]))
    expect((await colorsAt(twice.frames, 0, 0))[1]).toEqual([0, 0, 255, 192])
  })

  it('leaves out pixels that are only for other programs', async () => {
    const poster = await box(4, 4, 0, 255, 0)
    const { frames } = await readAnimatedPng(animatedPng([{ file: red }, { file: small }], { poster }))
    expect(await colorsAt(frames, 3, 3)).toEqual([RED, RED])
  })

  it('reads times and repeats', async () => {
    const at = (...delays: [number, number][]) =>
      readAnimatedPng(
        animatedPng(
          delays.map((delay) => ({ file: red, delay })),
          { loop: 3 },
        ),
      )
    // 0 below the line means 100, and thirds of 100 ms do not add up to an error.
    expect(await at([5, 0], [1, 30], [1, 30], [1, 30])).toMatchObject({ delay: [50, 33, 34, 33], loop: 3 })
    // Browsers would show 10 ms for ten times as long.
    expect((await at([1, 100], [1, 96], [1, 96], [0, 1])).delay).toEqual([10, 11, 11, 0])
  })

  it('explains what is wrong with a broken file', async () => {
    const outside = animatedPng([{ file: red }, { file: small, left: 3 }])
    await expect(readAnimatedPng(outside)).rejects.toThrow('is larger than the file says')
    const empty = animatedPng([], { poster: red })
    await expect(readAnimatedPng(empty)).rejects.toThrow('has no pictures')
  })

  it('knows when nothing moves', async () => {
    expect(isAnimatedPng(red)).toBe(false)
    expect(isAnimatedPng(animatedPng([{ file: red }]))).toBe(false)
    expect(isAnimatedPng(animatedPng([{ file: red }], { poster: small }))).toBe(true)
    expect(isAnimatedPng(animatedPng([{ file: red }, { file: small }]))).toBe(true)
  })
})

const auto: ImageOptions = { formats: 'auto', report: 'verbose' }
const infoOf = async ({ dir, files }: Output, match: RegExp) => {
  const { pages, delay, loop, width } = await sharp(
    await readFile(
      path.join(
        dir,
        files.find((name) => match.test(name))!,
      ),
    ),
  ).metadata()
  return { pages, delay, loop, width }
}

describe('animated images', () => {
  let frames: Buffer[]
  let png: Buffer
  let lossy: Buffer
  let lossless: Buffer
  beforeAll(async () => {
    const source = await photo(320, 200).png().toBuffer()
    frames = await Promise.all(
      [0, 20, 40].map((left) =>
        sharp(source).extract({ left, top: 0, width: 240, height: 160 }).png().toBuffer(),
      ),
    )
    png = animatedPng(
      frames.map((file, i) => ({ file, delay: [5 + i, 100] })),
      { loop: 2 },
    )
    const webp = (settings: object) =>
      sharp(frames, { join: { animated: true } })
        .webp({ delay: [50, 60, 70], loop: 2, effort: 0, ...settings })
        .toBuffer()
    lossy = await webp({ quality: 80 })
    lossless = await webp({ lossless: true })
  })

  const build = async (
    name: string,
    file: Buffer,
    options: ImageOptions = {},
    html?: string,
    limit = 4096,
  ) => {
    const page = html ?? `<img src="./src/${name}" alt="">`
    const files = { 'index.html': page, [`src/${name}`]: file, 'src/a.css': `.a{background:url(./${name})}` }
    const site = await fixture(files, { ...auto, ...options })
    const output = await site.build({ build: { assetsInlineLimit: limit } })
    const result = await output.read('index.html')
    await checkMarkup(result, output.dir)
    return { output, html: result, messages: site.messages.join('\n') }
  }
  const whole = { pages: 3, delay: [50, 60, 70], loop: 2 }

  it('PNG files keep moving as WebP', async () => {
    const { output, html } = await build('a.png', png)
    expect(html).toMatch(/<img width="240" height="160" src="[^"]+-200w-[\w-]+\.webp" srcset="[^"]+ 100w, /)
    expect(html).not.toContain('<source')
    expect(await infoOf(output, /-200w-.*\.webp$/)).toEqual({ ...whole, width: 200 })
    expect(await infoOf(output, /-100w-.*\.webp$/)).toEqual({ ...whole, width: 100 })
  })

  it('PNG files stay as a fallback when the format is in the list', async () => {
    const { html, output } = await build('a.png', png, { formats: ['avif', 'webp', 'original'] })
    expect(html).toMatch(/<source type="image\/webp"[^>]+><img [^>]*src="[^"]+\.png"/)
    expect(
      await readFile(
        path.join(
          output.dir,
          output.files.find((name) => name.endsWith('.png'))!,
        ),
      ),
    ).toEqual(png)
    const none = await build('a.png', png, { formats: ['avif', 'original'] })
    expect(none.messages).toContain('only WebP can replace an animated image')
  })

  it('PNG files with one picture become AVIF and WebP like all images', async () => {
    const { html } = await build('a.png', animatedPng([{ file: frames[0]! }]))
    expect(html).toMatch(/<source type="image\/avif"[^>]+><img [^>]*src="[^"]+\.webp"/)
  })

  it('WebP files get smaller sizes, and do not lose quality again', async () => {
    const { output, html } = await build('a.webp', lossy, { widths: [100, 240] })
    expect(html).toMatch(/srcset="[^"]+-100w-[\w-]+\.webp 100w, [^"]+-240w-[\w-]+\.webp 240w"/)
    expect(await infoOf(output, /-100w-.*\.webp$/)).toEqual({ ...whole, width: 100 })
    const largest = output.files.find((name) => /-240w-.*\.webp$/.test(name))!
    expect(await readFile(path.join(output.dir, largest))).toEqual(lossy)
  })

  it('WebP files without any loss can be compressed', async () => {
    const { output } = await build('a.webp', lossless, { widths: [240] })
    const [file] = output.files.filter((name) => name.endsWith('.webp'))
    const bytes = await readFile(path.join(output.dir, file!))
    expect(bytes.length).toBeLessThan(lossless.length / 2)
    expect(await infoOf(output, /\.webp$/)).toEqual({ ...whole, width: 240 })
  })

  it('WebP files stay when nothing gets smaller', async () => {
    const { messages, html } = await build('a.webp', lossy, { widths: [240] })
    expect(messages).toContain('no format is smaller than the original')
    expect(html).toMatch(/<img src="[^"]+\.webp" alt="">/)
    const only = await build('a.webp', lossy, { formats: ['avif'] })
    expect(only.messages).toContain('only WebP can replace an animated image')
  })

  it('stay when they are turned, or next to an image that does not move', async () => {
    const turned = await sharp(lossy, { animated: true }).withMetadata({ orientation: 6 }).webp().toBuffer()
    expect((await build('a.webp', turned)).messages).toContain('./src/a.webp: animated image')
    const site = await fixture(
      {
        'index.html':
          '<img src="./src/a.png" srcset="./src/a.png 240w, ./src/b.png 120w" sizes="50vw" alt="">',
        'src/a.png': png,
        'src/b.png': await sharp(frames[0]).resize(120).png().toBuffer(),
      },
      auto,
    )
    await site.build()
    expect(site.messages.join('\n')).toContain('animated image')
  })

  it('do not ask for a better original', async () => {
    const { messages } = await build('a.webp', lossy, { widths: [100, 240], sourceWarning: true })
    expect(messages).not.toMatch(/lost quality|already compressed/)
  })

  it('leaves out smaller sizes that have more bytes', async () => {
    // Without any loss, large areas with one color need almost nothing. A smaller size has soft edges.
    const drawing = async (shift: number): Promise<Buffer> => {
      const pixels = Buffer.alloc(240 * 160 * 4)
      for (let y = 0; y < 160; y++) {
        for (let x = 0; x < 240; x++) {
          pixels.writeUInt32LE((x * 3 + y + shift) % 7 < 3 ? 0xff_00_00_ff : 0xff_ff_ff_ff, (y * 240 + x) * 4)
        }
      }
      return sharp(pixels, { raw: { width: 240, height: 160, channels: 4 } })
        .png()
        .toBuffer()
    }
    const moving = animatedPng([{ file: await drawing(0) }, { file: await drawing(2) }])
    const { html } = await build('a.png', moving, { widths: [200, 240], minSize: 0 }, undefined, 0)
    expect(html).toMatch(/<img [^>]*src="[^"]+-240w-[\w-]+\.webp"/)
    expect(html).not.toMatch(/200w|srcset/)
  })

  it('work in CSS, in a srcset and in a <picture>', async () => {
    const html = (name: string) =>
      [
        `<img src="./src/${name}" srcset="./src/${name} 240w" sizes="50vw" alt="">`,
        `<picture><source media="(min-width: 600px)" srcset="./src/${name}"><img src="./src/${name}" alt=""></picture>`,
        '<link rel="stylesheet" href="./src/a.css">',
      ].join('\n')
    const fromPng = await build('a.png', png, {}, html('a.png'))
    expect(fromPng.html).not.toContain('.png')
    expect(await fromPng.output.read(/\.css$/)).toMatch(/^\.a\{background:url\("[^"]+\.webp"\)\}\s*$/)
    const fromWebp = await build('a.webp', lossy, {}, html('a.webp'))
    expect(fromWebp.html).toMatch(/srcset="[^"]+ 100w, /)
    expect(fromWebp.messages).not.toContain('animated')
  })

  it('that become a part of the page keep moving', async () => {
    const tiny = animatedPng([{ file: red }, { file: small }])
    const { html } = await build('a.png', tiny, { minSize: 0 })
    const [, data] = /src="data:image\/(?:webp|png);base64,([^"]+)"/.exec(html)!
    const file = Buffer.from(data!, 'base64')
    expect(isAnimatedPng(file) || (await sharp(file).metadata()).pages === 2).toBe(true)
  })
})
