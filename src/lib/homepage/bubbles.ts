/** Where a circle goes, in the same units as the width it was packed into. */
export interface Circle {
  x: number
  y: number
  r: number
}

/**
 * Packs circles into a given width without overlap, as close to the middle as
 * they fit, and says how tall the result is. The first circles get the best
 * places. Same input, same picture.
 */
export function packCircles(
  radii: number[],
  width: number,
  gap: number
): { circles: Circle[]; height: number } {
  const placed: Circle[] = []
  const centre = width / 2
  // A wide space fills sideways first, a narrow one downwards
  const area = radii.reduce((sum, r) => sum + (r + gap / 2) ** 2, 0) * 4
  const stretch = Math.max(area / width / width, 0.6)
  const fits = (x: number, y: number, r: number) =>
    x - r >= 0 &&
    x + r <= width &&
    placed.every((c) => Math.hypot(c.x - x, c.y - y) >= c.r + r + gap - 1e-6)

  for (const wanted of radii) {
    const r = Math.min(wanted, centre)
    // Touching two others, or one other and a side: the only places worth trying
    const spots: [number, number][] = placed.length === 0 ? [[centre, 0]] : []
    placed.forEach((a, i) => {
      const reachA = a.r + r + gap
      for (const x of [r, width - r]) {
        const dy = Math.sqrt(reachA ** 2 - (x - a.x) ** 2)
        if (dy >= 0) spots.push([x, a.y + dy], [x, a.y - dy])
      }
      for (const angle of [0, 1, 2, 3]) {
        spots.push([
          a.x + Math.cos((angle * Math.PI) / 2) * reachA,
          a.y + Math.sin((angle * Math.PI) / 2) * reachA,
        ])
      }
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
      const far = ((x - centre) * stretch) ** 2 + y ** 2
      if ((!best || far < best.far - 1e-9) && fits(x, y, r)) best = { x, y, far }
    }
    // Always free: straight under everything placed so far
    const below = Math.max(0, ...placed.map((c) => c.y + c.r)) + gap + r
    placed.push({ x: best?.x ?? centre, y: best?.y ?? below, r })
  }

  const top = Math.min(0, ...placed.map((c) => c.y - c.r))
  const bottom = Math.max(0, ...placed.map((c) => c.y + c.r))
  return { circles: placed.map((c) => ({ ...c, y: c.y - top })), height: bottom - top }
}

/** Average width of a bold letter, as a share of the type size. */
const LETTER = 0.56
const LINE = 1.1

/** Words over lines so that each fits the circle at its height; null if they can't. */
function wrap(words: string[], r: number, size: number, count: number): string[] | null {
  const lines: string[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    const top = (i - count / 2) * size * LINE
    const edge = Math.max(Math.abs(top), Math.abs(top + size * LINE))
    if (edge >= r) return null
    const room = (2 * Math.sqrt(r * r - edge * edge)) / (size * LETTER)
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
  max: number
): { size: number; lines: string[] } | null {
  const words = text.split(/\s+/).filter(Boolean)
  const r = radius * 0.9
  for (let size = max; size >= min; size -= 0.5) {
    for (let count = 1; count * size * LINE < 2 * r; count++) {
      const lines = wrap(words, r, size, count)
      if (lines) return { size, lines }
    }
  }
  return null
}
