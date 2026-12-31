import type { FrontPageStory } from '../frontPage'
import { reportsPerHour } from '../activity'

const story = (...times: string[]) =>
  ({ reports: times.map((at) => ({ at })) }) as unknown as FrontPageStory

const UNTIL = '2026-12-30T12:00:00.000Z'

describe('reportsPerHour', () => {
  it('counts reports by hour from the first one, the newest hour last', () => {
    const at = ['2026-12-30T11:50:00.000Z', '2026-12-30T11:10:00.000Z', '2026-12-30T04:30:00.000Z']
    expect(reportsPerHour(story(...at), UNTIL)).toEqual([1, 0, 0, 0, 0, 0, 0, 2])
  })

  it('keeps a short story at 6 hours and leaves out what is older than 48', () => {
    expect(reportsPerHour(story(UNTIL), UNTIL)).toEqual([0, 0, 0, 0, 0, 1])
    expect(reportsPerHour(story(UNTIL, '2026-12-20T00:00:00.000Z'), UNTIL)).toHaveLength(6)
  })

  it('survives a report dated after the update, or with no usable date', () => {
    expect(reportsPerHour(story('2026-12-30T13:00:00.000Z', 'nonsense'), UNTIL)).toEqual([0, 0, 0, 0, 0, 1])
  })
})
