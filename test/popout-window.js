// Multi-window tabs (like Chrome windows): every window owns its own tabs over its own host connection,
// tabs move between windows without being restarted, and closing a window hands its tabs back to the main window.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const source = fs.readFileSync(require.resolve('../src/main'), 'utf8');
const handlers = new Map(), events = new Map(), calls = [], windows = [];
let records = [{ id: 7, shellId: 'powershell', userTitle: 'Same terminal', pid: 1234 }, { id: 8, shellId: 'cmd', userTitle: 'Second', pid: 5678 }];
let nextId = 20;
class Client extends EventEmitter {
  constructor() { super(); this.sent = []; }
  async connect() { this.connected = true; }
  async request(type) {
    if (type === 'create') { const id = nextId++; records.push({ id, shellId: 'powershell', pid: id * 10 }); return id; }
    assert.equal(type, 'list'); return records;
  }
  send(type, data) { calls.push({ type, data }); this.sent.push({ type, data }); }
  disconnect() { this.disconnected = true; }
}
class Window extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.messages = []; windows.push(this);
    this.webContents = new EventEmitter();
    this.webContents.send = (...msg) => this.messages.push(msg);
    this.webContents.setWindowOpenHandler = () => {};
  }
  isDestroyed() { return false; }
  once() {}
  getNormalBounds() { return { x: 0, y: 0, width: 1200, height: 760 }; }
  getBounds() { return this.bounds || { x: this.options.x ?? 0, y: this.options.y ?? 0, width: 1200, height: 760 }; }
  setBounds(b) { this.bounds = b; }
  isVisible() { return true; }
  isMinimized() { return false; }
  isFocused() { return false; }
  setMenuBarVisibility() {}
  async loadFile() { this.loaded = true; }
  show() { this.shown = true; }
  focus() { this.focused = true; }
  close() { this.emit('closed'); }
}
const app = new EventEmitter();
Object.assign(app, { getPath: () => 'C:\\test', getAppPath: () => 'C:\\app' });
const main = new Window({}); windows.length = 0;
const terminals = new Client();
let cursor = { x: 0, y: 0 };
const context = { app, win: main, screen: { getCursorScreenPoint: () => cursor }, terminals, TerminalClient: Client, BrowserWindow: Window,
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => events.set(name, fn) },
  path, __dirname: path.resolve(__dirname, '../src'), ICON: 'icon', THEMES: { dark: { color: '#000000' } },
  process, console, background: { show: value => calls.push({ show: value }) },
  automaticSessions: new Map(), windowConversations: new Map(), forwardTerminalMessage: () => {} };
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('const extraWins ='), source.indexOf('// One-time:')), context);
vm.runInContext(source.slice(source.indexOf("ipcMain.handle('pty:create'"), source.indexOf('// Links in the terminal')), context);
const pause = () => new Promise(resolve => setImmediate(resolve));
const list = async (w) => (await handlers.get('pty:list')({ sender: w.webContents })).map(tab => tab.id);
(async () => {
  // Tear tab 7 off into a new window at a screen point.
  await handlers.get('pty:popout')({ sender: main.webContents }, 7, { x: 500, y: 300 });
  assert.equal(windows.length, 1); const second = windows[0];
  assert.equal(second.loaded, true); assert.equal(second.options.webPreferences.sandbox, true);
  assert.equal(second.options.x, 380, 'Torn-off window opens where the tab was dropped');
  assert.deepEqual(await list(main), [8]);
  assert.deepEqual(await list(second), [7]);
  assert(terminals.sent.some(call => call.type === 'detach' && call.data.id === 7), 'Main window stops receiving the moved tab');
  assert.deepEqual(main.messages.at(-1), ['tab:released', 7], 'Main window is told to drop the tab');

  // A new tab opened in the second window belongs to it.
  const created = await handlers.get('pty:create')({ sender: second.webContents }, { shellId: 'powershell' });
  assert.deepEqual(await list(second), [7, created]);
  assert.deepEqual(await list(main), [8]);

  // Drag tab 8 from the main window onto the second window.
  const adopted = await handlers.get('tab:adopt')({ sender: second.webContents }, 8);
  assert.equal(adopted.pid, 5678, 'Same running terminal, not a new one');
  assert.deepEqual(await list(main), []);
  assert.deepEqual(await list(second), [7, 8, created]);
  assert.equal(await handlers.get('tab:adopt')({ sender: second.webContents }, 8), null, 'Dropping a tab on its own window does nothing');

  // An empty new window (Ctrl+Shift+N or starting Belor again).
  await handlers.get('win:new')({ sender: main.webContents });
  const third = windows[1];
  assert.deepEqual(await list(third), []);
  // Move a tab from one extra window to another: the giving window gets told and its connection detaches.
  await handlers.get('tab:adopt')({ sender: third.webContents }, 7);
  assert.deepEqual(await list(third), [7]);
  assert.deepEqual(second.messages.at(-1), ['tab:released', 7]);

  // "Move to main window".
  events.get('pty:return')({ sender: third.webContents }, 7); await pause(); await pause();
  assert.equal(main.messages.at(-1)[0], 'pty:returned'); assert.equal(main.messages.at(-1)[1].id, 7);
  assert.deepEqual(await list(main), [7]);

  // Closing a window hands its tabs back to the main window, without restarting them.
  second.close(); await pause(); await pause();
  const returned = main.messages.filter(m => m[0] === 'pty:returned').map(m => m[1].id).sort();
  assert.deepEqual(returned, [7, 8, created].sort());
  assert.equal(calls.filter(c => 'show' in c).at(-1).show, false, 'Returning must not trigger default-shell creation');
  assert.deepEqual((await list(main)).sort(), [7, 8, created].sort());

  // Drag-out decisions use the real cursor (Windows reports 0,0 for drops outside the window).
  const dragEnd = (w, id) => handlers.get('tab:dragEnd')({ sender: w.webContents }, id);
  cursor = { x: 300, y: 300 };                                    // let go over its own (main) window
  assert.equal(await dragEnd(main, 8), 'same');
  cursor = { x: 5000, y: 300 };                                   // let go out on the desktop: new window at the cursor
  const before = windows.length;
  assert.equal(await dragEnd(main, 8), 'new');
  const torn = windows.at(-1); assert.equal(windows.length, before + 1); assert.equal(torn.options.x, 4880);
  assert.deepEqual(await list(torn), [8]);
  cursor = { x: 8000, y: 300 };                                   // drag that window's only tab again: the window just moves
  assert.equal(await dragEnd(torn, 8), 'moved'); assert.equal(windows.length, before + 1); assert.equal(torn.bounds.x, 7880);
  cursor = { x: 100, y: 100 };                                    // drag it back over the main window: it rejoins main
  assert.equal(await dragEnd(torn, 8), 'joined');
  assert((await list(main)).includes(8));
  assert.equal(main.messages.at(-1)[0], 'pty:returned'); assert.equal(main.messages.at(-1)[1].id, 8);
  assert.deepEqual(torn.messages.filter(m => m[0] === 'tab:released').at(-1), ['tab:released', 8], 'emptied window drops it and closes');
  assert.equal(await dragEnd(main, 999), 'none');

  // "Bring all tabs here" from the main window pulls every tab out of every other window.
  await handlers.get('pty:popout')({ sender: main.webContents }, 8);
  await handlers.get('win:new')({ sender: main.webContents });
  const extraA = windows.at(-2), extraB = windows.at(-1);
  await handlers.get('pty:create')({ sender: extraB.webContents }, { shellId: 'powershell' });
  const outside = [...await list(extraA), ...await list(extraB)];
  assert.equal(outside.length, 2);
  const n = await handlers.get('win:gather')({ sender: main.webContents });
  assert.equal(n, 2);
  for (const id of outside) assert((await list(main)).includes(id), 'every tab is in the main window');
  assert.deepEqual([...await list(extraA), ...await list(extraB)], []);
  assert(extraA.messages.some(m => m[0] === 'tab:released') && extraB.messages.some(m => m[0] === 'tab:released'), 'other windows drop their tabs (and close)');
  assert(extraB.messages.some(m => m[0] === 'win:count'), 'windows are told how many windows exist');

  await assert.rejects(handlers.get('pty:popout')({ sender: main.webContents }, 999), /already closed/);
  await assert.rejects(handlers.get('tab:adopt')({ sender: main.webContents }, 999), /already closed/);

  // Quitting must not bounce tabs between windows.
  await handlers.get('pty:popout')({ sender: main.webContents }, 7);
  const returnedCount = () => main.messages.filter(m => m[0] === 'pty:returned').length;
  const count = returnedCount();
  app.emit('before-quit'); windows.at(-1).close(); await pause();
  assert.equal(returnedCount(), count, 'Application quit must not move tabs back');
  assert(!calls.some(call => call.type === 'close'), 'Moving tabs between windows must never kill a terminal');
  console.log('MULTI_WINDOW_PASS: tear-off at drop point, per-window tab lists, new tabs owned by their window, drag between windows, empty new window, drag out to new window / back in, bring all tabs here, move to main, close returns tabs, missing tab, quit.');
})().catch(error => { console.error(error); process.exitCode = 1; });
