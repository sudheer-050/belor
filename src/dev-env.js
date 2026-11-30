// Test and demo switches (ST_*) only work when Belor runs from source. In an installed copy
// (code inside app.asar) they are ignored, so nobody can turn on a test path by setting an
// environment variable before starting the app.
const path = require('node:path');

const packaged = __dirname.split(path.sep).some((part) => part.toLowerCase() === 'app.asar');

// Pass the caller's own process.env, so code run inside a test harness reads the harness's environment.
function devEnvFrom(env) {
  return (name) => (packaged ? undefined : env[name]);
}

module.exports = { devEnvFrom, packaged };
