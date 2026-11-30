// Security behaviour of the terminal host, run against the real host code with fake pipes, PTYs
// and a fake elevated helper:
//   - every administrator tab gets its own helper (its own UAC prompt); a helper is never reused
//   - a helper can only speak for its own tab, and exits when its tab closes
//   - administrator output is never written to disk
//   - each tab's event token only works for that tab
//   - transcripts are capped
//   - ST_* test switches are ignored in an installed (app.asar) copy
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
fs.mkdirSync(path.join(__dirname, '../dist'), { recursive: true });
const directory = fs.mkdtempSync(path.join(__dirname, '../dist/hardening-check-'));
const source = fs.readFileSync(path.join(__dirname, '../src/terminal-host.js'), 'utf8');
const wait = (ms = 2) => new Promise(resolve => setTimeout(resolve, ms));

function fakeSocket() {
  const socket = new EventEmitter();
  Object.assign(socket, { writable: true, destroyed: false, messages: [], setEncoding() {} });
  socket.write = text => { for (const line of text.trim().split('\n')) { const msg = JSON.parse(line); socket.messages.push(msg); socket.emit('sent', msg); } return true; };
  socket.destroy = () => { if (socket.destroyed) return; socket.destroyed = true; socket.writable = false; socket.emit('close'); };
  socket.end = () => socket.destroy();
  socket.receive = msg => socket.emit('data', JSON.stringify(msg) + '\n');
  return socket;
}

async function host() {
  const servers = [], ptys = [], helpers = [], app = new EventEmitter();
  const paths = { home: directory };
  Object.assign(app, { setPath: (key, value) => { paths[key] = value; }, getPath: key => paths[key], isPackaged: false, getAppPath: () => directory,
    disableHardwareAcceleration() {}, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    exit: code => { throw Error(`Host unexpectedly exited: ${code}`); } });
  const dependencies = {
    electron: { app },
    'node:net': { createServer: callback => {
      const server = new EventEmitter(); server.callback = callback; server.close = () => { server.closed = true; };
      server.listen = (name, ready) => { server.name = name; ready?.(); }; servers.push(server); return server;
    } },
    'node:child_process': {
      execFile: (_file, _args, _options, callback) => callback(Error('Not elevated')),
      // ST_FAKE_ELEVATE starts the helper with spawn(); play the helper's part here.
      spawn: (_file, args) => {
        const arg = name => args[args.indexOf(name) + 1];
        const server = servers.find(s => s.name === arg('--pipe'));
        const socket = fakeSocket(); const helper = { socket, spawned: [], writes: [], killed: false };
        socket.on('sent', msg => {
          if (msg.t === 'spawn') { helper.spawned.push(msg); socket.receive({ t: 'spawned', id: msg.id }); }
          if (msg.t === 'write') helper.writes.push(msg);
          if (msg.t === 'kill') helper.killed = true;
        });
        helpers.push(helper);
        setImmediate(() => { server.callback(socket); socket.receive({ t: 'hello', token: arg('--token'), elevated: true }); });
        return { unref() {}, on() {} };
      },
    },
    './shells': { SHELL_DIR: directory, ADMIN_KINDS: new Set(['ps']), detectShells: () => [{ id: 'powershell', kind: 'ps', label: 'PowerShell', file: 'fake-shell', args: [] }] },
    './resume-tools': { detect: () => [], launch: () => [] },
    './window-conversation': { outputTitle: () => '', resolve: () => null },
    'node-pty': { spawn: (_file, args, options) => {
      const p = new EventEmitter(); p.pid = ptys.length + 100; p.env = options.env; p.writes = [];
      p.onData = cb => p.on('data', cb); p.onExit = cb => p.on('exit', cb);
      p.write = value => p.writes.push(value); p.resize = () => {};
      p.kill = () => { p.killed = true; p.emit('exit', { exitCode: 0 }); };
      ptys.push(p); return p;
    } },
  };
  const localRequire = name => name in dependencies ? dependencies[name] : name.startsWith('.') ? require('../src/' + name.slice(2)) : require(name);
  const env = { ...process.env, ST_BIN_DIR: path.join(directory, 'bin'), ST_FAKE_ELEVATE: '1' };
  const proc = { ...process, argv: ['electron', '.', '--terminal-profile', directory], env };
  fs.writeFileSync(path.join(directory, 'st-notify.ps1'), '# test');
  vm.runInNewContext(`(function(require, process) { ${source}\n})`, { console, Buffer, setTimeout, clearTimeout, setImmediate })(localRequire, proc);
  for (let n = 0; n < 50 && servers.length < 2; n++) await wait();
  const address = JSON.parse(fs.readFileSync(path.join(directory, 'terminal-host.json'), 'utf8'));
  function client() {
    const socket = fakeSocket();
    socket.request = async (t, data = {}) => {
      const request = Math.random(); socket.receive({ ...data, t, request });
      for (let n = 0; n < 1000; n++) {
        const reply = socket.messages.find(msg => msg.request === request);
        if (reply) { if (reply.error) throw Error(reply.error); return reply.result; }
        await wait();
      }
      throw Error('Test request timed out: ' + t);
    };
    servers[1].callback(socket); socket.receive({ t: 'hello', token: address.token }); return socket;
  }
  function notify(message) { const socket = fakeSocket(); servers[0].callback(socket); socket.receive(message); }
  return { client, ptys, helpers, notify, env };
}

