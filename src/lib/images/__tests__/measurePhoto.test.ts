/**
 * @jest-environment node
 */
import sharp from 'sharp'
import { measurePhoto } from '../measurePhoto'

/** Noise has detail everywhere, as a sharp photo has somewhere. */
function photo(width: number, height: number) {
  let seed = 1
  const raw = Uint8Array.from({ length: width * height * 3 }, () => {
    seed = (seed * 48271) % 2147483647
    return seed % 256
  })
  return sharp(raw, { raw: { width, height, channels: 3 } })
}

describe('measurePhoto', () => {
  it('passes a large sharp picture', async () => {
    expect(await measurePhoto(await photo(900, 600).jpeg().toBuffer())).toBe('ok')
  })

  it('finds one that is small', async () => {
    expect(await measurePhoto(await photo(300, 200).jpeg().toBuffer())).toBe('small')
  })

  it('takes an icon or a tracking pixel for a logo, so it is never shown', async () => {
    expect(await measurePhoto(await photo(48, 48).png().toBuffer())).toBe('logo')
    expect(await measurePhoto(await photo(1, 1).png().toBuffer())).toBe('logo')
  })

  it('finds a tiny one that was blown up', async () => {
    const tiny = await photo(24, 16).png().toBuffer()
    expect(await measurePhoto(await sharp(tiny).resize(900, 600).jpeg().toBuffer())).toBe('blurry')
  })

  it('finds a logo', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#fff"/>${[250, 330, 410, 490, 570].map((x) => `<rect x="${x}" y="230" width="36" height="140" fill="#c00"/>`).join('')}</svg>`
    expect(await measurePhoto(await sharp(Buffer.from(svg)).png().toBuffer())).toBe('logo')
  })

  it('throws for something that is not a picture', async () => {
    await expect(measurePhoto(Buffer.from('<html></html>'))).rejects.toThrow()
  })
})
