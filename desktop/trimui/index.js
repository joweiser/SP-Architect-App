// TrimUI Brick Pro host. The desktop main process runs unchanged; this module
// gives it what the handheld lacks: a screen (offscreen rendering copied to the
// framebuffer), a mouse and keyboard (gamepad), and file/message dialogs.
//
// Enabled by SPA_TRIMUI=1, which HARNESSES/trimui/launch.sh sets.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('fs');
const path = require('path');
const { Framebuffer } = require('./framebuffer');
const { Gamepad } = require('./gamepad');
const { Compositor } = require('./compositor');

const WIDTH = 1024;
const HEIGHT = 768;
const KEYBOARD_HEIGHT = 300; // must match #keyboard in overlay.html
const FRAME_MS = 16;
const POINTER_SPEED = Number(process.env.SPA_TRIMUI_POINTER) || 14; // px per frame at full tilt
const SCROLL_SPEED = 24;
const ZOOMS = [1, 1.25, 1.5];
const SDCARD = process.env.SPA_TRIMUI_SDCARD || '/mnt/SDCARD';
const EXPORTS = path.join(SDCARD, 'SP-Architect');

const dataDir = process.env.SPA_TRIMUI_DATA;
if (dataDir) app.setPath('userData', path.join(dataDir, 'profile'));
app.setPath('downloads', EXPORTS);
app.disableHardwareAcceleration();

let fb = null;
let screen = null;
let pad = null;
let page = null; // the app window
let overlay = null; // dialogs + on-screen keyboard
let overlayReady = null;
let closeDialog = null; // resolver of the dialog on screen
let dialogQueue = Promise.resolve();
let mouseDown = false;
let drag = null; // HTML drag & drop in progress (DevTools drag data)
let pointerLast = false; // overlay: A clicks at the pointer instead of confirming
let comboUsed = false;
let quitAt = 0;

/* ------------------------------------------------------------- settings */

const settingsFile = () => path.join(app.getPath('userData'), 'trimui.json');
let settings = { zoom: 1, helpSeen: false };
function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { /* first run */ }
  if (!ZOOMS[settings.zoom]) settings.zoom = 1;
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch { /* read-only card */ }
}

/** Optional button remap next to launch.sh, e.g. {"304":"a","305":"b"}. */
function customButtons() {
  try { return JSON.parse(fs.readFileSync(process.env.SPA_TRIMUI_CONTROLS, 'utf8')); } catch { return null; }
}

/* -------------------------------------------------------------- overlay */

function openOverlay() {
  if (overlayReady) return overlayReady;
  overlay = new BrowserWindow({
    show: false, frame: false, width: WIDTH, height: HEIGHT,
    webPreferences: {
      offscreen: true,
      spellcheck: false,
      partition: 'trimui-shell', // keeps the page preload out of the shell
      preload: path.join(__dirname, 'overlay-preload.js'),
    },
  });
  overlay.webContents.setFrameRate(30);
  overlay.webContents.on('paint', (_e, dirty, image) => screen.update('overlay', image.toBitmap(), dirty));
  overlayReady = overlay.loadFile(path.join(__dirname, 'overlay.html'));
  return overlayReady;
}

/** Show one shell dialog at a time and resolve with its result. */
function ask(view) {
  const run = async () => {
    await openOverlay();
    releaseMouse();
    const result = new Promise((resolve) => { closeDialog = resolve; });
    overlay.webContents.send('show', view);
    pointerLast = false; // A means OK until the stick is moved
    screen.setMode('dialog');
    const value = await result;
    closeDialog = null;
    screen.setMode('page');
    return value;
  };
  const next = dialogQueue.then(run, run);
  dialogQueue = next.catch(() => {});
  return next;
}

async function openKeyboard(atTop) {
  if (screen.mode !== 'page') return;
  await openOverlay();
  if (screen.mode !== 'page') return;
  overlay.webContents.send('show', { type: 'keyboard' });
  screen.keyboardTop = atTop;
  pointerLast = false;
  screen.setMode('keyboard');
}

function closeKeyboard() {
  if (screen.mode === 'keyboard') screen.setMode('page');
}

/** Card, eMMC and USB volumes a file dialog can start from. */
function volumes() {
  const found = [{ name: 'SD card', path: SDCARD }];
  try {
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const [dev, raw] = line.split(' ');
      if (!/^\/dev\/(sd[a-z]|mmcblk[1-9])/.test(dev || '')) continue;
      const mount = raw.replace(/\\040/g, ' ');
      if (!found.some((v) => v.path === mount)) found.push({ name: path.basename(mount), path: mount });
    }
  } catch { /* not on the device */ }
  return found;
}

