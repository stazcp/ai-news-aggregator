// jest.test-db-guard.js: which TEST_DATABASE_URL values the integration suite may use.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { applyTestDatabaseGuard, hasTestMarker } = require('../../../jest.test-db-guard')

describe('test database guard', () => {
  it.each([
    ['postgres://u@localhost:5432/kv_test', true],
    ['postgres://u@localhost:5432/test', true],
    ['postgres://u@test-db.local:5432/app', true],
    ['postgres://u@ep-cool-darkness-123.us-east-2.aws.neon.tech/neondb', false],
    ['postgres://u@ep-latest-123.neon.tech/neondb', false],
    ['postgres://u@localhost:5432/app', false],
    ['not a url', false],
  ])('%s -> %s', (url, expected) => {
    expect(hasTestMarker(url)).toBe(expected)
  })

  it('refuses a marked URL that equals the app database URL', () => {
    const url = 'postgres://u@localhost:5432/kv_test'
    const env: Record<string, string | undefined> = { DATABASE_URL: url, TEST_DATABASE_URL: url }
    applyTestDatabaseGuard(env)
    expect(env.TEST_DATABASE_URL).toBeUndefined()
    expect(env.TEST_DATABASE_URL_REFUSED).toBe('1')
    expect(env.DATABASE_URL).toBeUndefined()
  })

  it('refuses an unmarked URL and removes every app database URL', () => {
    const env: Record<string, string | undefined> = {
      TEST_DATABASE_URL: 'postgres://u@ep-x.neon.tech/neondb',
      POSTGRES_URL: 'postgres://u@ep-y.neon.tech/neondb',
      POSTGRES_URL_NON_POOLING: 'postgres://u@ep-y.neon.tech/neondb',
    }
    applyTestDatabaseGuard(env)
    expect(env).toEqual({ TEST_DATABASE_URL_REFUSED: '1' })
  })

  it('keeps a marked URL that differs from the app database', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_URL: 'postgres://u@ep-y.neon.tech/neondb',
      TEST_DATABASE_URL: 'postgres://u@localhost:5432/kv_test',
    }
    applyTestDatabaseGuard(env)
    expect(env).toEqual({ TEST_DATABASE_URL: 'postgres://u@localhost:5432/kv_test' })
  })
})
