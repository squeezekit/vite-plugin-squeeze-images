import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  resolveFile,
  type FileTypes,
  type Resolution,
  type ResolveRequest as Request,
} from '@squeezekit/core'
import { isPrepared } from './encoder.ts'

export type { FileTypes as ImageTypes, Resolution, ResolveId } from '@squeezekit/core'

const IMAGES = { pattern: /\.(?:png|jpe?g|webp|avif|gif|svg)$/i, name: 'PNG, JPEG, WebP, AVIF, GIF or SVG' }

export type ResolveRequest = Omit<Request, 'types' | 'isPlanned'> & {
  /** File types to accept instead of the usual ones, and how to describe them. */
  only?: FileTypes | undefined
}

/** Whether a relative URL leads to a file in `public/` when the page runs. */
function isInPublic({ url, config: { publicDir } }: Request): boolean {
  const [name = ''] = url.replace(/^(?:\.\.?\/)+/, '').split(/[?#]/)
  return Boolean(publicDir) && existsSync(path.join(publicDir, name))
}

/** Finds the file on disk that a URL in markup refers to, or explains why there is none. */
export async function resolveImage({ only = IMAGES, ...rest }: ResolveRequest): Promise<Resolution> {
  const request = { ...rest, types: only, isPlanned: isPrepared }
  const resolution = await resolveFile(request)
  if (!('missing' in resolution) || request.html || !isInPublic(request)) return resolution
  return { skip: 'a relative URL of a file in public/, which only works at runtime' }
}
