import { posterType } from '../posterType'

describe('posterType', () => {
  it('sets short words large and long ones smaller', () => {
    const short = posterType('Storm hits coast', 1)
    const long = posterType(
      'Storm hits coast as thousands leave their homes for higher ground inland',
      1
    )
    expect(short).toBeGreaterThan(long)
    expect(posterType('Storm hits coast as thousands leave', 0.4)).toBeLessThan(
      posterType('Storm hits coast as thousands leave', 1)
    )
  })

  it('never lets the longest word pass the edge', () => {
    const word = 'Counterrevolutionaries'
    expect(posterType(`${word} win`, 1) * 0.6 * word.length).toBeLessThanOrEqual(1)
  })

  it('has a size for no words and for far too many', () => {
    expect(posterType('', 1)).toBeGreaterThan(0)
    expect(posterType('word '.repeat(900), 0.3)).toBeGreaterThan(0)
  })
})
