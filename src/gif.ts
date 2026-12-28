const EXTENSION = 0x21
const CONTROL = 0xf9
const PICTURE = 0x2c

interface Area {
  left: number
  top: number
  right: number
  bottom: number
}

const covers = (one: Area, other: Area): boolean =>
  one.left <= other.left && one.top <= other.top && one.right >= other.right && one.bottom >= other.bottom

/** The size of a list of colors, when the flags say that there is one. */
const colorsSize = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)

/**
 * Whether a GIF has places that show the page behind it in browsers, and a color in sharp. No
 * picture covers them, or one was removed there, and the file does not say that it is transparent.
 */
export function hasGaps(file: Buffer): boolean {
  const canvas = { left: 0, top: 0, right: file.readUInt16LE(6), bottom: file.readUInt16LE(8) }
  let at = 13 + colorsSize(file[10]!)
  let control = { disposal: 0, hasHoles: false }
  let isOpen = false
  let isTransparent = false
  /** The place of the picture before, when it was removed and sharp leaves a color there. */
  let colored: Area | undefined
  /** The same when nothing was there before. This only is a color without any transparent pixels. */
  let empty: Area | undefined = canvas
  let isPainted = false
  // Bytes after the end of the file are `undefined`, and nothing below continues with them.
  while (file[at] === EXTENSION || file[at] === PICTURE) {
    if (file[at] === EXTENSION) {
      if (file[at + 1] === CONTROL) {
        const flags = file[at + 3] ?? 0
        control = { disposal: (flags >> 2) & 7, hasHoles: (flags & 1) === 1 }
      }
      at += 2
    } else {
      if (at + 10 > file.length) return false
      const [left, top] = [file.readUInt16LE(at + 1), file.readUInt16LE(at + 3)]
      const area = {
        left,
        top,
        right: left + file.readUInt16LE(at + 5),
        bottom: top + file.readUInt16LE(at + 7),
      }
      const { disposal, hasHoles } = control
      if (empty && !covers(area, empty)) isOpen = true
      if (colored && (hasHoles || !covers(area, colored))) return true
      colored = disposal === 2 && !hasHoles ? area : undefined
      if (disposal < 2) isPainted = true
      empty = disposal === 3 && !isPainted ? area : undefined
      isTransparent ||= hasHoles
      control = { disposal: 0, hasHoles: false }
      // The pixels start after a byte with the size of their codes.
      at += 11 + colorsSize(file[at + 9]!)
    }
    while (file[at]) at += file[at]! + 1
    at++
  }
  return isOpen && !isTransparent
}
