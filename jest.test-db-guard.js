// Database URL guard applied by jest.setup.js.
//
// DATABASE_URL, POSTGRES_URL and POSTGRES_URL_NON_POOLING are always removed.
// TEST_DATABASE_URL (pgStore.integration.test.ts) is refused when it matches
// one of them, or unless its database name contains "test" or a label of its
// host starts with "test" (test-db.local; never a generated Neon "ep-..."
// host): this guard cannot see .env.local, so the URL must name itself as a
// test database. A refused URL is replaced by TEST_DATABASE_URL_REFUSED=1.

const APP_DB_URL_NAMES = ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING']

function hasTestMarker(url) {
  try {
    const parsed = new URL(url)
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    return /test/i.test(database) || parsed.hostname.split('.').some((label) => /^test/i.test(label))
  } catch {
    return false
  }
}

function applyTestDatabaseGuard(env) {
  const appDbUrls = APP_DB_URL_NAMES.map((name) => env[name]).filter(Boolean)
  const testUrl = env.TEST_DATABASE_URL
  if (testUrl && (appDbUrls.includes(testUrl) || !hasTestMarker(testUrl))) {
    delete env.TEST_DATABASE_URL
    env.TEST_DATABASE_URL_REFUSED = '1'
  }
  for (const name of APP_DB_URL_NAMES) delete env[name]
}

module.exports = { applyTestDatabaseGuard, hasTestMarker }
