// Optional: configure or set up a testing framework before each test.
// If you delete this file, remove `setupFilesAfterEnv` from `jest.config.js`

// Mock environment variables for tests
process.env.NODE_ENV = 'test'
process.env.GROQ_API_KEY = 'test-groq-key'
process.env.PROJECT_PAUSED = 'false' // Tests exercise the unpaused app behavior

// No test may reach a real database through the cache module or getSql().
// See jest.test-db-guard.js for the TEST_DATABASE_URL rules.
require('./jest.test-db-guard').applyTestDatabaseGuard(process.env)
