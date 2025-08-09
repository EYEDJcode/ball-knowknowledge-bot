// jest.config.cjs
module.exports = {
  // We’re using native ESM via "type":"module", so no need for extensionsToTreatAsEsm
  transform: {},           // Don’t transpile; run your ESM code directly
  testEnvironment: 'node'  // Use Node.js globals & APIs in tests
};