function registerIpc() {
  // The page is blocked in sendSync until returnValue is set.
  ipcMain.on('trimui:ask', (event, kind, message) => {
    ask({ type: 'message', message, confirm: kind === 'confirm' })
      .then((ok) => { event.returnValue = !!ok; }, () => { event.returnValue = false; });
  });
  ipcMain.handle('trimui:choose', (_e, options, selected) => ask({ type: 'choose', options, selected }));
  ipcMain.on('trimui:edit', (_e, y) => { void openKeyboard(y > 0.55); });
  ipcMain.on('trimui:done', (_e, result) => { if (closeDialog) closeDialog(result); });
  ipcMain.on('trimui:key', (_e, key) => typeKey(key));
  ipcMain.handle('trimui:list', (_e, dir) => {
    try {
      const entries = [];
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.name.startsWith('.')) continue;
        let isDir = d.isDirectory();
        if (d.isSymbolicLink()) {
          try { isDir = fs.statSync(path.join(dir, d.name)).isDirectory(); } catch { continue; }
        }
        entries.push({ name: d.name, dir: isDir });
      }
      entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1));
      return { ok: true, entries, parent: path.dirname(dir) };
    } catch (err) {
      return { ok: false, message: String(err.message || err), entries: [], parent: path.dirname(dir) };
    }
  });
  ipcMain.handle('trimui:mkdir', (_e, dir, name) => {
    try {
      const safe = String(name).replace(/[\\/:*?"<>|]/g, '').trim();
      if (!safe || /^\.+$/.test(safe)) throw new Error('Invalid folder name');
      fs.mkdirSync(path.join(dir, safe));
      return { ok: true, path: path.join(dir, safe) };
    } catch (err) {
      return { ok: false, message: String(err.message || err) };
    }
  });
}

/* -------------------------------------- replacement for electron.dialog */

let lastDir = null;
async function pick(mode, extensions, title) {
  const roots = volumes();
  const start = lastDir && fs.existsSync(lastDir) ? lastDir : SDCARD;
  const paths = await ask({ type: 'pick', mode, extensions, title, start, roots });
  if (!paths || !paths.length) return null;
  lastDir = mode === 'dir' ? paths[0] : path.dirname(paths[0]);
  return paths;
}

function freeName(dir, name) {
  const { name: stem, ext } = path.parse(path.basename(name));
  let file = path.join(dir, stem + ext);
  for (let n = 2; fs.existsSync(file); n += 1) file = path.join(dir, `${stem}-${n}${ext}`);
  return file;
}

const dialog = {
  async showOpenDialog(...args) {
    const options = args[args.length - 1] || {};
    const props = options.properties || [];
    const mode = props.includes('openDirectory') ? 'dir' : props.includes('multiSelections') ? 'files' : 'file';
    const extensions = (options.filters || []).flatMap((f) => f.extensions).filter((e) => e !== '*');
    const filePaths = await pick(mode, extensions, options.title);
    return { canceled: !filePaths, filePaths: filePaths || [] };
  },
  /** Only the folder is asked for; an existing file is never replaced. */
  async showSaveDialog(...args) {
    const options = args[args.length - 1] || {};
    const dir = await pick('dir', [], options.title || `Save ${path.basename(options.defaultPath || '')} to`);
    if (!dir) return { canceled: true, filePath: '' };
    return { canceled: false, filePath: freeName(dir[0], options.defaultPath || 'file') };
  },
};

/* ------------------------------------------------- keyboard and mouse */

const wc = () => page.webContents;

function press(keyCode, modifiers = []) {
  wc().sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (keyCode === 'Return') wc().sendInputEvent({ type: 'char', keyCode: '\u000d', modifiers });
  wc().sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}

function typeKey(key) {
  if (screen.mode !== 'keyboard' || !key) return;
  if (key.close) closeKeyboard();
  else if (key.press) press(key.press);
  else if (key.text) void wc().insertText(key.text);
}

/** The window under the pointer, with the pointer in its coordinates. */
function pointerTarget() {
  const { x, y } = screen.pointer;
  if (screen.mode === 'dialog') return { contents: overlay.webContents, x, y };
  if (screen.overStrip()) {
    return { contents: overlay.webContents, x, y: y - screen.stripTop() + HEIGHT - KEYBOARD_HEIGHT };
  }
  return { contents: wc(), x, y };
}

function mouse(type, button = 'left') {
  const { contents, x, y } = pointerTarget();
  contents.sendInputEvent({
    type, x: Math.round(x), y: Math.round(y),
    ...(type === 'mouseMove'
      ? { modifiers: mouseDown ? ['leftButtonDown'] : [] }
      : { button, clickCount: 1 }),
  });
}

function devtools(method, params) {
  return wc().debugger.sendCommand(method, params).catch((err) => {
    console.error('trimui:', method, err.message || err);
    return null;
  });
}

function dragEvent(type) {
  const { x, y } = screen.pointer;
  return devtools('Input.dispatchDragEvent', { type, x, y, data: drag });
}

/** `cancel` abandons a drag instead of dropping it. */
function releaseMouse(cancel = false) {
  if (!mouseDown) return;
  mouseDown = false;
  if (drag) {
    const { x, y } = screen.pointer;
    void dragEvent(cancel ? 'dragCancel' : 'drop').then(() =>
      // Ends the drag inside Chromium too, which fires `dragend`.
      devtools('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', x, y, clickCount: 1 }));
    drag = null;
  } else {
    mouse('mouseUp');
  }
}

