/** How wide a bold letter is, as a share of the type size, in the widest of the themes' typefaces. */
const LETTER = 0.6
const LINE = 1.08
const LARGEST = 0.2
const SMALLEST = 0.03

function lineCount(words: string[], perLine: number): number {
  let lines = 1
  let used = 0
  for (const { length } of words) {
    if (length > perLine) return Infinity
    if (used && used + 1 + length > perLine) {
      lines++
      used = length
    } else used += (used ? 1 : 0) + length
  }
  return lines
}

/**
 * The largest type that fits a text in a box, as a share of the box's width.
 * Worked out from the letters, not measured, so prebuilt HTML is already right.
 * `shape` is the box's height divided by its width.
 */
export function posterType(text: string, shape: number): number {
  const words = text.split(/\s+/).filter(Boolean)
  for (let size = LARGEST; size > SMALLEST; size -= 0.002) {
    if (lineCount(words, Math.floor(1 / (size * LETTER))) * size * LINE <= shape) return size
  }
  return SMALLEST
}
