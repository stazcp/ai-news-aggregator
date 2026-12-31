import { fitText, packCircles } from '../bubbles'

describe('packCircles', () => {
  it.each([
    ['a wide space', 900, Array.from({ length: 30 }, (_, i) => 130 - i * 3)],
    ['a phone', 360, Array.from({ length: 24 }, (_, i) => 90 - i)],
    ['one circle', 360, [80]],
    ['a circle too big for the space', 360, [400, 60, 60]],
  ])('fits %s without overlap', (_, width, radii) => {
    const { circles, height } = packCircles(radii, width, 5)
    expect(circles).toHaveLength(radii.length)
    circles.forEach((a, i) => {
      expect(a.x - a.r).toBeGreaterThanOrEqual(-0.01)
      expect(a.x + a.r).toBeLessThanOrEqual(width + 0.01)
      expect(a.y - a.r).toBeGreaterThanOrEqual(-0.01)
      expect(a.y + a.r).toBeLessThanOrEqual(height + 0.01)
      for (const b of circles.slice(0, i)) {
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(a.r + b.r + 4.99)
      }
    })
  })
})

describe('fitText', () => {
  it('keeps every word and grows with the circle', () => {
    const text = 'Hacker stole Google Gemini AI code'
    const small = fitText(text, 60, 10, 30)
    const large = fitText(text, 120, 10, 30)
    expect(small?.lines.join(' ')).toBe(text)
    expect(large!.size).toBeGreaterThan(small!.size)
  })

  it('says so when the text cannot fit', () => {
    expect(fitText('word '.repeat(80), 50, 12, 20)).toBeNull()
  })
})