(async () => {
  // The real hook script must never be touched by a test run.
  const real = path.join(process.env.LOCALAPPDATA || '', 'Belor', 'bin', 'st-notify.ps1');
  const realBefore = fs.existsSync(real) ? fs.readFileSync(real, 'utf8') : null;

  const h = await host();
  const c = h.client();
  const log = id => path.join(directory, 'terminals', `${id}.log`);

  // --- one helper (one UAC prompt) per administrator tab ---------------------------------
  const adminA = await c.request('create', { shellId: 'powershell', cols: 80, rows: 24, admin: true });
  const adminB = await c.request('create', { shellId: 'powershell', cols: 80, rows: 24, admin: true });
  assert.equal(h.helpers.length, 2, 'Each administrator tab must start its own elevated helper');
  assert.deepEqual(h.helpers.map(x => x.spawned.length), [1, 1], 'A helper must host exactly one tab');
  assert.notEqual(h.helpers[0].spawned[0].env.BELOR_TOKEN, h.helpers[1].spawned[0].env.BELOR_TOKEN);

  // --- administrator output stays in memory --------------------------------------------
  h.helpers[0].socket.receive({ t: 'data', id: adminA, data: 'admin secret\r\n' });
  await wait(5);
  assert.equal(fs.existsSync(log(adminA)), false, 'Administrator output must not be written to disk');
  await c.request('attach', { id: adminA });
  assert(c.messages.some(msg => msg.t === 'data' && msg.id === adminA && msg.data.includes('admin secret')), 'Administrator output must still replay');

  // --- a helper can only speak for its own tab -------------------------------------------
  const before = c.messages.length;
  await c.request('attach', { id: adminB });
  const afterAttach = c.messages.length;
  h.helpers[0].socket.receive({ t: 'data', id: adminB, data: 'spoofed by helper A' });
  await wait(5);
  assert(!c.messages.slice(afterAttach).some(msg => msg.data === 'spoofed by helper A'), 'Helper A must not inject output into tab B');
  assert(c.messages.length >= before);

  // --- typing goes only to the tab's own helper; closing a tab ends its helper ---------
  await c.request('write', { id: adminB, data: 'whoami\r' });
  assert.equal(h.helpers[1].writes.length, 1); assert.equal(h.helpers[0].writes.length, 0);
  await c.request('close', { id: adminA });
  assert.equal(h.helpers[0].killed, true); assert.equal(h.helpers[0].socket.destroyed, true, 'A closed admin tab must end its helper');
  assert.equal(h.helpers[1].socket.destroyed, false, 'Other admin tabs keep their own helper');
  await c.request('write', { id: adminA, data: 'after close\r' });
  assert.equal(h.helpers[0].writes.length, 0, 'Nothing reaches a closed tab\'s helper');
  const adminC = await c.request('create', { shellId: 'powershell', cols: 80, rows: 24, admin: true });
  assert.equal(h.helpers.length, 3, 'A new admin tab after closing one needs a new prompt, never a reused helper');
  assert(adminC);

  // --- each tab's event token only works for that tab -----------------------------------
  const x = await c.request('create', { shellId: 'powershell', cols: 80, rows: 24 });
  const y = await c.request('create', { shellId: 'powershell', cols: 80, rows: 24 });
  const px = h.ptys.at(-2), py = h.ptys.at(-1);
  assert.notEqual(px.env.BELOR_TOKEN, py.env.BELOR_TOKEN, 'Tabs must have different tokens');
  h.notify({ token: px.env.BELOR_TOKEN, tab: y, event: 'error', tool: 'claude' });
  await wait(5);
  assert.notEqual((await c.request('list')).find(t => t.id === y).state, 'fail', 'Tab X\'s token must not change tab Y');
  h.notify({ token: py.env.BELOR_TOKEN, tab: y, event: 'done', tool: 'claude' });
  await wait(5);
  assert.equal((await c.request('list')).find(t => t.id === y).state, 'ok', 'A tab\'s own token still works');

  // --- transcripts are capped ------------------------------------------------------------
  const chunk = 'x'.repeat(1024 * 1024 - 2) + '\r\n';
  for (let i = 0; i < 9; i++) px.emit('data', chunk);
  px.emit('data', 'LAST LINE\r\n');
  const size = fs.statSync(log(x)).size;
  assert(size <= 8 * 1024 * 1024, `Transcript must be capped, got ${size}`);
  assert(size >= 4 * 1024 * 1024, 'Recent output must be kept');
  assert(fs.readFileSync(log(x), 'utf8').endsWith('LAST LINE\r\n'), 'The newest output must survive trimming');
  c.destroy();

  // --- ST_* switches are ignored in an installed copy -----------------------------------
  const devSource = fs.readFileSync(path.join(__dirname, '../src/dev-env.js'), 'utf8');
  const load = dirname => {
    const module = { exports: {} };
    vm.runInNewContext(`(function(require, module, __dirname) { ${devSource}\n})`, {})(require, module, dirname);
    return module.exports;
  };
  const installed = load(path.join('C:', 'Program Files', 'Belor', 'resources', 'app.asar', 'src'));
  assert.equal(installed.packaged, true);
  assert.equal(installed.devEnvFrom({ ST_FAKE_ELEVATE: '1' })('ST_FAKE_ELEVATE'), undefined, 'Installed copies must ignore ST_* switches');
  const fromSource = load(path.join(__dirname, '../src'));
  assert.equal(fromSource.devEnvFrom({ ST_FAKE_ELEVATE: '1' })('ST_FAKE_ELEVATE'), '1');

  // --- main.js must import Node's crypto (the global one is WebCrypto, which has no randomBytes) ---
  const mainSource = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  if (/\bcrypto\.randomBytes\(/.test(mainSource)) assert.match(mainSource, /const crypto = require\('node:crypto'\)/, 'main.js uses crypto.randomBytes without importing node:crypto');

  const realAfter = fs.existsSync(real) ? fs.readFileSync(real, 'utf8') : null;
  assert.equal(realAfter, realBefore, 'The test must not touch the real hook script');
  fs.rmSync(directory, { recursive: true, force: true });
  console.log('HOST_HARDENING_PASS: per-tab elevated helpers, helper isolation, admin output in memory only, per-tab event tokens, transcript cap, dev switches off when installed.');
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
