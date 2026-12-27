import {
  resolveFile,
  type FileTypes,
  type Resolution,
  type ResolveRequest as Request,
} from '@squeezekit/core'
import { isPrepared } from './encoder.ts'

export type { Resolution, ResolveId } from '@squeezekit/core'

const IMAGES = { pattern: /\.(?:png|jpe?g|webp|avif|gif|svg)$/i, name: 'PNG, JPEG, WebP, AVIF, GIF or SVG' }

export type ResolveRequest = Omit<Request, 'types' | 'isPlanned'> & {
  /** File types to accept instead of the usual ones, and how to describe them. */
  only?: FileTypes
}

/** Finds the file on disk that a URL in markup refers to, or explains why there is none. */
export const resolveImage = ({ only = IMAGES, ...request }: ResolveRequest): Promise<Resolution> =>
  resolveFile({ ...request, types: only, isPlanned: isPrepared })
