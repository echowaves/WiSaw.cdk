/* eslint-env node */
/* global require, module */

// Shared harness pieces for the controller-level mocha suites, extracted from
// the copies each tests/*.js file carried so a new suite does not clone the
// boilerplate (this is what Codacy flagged as new-code duplication). Suites with
// statement-specific stub logic keep their own stubPsql but reuse these two.

const Module = require('module')

// lambda-fns/psql.ts imports the RDS CA bundle as a module; Node cannot parse .pem.
// MUST run before anything pulls in psql — requiring this module is what stubs it.
const pemPath = require.resolve('../../lambda-fns/certs/global-bundle.pem')
if (require.cache[pemPath] === undefined) {
  const stub = new Module(pemPath, null)
  stub.filename = pemPath
  stub.loaded = true
  stub.exports = 'FAKE-CA-FOR-TESTS'
  require.cache[pemPath] = stub
}

// Patch obj.name for the duration of a test; every patch is recorded. Suites
// restore in afterEach in reverse order (LIFO), matching the historical
// `for (const restore of [...restores].reverse()) restore()` idiom.
function createPatchRecorder () {
  const restores = []
  return {
    patch: (obj, name, value) => {
      const orig = obj[name]
      obj[name] = value
      restores.push(() => { obj[name] = orig })
    },
    restores,
    clearRestores: () => { restores.length = 0 }
  }
}

module.exports = { createPatchRecorder }
