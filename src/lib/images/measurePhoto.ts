import sharp from 'sharp'
import { ICON_WIDTH, SMALL_WIDTH, type PhotoVerdict } from './photoVerdict'

const MEASURED_SIZE = 512
const GRID = 8
/** Detail in the sharpest parts of the picture, so a soft background is fine. */
const MIN_DETAIL = 130
/** Share of the picture that its two commonest colours cover. */
const FLAT = 0.93
/** Letters have hard edges; a night sky or fog, just as flat, has none. */
const HARD_EDGES = 900

/** How much fine detail the sixth most detailed of 64 tiles has. */
function detail(grey: Uint8Array, width: number, height: number): number {
  const tiles = Array.from({ length: GRID * GRID }, () => ({
    n: 0,
    sum: 0,
    squares: 0,
  }))
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const edge = grey[i - 1] + grey[i + 1] + grey[i - width] + grey[i + width] - 4 * grey[i]
      const tile = tiles[(((y * GRID) / height) | 0) * GRID + (((x * GRID) / width) | 0)]
      tile.n++
      tile.sum += edge
      tile.squares += edge * edge
    }
  }
  const spread = tiles.map(({ n, sum, squares }) => (n ? squares / n - (sum / n) ** 2 : 0))
  return spread.sort((a, b) => b - a)[5]
}

/** Share of pixels in the two commonest colours, colours rounded to 16 steps a channel. */
function flatness(rgb: Uint8Array): number {
  const counts = new Map<number, number>()
  for (let i = 0; i < rgb.length; i += 3) {
    const colour = ((rgb[i] >> 4) << 8) | ((rgb[i + 1] >> 4) << 4) | (rgb[i + 2] >> 4)
    counts.set(colour, (counts.get(colour) ?? 0) + 1)
  }
  const [first = 0, second = 0] = [...counts.values()].sort((a, b) => b - a)
  return (first + second) / (rgb.length / 3)
}

/** Judged from its pixels alone, with no AI. Throws for something that is not a picture. */
export async function measurePhoto(bytes: Uint8Array): Promise<PhotoVerdict> {
  const image = sharp(bytes).flatten({ background: '#fff' })
  const { width = 0 } = await image.metadata()
  if (width < ICON_WIDTH) return 'logo'
  const [grey, colours] = await Promise.all([
    image
      .clone()
      .resize(MEASURED_SIZE, MEASURED_SIZE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true }),
    image.clone().resize(96, 96, { fit: 'fill' }).toColourspace('srgb').raw().toBuffer(),
  ])
  const sharpness = detail(grey.data, grey.info.width, grey.info.height)
  if (flatness(colours) >= FLAT && sharpness >= HARD_EDGES) return 'logo'
  if (width < SMALL_WIDTH) return 'small'
  return sharpness < MIN_DETAIL ? 'blurry' : 'ok'
}
