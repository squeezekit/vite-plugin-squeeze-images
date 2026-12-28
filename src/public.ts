import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { digest, publicFiles } from '@squeezekit/core'
import sharp from 'sharp'
import { CLEAN_VERSION, clean } from './clean.ts'
import type { Context } from './context.ts'
import type { SourceImage, Variant } from './encoder.ts'
import { isSvg } from './svg.ts'

const IMAGES = /\.(?:png|jpe?g|webp|svg)$/i
/** A photo that was compressed before loses quality again, so a new file has to be worth it. */
const WORTH_IT = 0.8

export interface PublicOutput {
  /** Whether a plugin already writes a file with this name. */
  has(fileName: string): boolean
  write(fileName: string, content: Buffer): void
}

/**
 * Whether another file or a script could need a part of an SVG, such as `sprite.svg#menu`. SVGO
 * removes names that the file does not use itself, and nobody would see that in the drawing.
 */
function hasNamedParts(svg: string): boolean {
  const names = [...svg.matchAll(/\sid\s*=\s*(["'])(.*?)\1/g)].map(([, , name]) => name!)
  return names.some((name) => !svg.includes(`#${name}`))
}

/**
 * Makes images in `public/` smaller. Scripts load them by their name, so the new file has the same
 * name, format and size in pixels, and replaces the copy of the original in the output.
 */
export async function writePublic(context: Context, output: PublicOutput): Promise<void> {
  const { config, encoder, options, report, svgo } = context
  if (!options.public) return

  const cleaned = async ({ file, hash, format }: SourceImage): Promise<Variant> => {
    const key = digest(hash, CLEAN_VERSION, sharp.versions.sharp ?? '')
    return encoder.store(key, path.basename(file), async () => clean(await readFile(file), format))
  }

  const smaller = async (file: string): Promise<Variant | undefined> => {
    if (isSvg(file)) {
      if (!svgo) return undefined
      if (hasNamedParts(await readFile(file, 'utf8'))) {
        report.skipped(report.relative(file), '', 'another file may use a part of it by its id')
        return undefined
      }
      return svgo.optimize(encoder, file, (message) => report.warn(`${report.relative(file)} ${message}`))
    }
    const image = await encoder.inspect(file)
    if (image.bytes < options.minSize) return undefined
    const exact = await cleaned(image)
    const canLose =
      image.format === 'jpeg' || (image.format === 'webp' && !image.compressed && !image.animated)
    if (options.public !== 'encode' || !canLose) return exact
    const encoded = await encoder.encode(image, image.format as 'jpeg' | 'webp', image.width)
    return encoded.bytes < exact.bytes * WORTH_IT ? encoded : exact
  }

  const files = await publicFiles(config, IMAGES)
  await Promise.all(
    files.map(async ({ file, name }) => {
      if (output.has(name) || !context.accepts(file)) return
      try {
        const before = await readFile(file)
        const variant = await smaller(file)
        if (!variant || variant.bytes >= before.length) return
        output.write(name, await readFile(variant.file))
        report.inPublic(file, before.length, variant.bytes)
      } catch (error) {
        if (options.public === 'encode') return context.fail(error, file, 1)
        // Nobody asked for this file, so it must not stop a build that worked before.
        const reason = error instanceof Error ? error.message : String(error)
        report.warn(`Cannot read ${report.relative(file)}, so it stays as it is: ${reason}`)
      }
    }),
  )
}
