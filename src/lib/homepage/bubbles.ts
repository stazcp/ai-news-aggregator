/** Where a circle goes, in the same units as the width it was packed into. */
export interface Circle {
  x: number
  y: number
  r: number
}

/** How much further down a circle goes to be nearer the middle. */
const PULL = 0.25

/**
 * Packs circles into a given width without overlap, each as high up and then as
 * near the middle as it fits, and says how tall the result is. The first
 * circles come out on top. Same input, same picture.
 */
export function packCircles(
  radii: number[],
  width: number,
  gap: number
): { circles: Circle[]; height: number } {
  const placed: Circle[] = []
  const centre = width / 2
  const fits = (x: number, y: number, r: number) =>
    x - r >= -1e-6 &&
    x + r <= width + 1e-6 &&
    y - r >= -1e-6 &&
    placed.every((c) => Math.hypot(c.x - x, c.y - y) >= c.r + r + gap - 1e-6)

  for (const wanted of radii) {
    const r = Math.min(wanted, centre)
    // Touching two of: the other circles, the top, a side. Nothing else can be better
    const spots: [number, number][] = placed.length === 0 ? [[centre, r]] : []
    placed.forEach((a, i) => {
      const reachA = a.r + r + gap
      for (const x of [r, width - r]) {
        const dy = Math.sqrt(reachA ** 2 - (x - a.x) ** 2)
        if (dy >= 0) spots.push([x, a.y + dy], [x, a.y - dy])
      }
      const dx = Math.sqrt(reachA ** 2 - (r - a.y) ** 2)
      if (dx >= 0) spots.push([a.x + dx, r], [a.x - dx, r])
      for (const b of placed.slice(0, i)) {
        const reachB = b.r + r + gap
        const d = Math.hypot(b.x - a.x, b.y - a.y)
        const along = (reachA ** 2 - reachB ** 2 + d ** 2) / (2 * d)
        const out = Math.sqrt(reachA ** 2 - along ** 2)
        if (!(out >= 0)) continue
        const [ux, uy] = [(b.x - a.x) / d, (b.y - a.y) / d]
        spots.push(
          [a.x + ux * along - uy * out, a.y + uy * along + ux * out],
          [a.x + ux * along + uy * out, a.y + uy * along - ux * out]
        )
      }
    })
    let best: { x: number; y: number; far: number } | undefined
    for (const [x, y] of spots) {
      const far = y + Math.abs(x - centre) * PULL
      if ((!best || far < best.far - 1e-9) && fits(x, y, r)) best = { x, y, far }
    }
    // Always free: straight under everything placed so far
    const below = Math.max(0, ...placed.map((c) => c.y + c.r)) + gap + r
    placed.push({ x: best?.x ?? centre, y: best?.y ?? below, r })
  }

  return { circles: placed, height: Math.max(0, ...placed.map((c) => c.y + c.r)) }
}

/** Average width of a bold letter, as a share of the type size. */
const LETTER = 0.56
const LINE = 1.1

/** Words over lines so that each fits the circle at its height; null if they can't. */
function wrap(words: string[], r: number, size: number, count: number, letter: number): string[] | null {
  const lines: string[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    const top = (i - count / 2) * size * LINE
    const edge = Math.max(Math.abs(top), Math.abs(top + size * LINE))
    if (edge >= r) return null
    const room = (2 * Math.sqrt(r * r - edge * edge)) / (size * letter)
    let line = ''
    while (at < words.length && `${line} ${words[at]}`.trim().length <= room) {
      line = `${line} ${words[at++]}`.trim()
    }
    if (line) lines.push(line)
  }
  return at === words.length ? lines : null
}

/** The largest type at which the text fits in a circle, and its lines; null if none does. */
export function fitText(
  text: string,
  radius: number,
  min: number,
  max: number,
  /** Average width of a letter, as a share of the type size: the typeface's own. */
  letter = LETTER
): { size: number; lines: string[] } | null {
  const words = text.split(/\s+/).filter(Boolean)
  const r = radius * 0.9
  for (let size = max; size >= min; size -= 0.5) {
    for (let count = 1; count * size * LINE < 2 * r; count++) {
      const lines = wrap(words, r, size, count, letter)
      if (lines) return { size, lines }
    }
  }
  return null
}
