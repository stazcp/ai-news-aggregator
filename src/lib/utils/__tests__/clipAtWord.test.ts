import { clipAtWord } from '..'

describe('clipAtWord', () => {
  it('never cuts mid-word', () => {
    expect(clipAtWord('The decision came nearly a month after the vote was held', 30)).toBe(
      'The decision came nearly a…'
    )
    expect(clipAtWord('short', 30)).toBe('short')
  })

  it('never splits a surrogate pair at the cut', () => {
    // No spaces, so the cut lands exactly on the emoji's two code units.
    const text = `${'a'.repeat(8)}😀${'b'.repeat(10)}`
    const out = clipAtWord(text, 10)
    expect(out).toBe(`${'a'.repeat(8)}…`)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false)
  })
})