/* ------------------------------------------------------------- controls */

const REPEATING = new Set(['up', 'down', 'left', 'right']);
const ARROWS = { up: 'Up', down: 'Down', left: 'Left', right: 'Right' };
let repeat = null;

function onButton(name, down) {
  if (REPEATING.has(name)) {
    if (repeat && (down || repeat.name === name)) repeat = null;
    if (down) repeat = { name, at: Date.now() + 400 };
  }
  // Select + Start, held together for a second, leaves the app.
  if (name === 'start' || name === 'select') {
    if (down && pad.held.has('start') && pad.held.has('select')) {
      quitAt = Date.now() + 1000;
      comboUsed = true;
    } else if (!down) {
      quitAt = 0;
      const wasCombo = comboUsed;
      if (!pad.held.has('start') && !pad.held.has('select')) comboUsed = false;
      if (!wasCombo) act(name);
    }
    return;
  }
  if (name === 'a' && !down) {
    releaseMouse();
    return;
  }
  if (down) act(name);
}

function act(name) {
  if (!page || page.isDestroyed()) return;
  if (name === 'l2' && screen.mode === 'page') {
    screen.setLoupe(!screen.loupe);
    return;
  }

  if (screen.mode !== 'page') {
    const byPointer = pointerLast && (screen.mode === 'dialog' || name === 'a');
    if (name === 'a' && byPointer) {
      mouseDown = true;
      mouse('mouseDown');
    } else {
      if (REPEATING.has(name)) pointerLast = false;
      overlay.webContents.send('button', name);
    }
    return;
  }

  if (ARROWS[name]) press(ARROWS[name]);
  else if (name === 'a') {
    mouseDown = true;
    mouse('mouseDown');
  } else if (name === 'b') {
    if (drag) releaseMouse(true);
    else press('Escape');
  } else if (name === 'x') {
    mouse('mouseDown', 'right');
    mouse('mouseUp', 'right');
  } else if (name === 'y') void openKeyboard(screen.pointer.y > HEIGHT * 0.55);
  else if (name === 'start') press('Return');
  else if (name === 'select') press('Tab');
  else if (name === 'l1') press('Z', ['control']);
  else if (name === 'r1') press('Space');
  else if (name === 'r2') {
    settings.zoom = (settings.zoom + 1) % ZOOMS.length;
    wc().setZoomFactor(ZOOMS[settings.zoom]);
    saveSettings();
  } else if (name === 'menu') void ask({ type: 'help' });
}

async function confirmQuit() {
  if (screen.mode === 'keyboard') closeKeyboard();
  if (screen.mode !== 'page') return;
  if (await ask({ type: 'message', message: 'Quit SP Architect?\nUnsaved changes will be lost.', confirm: true })) {
    page.destroy();
    app.quit();
  }
}

function tick() {
  pad.poll();
  if (quitAt && Date.now() >= quitAt) {
    quitAt = 0;
    void confirmQuit();
  }
  if (repeat && Date.now() >= repeat.at) {
    repeat.at = Date.now() + 90;
    act(repeat.name);
  }
  const { lx, ly, ry } = pad.axes;
  if (lx || ly) {
    // Squared response: fine control near the centre, fast at full tilt.
    const speed = Math.hypot(lx, ly) * POINTER_SPEED * (screen.zoomed() ? 0.5 : 1);
    screen.movePointer(screen.pointer.x + lx * speed, screen.pointer.y + ly * speed);
    pointerLast = true;
    if (drag) void dragEvent('dragOver');
    else mouse('mouseMove');
  }
  if (ry) {
    const { contents, x, y } = pointerTarget();
    contents.sendInputEvent({
      type: 'mouseWheel', x: Math.round(x), y: Math.round(y),
      deltaX: 0, deltaY: Math.round(-ry * SCROLL_SPEED), canScroll: true,
    });
  }
  screen.flush();
}

