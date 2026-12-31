import { outletOf } from '../outletName'

const from = (name: string, url = '') => outletOf({ source: { name, url } })

describe('outletOf', () => {
  it.each([
    ['Al Jazeera – Breaking News, World News and Video from Al Jazeera', 'https://www.aljazeera.com', 'Al Jazeera'],
    ['NYT > World News', 'https://www.nytimes.com', 'The New York Times'],
    ['International homepage', 'https://www.ft.com', 'Financial Times'],
    ['World - CBSNews.com', '', 'CBS News'],
  ])('names the outlet, not the feed: %s', (name, url, expected) => {
    expect(from(name, url).name).toBe(expected)
  })

  it('uses a clean feed title for an outlet it does not know, else the slug', () => {
    expect(from('Letters from Leo').name).toBe('Letters from Leo')
    expect(from('Latest | Small Town Gazette Feed').name).not.toContain('|')
  })

  it('counts one outlet once across its feeds', () => {
    const byDomain = from('News from California - Los Angeles Times', 'https://www.latimes.com')
    const byName = from('Los Angeles Times')
    expect(byName).toEqual(byDomain)
  })

  it('is not confused by a slug that is an Object.prototype key', () => {
    expect(from('Constructor').name).toBe('Constructor')
  })
})