/* ------------------------------------------------------------ app window */

/** Options merged into the main BrowserWindow. */
function windowOptions() {
  loadSettings();
  // It would download a dictionary; this app never uses the network.
  session.defaultSession.setSpellCheckerEnabled(false);
  session.defaultSession.registerPreloadScript({
    type: 'frame', filePath: path.join(__dirname, 'page-preload.js'),
  });
  return { x: 0, y: 0, width: WIDTH, height: HEIGHT, minWidth: 0, minHeight: 0, frame: false, show: false };
}

/** Accepted extensions of an <input type="file">, without the dot. */
function acceptedExtensions(accept) {
  const parts = String(accept || '').split(',').map((s) => s.trim()).filter(Boolean);
  // A MIME type cannot be matched against a file name: show every file then.
  return parts.every((p) => p.startsWith('.')) ? parts.map((p) => p.slice(1).toLowerCase()) : [];
}

async function onFileChooser({ backendNodeId, mode }) {
  const described = await devtools('DOM.describeNode', { backendNodeId });
  if (!described) return;
  const list = described.node.attributes || [];
  const attrs = {};
  for (let i = 0; i < list.length; i += 2) attrs[list[i]] = list[i + 1];
  const pickMode = 'webkitdirectory' in attrs ? 'dir' : mode === 'selectMultiple' ? 'files' : 'file';
  const files = await pick(pickMode, acceptedExtensions(attrs.accept));
  if (files) await devtools('DOM.setFileInputFiles', { backendNodeId, files });
}

/** Wire the app window to the panel and the gamepad, before it loads. */
function attach(win) {
  page = win;
  fb = new Framebuffer(process.env.SPA_TRIMUI_FB || '/dev/fb0', WIDTH, HEIGHT);
  screen = new Compositor(fb, KEYBOARD_HEIGHT);
  pad = new Gamepad({ device: process.env.SPA_TRIMUI_INPUT, buttons: customButtons(), onButton });
  registerIpc();

  win.webContents.setFrameRate(30);
  win.webContents.on('paint', (_e, dirty, image) => screen.update('page', image.toBitmap(), dirty));
  win.webContents.on('did-finish-load', () => {
    win.webContents.setZoomFactor(ZOOMS[settings.zoom]);
    win.webContents.focus();
    if (!settings.helpSeen) {
      settings.helpSeen = true;
      saveSettings();
      void ask({ type: 'help' });
    }
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    const why = details.reason === 'oom' || details.reason === 'killed' ? ' (out of memory)' : '';
    void ask({ type: 'message', message: `SP Architect stopped unexpectedly${why}.\nIt will now restart.` })
      .then(() => win.webContents.reload());
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void ask({ type: 'message', message: `Open this address on another device:\n${url}` });
    return { action: 'deny' };
  });

  // Offscreen windows have neither a file chooser nor native drag & drop. The
  // DevTools protocol hands both over to us.
  win.webContents.debugger.on('message', (_e, method, params) => {
    if (method === 'Page.fileChooserOpened') void onFileChooser(params);
    else if (method === 'Input.dragIntercepted' && mouseDown) {
      drag = params.data;
      void dragEvent('dragEnter');
    }
  });
  win.webContents.debugger.attach('1.3');
  // Not awaited: they are only answered once the page has a renderer.
  void devtools('Page.enable');
  void devtools('Page.setInterceptFileChooserDialog', { enabled: true });
  void devtools('Input.setInterceptDrags', { enabled: true });

  session.defaultSession.on('will-download', (_e, item) => {
    fs.mkdirSync(EXPORTS, { recursive: true });
    const file = freeName(EXPORTS, item.getFilename());
    item.setSavePath(file);
    item.once('done', (_ev, state) => {
      void ask({ type: 'message', message: state === 'completed' ? `Saved to\n${file}` : `Could not save\n${file}` });
    });
  });

  const loop = setInterval(tick, FRAME_MS);
  // The firmware may flip pages behind us (volume overlay, wake from sleep).
  const pan = setInterval(() => { if (fb.syncPan()) screen.damage(0, HEIGHT); }, 500);
  app.on('will-quit', () => {
    clearInterval(loop);
    clearInterval(pan);
    pad.close();
    fb.close();
  });
}

module.exports = { dialog, windowOptions, attach };
