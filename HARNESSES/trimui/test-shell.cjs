// End-to-end test of desktop/trimui on a PC: runs the real app with a file as
// framebuffer and a FIFO as gamepad, and drives it with evdev records only.
//
//   ELECTRON=/path/to/electron node HARNESSES/trimui/test-shell.cjs [shots-dir]
//
// Needs dist/ (npm run build) and Playwright, which only observes the page.
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');
const { findGamepad } = require('../../desktop/trimui/gamepad');

const ROOT = path.join(__dirname, '../..');
const W = 1024, H = 768;
const PORT = 9333;
const BTN = { b: 304, a: 305, y: 307, x: 308, l1: 310, r1: 311, select: 314, start: 315, menu: 316 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shots = process.argv[2];

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-trimui-'));
const card = path.join(work, 'card');
const fbFile = path.join(work, 'fb');
const fifo = path.join(work, 'pad');

function wav(seconds, hz) {
  const n = Math.floor(44100 * seconds), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(88200, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) b.writeInt16LE(Math.sin(i * hz * 2 * Math.PI / 44100) * 12000, 44 + i * 2);
  return b;
}

function shot(name) {
  if (!shots) return;
  const bgra = fs.readFileSync(fbFile);
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
    const s = (y * W + x) * 4, d = y * (W * 3 + 1) + 1 + x * 3;
    raw[d] = bgra[s + 2]; raw[d + 1] = bgra[s + 1]; raw[d + 2] = bgra[s];
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(W, 0); head.writeUInt32BE(H, 4); head[8] = 8; head[9] = 2;
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

let padFd;
function emit(type, code, value) {
  const e = Buffer.alloc(24);
  e.writeUInt16LE(type, 16); e.writeUInt16LE(code, 18); e.writeInt32LE(value, 20);
  fs.writeSync(padFd, e);
}
const down = (b) => emit(1, BTN[b], 1);
const up = (b) => emit(1, BTN[b], 0);
async function tap(b) { down(b); await sleep(60); up(b); await sleep(250); }
async function hat(code, v) { emit(3, code, v); await sleep(60); emit(3, code, 0); await sleep(120); }

/** Steer the left stick until the page sees the pointer on the target. */
async function moveTo(page, x, y) {
  for (let i = 0; i < 150; i += 1) {
    const p = await page.evaluate(() => window.__pointer);
    const dx = p ? x - p.x : 200, dy = p ? y - p.y : 200;
    if (p && Math.abs(dx) <= 4 && Math.abs(dy) <= 4) { emit(3, 0, 0); emit(3, 1, 0); return; }
    const axis = (d) => (Math.abs(d) < 2 ? 0 : Math.round(Math.sign(d) * (6000 + 26700 * Math.min(1, Math.max(0.3, Math.abs(d) / 260)))));
    emit(3, 0, axis(dx)); emit(3, 1, axis(dy));
    await sleep(25);
  }
  throw new Error(`pointer never reached ${x},${y}`);
}
async function centre(page, locator) {
  await locator.waitFor({ timeout: 8000 });
  const b = await locator.boundingBox();
  await moveTo(page, b.x + b.width / 2, b.y + b.height / 2);
}
async function click(page, locator) { await centre(page, locator); await tap('a'); }

async function main() {
  assert.equal(findGamepad('I: Bus=0003 Vendor=045e Product=028e Version=0114\nN: Name="TRIMUI Player1"\nH: Handlers=js0 event7 \n'), '/dev/input/event7');
  assert.equal(findGamepad(''), '/dev/input/event3');

  fs.mkdirSync(path.join(card, 'SAMPLES'), { recursive: true });
  for (const [i, n] of ['kick', 'snare', 'hat'].entries()) fs.writeFileSync(path.join(card, 'SAMPLES', `${n}.wav`), wav(0.4, 110 * (i + 1)));
  execFileSync('mkfifo', [fifo]);
  const stage = path.join(work, 'app');
  fs.cpSync(path.join(ROOT, 'desktop'), stage, { recursive: true });
  fs.cpSync(path.join(ROOT, 'dist'), path.join(stage, 'dist'), { recursive: true });
  padFd = fs.openSync(fifo, fs.constants.O_RDWR);

  const env = {
    ...process.env, SPA_TRIMUI: '1', SPA_TRIMUI_FB: fbFile, SPA_TRIMUI_INPUT: fifo,
    SPA_TRIMUI_SDCARD: card, SPA_TRIMUI_DATA: path.join(work, 'data'), SP_HTTP_PORT: '43991',
  };
  delete env.DISPLAY; // prove that no display server is involved
  fs.mkdirSync(path.join(work, 'data'));
  let log = '';
  const child = spawn(process.env.ELECTRON, [
    '--no-sandbox', '--ozone-platform=headless', '--disable-gpu', '--disable-software-rasterizer', '--force-device-scale-factor=1', `--remote-debugging-port=${PORT}`, stage,
  ], { env });
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((r) => child.on('exit', r));
  const step = (name) => { shot(name); console.log(`ok - ${name}`); };
  let browser;
  try {
    for (let i = 0; !log.includes('window-ready'); i += 1) {
      assert(i < 80, 'app did not start');
      await sleep(100);
    }
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const pages = () => browser.contexts().flatMap((c) => c.pages());
    const page = pages().find((p) => p.url().startsWith('http'));
    await sleep(1200);
    const shell = pages().find((p) => p.url().startsWith('file'));
    await page.evaluate(() => {
      window.addEventListener('mousemove', (e) => { window.__pointer = { x: e.clientX, y: e.clientY }; }, true);
      window.addEventListener('dragover', (e) => { window.__pointer = { x: e.clientX, y: e.clientY }; }, true);
      window.__keys = [];
      window.addEventListener('keydown', (e) => window.__keys.push(e.code), true);
    });
    await shell.locator('#help.on').waitFor();
    step('first-run help');
    await tap('a');

    const alpha = fs.readFileSync(fbFile);
    assert.equal(alpha.length, W * H * 4);
    for (let i = 3; i < alpha.length; i += 4) assert.equal(alpha[i], 255);
    step('welcome screen, opaque pixels');

    // <input type=file multiple>: choose the three WAVs.
    await click(page, page.getByRole('button', { name: /choose files/i }).first());
    await shell.locator('#pick.on').waitFor();
    await tap('a'); // enter SAMPLES
    await tap('start'); // mark all
    step('file picker');
    await tap('start');
    await click(page, page.getByRole('button', { name: /^create/i }).first());
    await page.locator('[draggable="true"]').nth(2).waitFor({ timeout: 8000 });
    await sleep(600);
    step('samples loaded on pads');
    if (process.env.EXPLORE) await require(path.resolve(process.env.EXPLORE))({ page, shell, click, centre, moveTo, tap, hat, down, up, sleep, shot, card, BTN, emit, work });

    // Pad 1 dragged onto the empty pad 7, through intercepted HTML drag & drop.
    const filled = () => page.evaluate(() => [...document.querySelectorAll('[draggable]')].map((e) => e.draggable).join());
    const before = await filled();
    await centre(page, page.locator('[draggable="true"]').first());
    down('a'); await sleep(80);
    await centre(page, page.getByText('EMPTY').nth(3));
    step('dragging');
    up('a'); await sleep(700);
    assert.notEqual(await filled(), before);
    step('pad moved');

    // confirm() blocks the page and returns the button pressed.
    for (const answer of ['b', 'a']) {
      const reply = page.evaluate(() => window.confirm('Replace?'));
      await shell.locator('#message.on').waitFor();
      await sleep(150);
      await tap(answer);
      assert.equal(await reply, answer === 'a');
      await sleep(150);
    }
    step('confirm');

    // Clicking the set name opens the keyboard: type "qw", delete one.
    const name = page.locator('input[type=text]:visible').first();
    const was = await name.inputValue();
    await click(page, name);
    await shell.locator('#keyboard.on').waitFor();
    await sleep(200);
    step('keyboard');
    await tap('a'); await hat(16, 1); await tap('a'); await tap('b');
    assert.equal((await name.inputValue()).length, was.length + 1);
    await tap('y'); await tap('b');

    // Save the project into a folder created from the picker.
    await click(page, page.locator('button[aria-label="Save project"]:visible').first());
    await shell.locator('#pick.on').waitFor();
    await tap('y'); await tap('a'); await tap('start');
    await sleep(300);
    step('folder picker');
    await tap('start');
    for (let i = 0; i < 50 && !fs.existsSync(path.join(card, 'SAMPLES', 'q')); i += 1) await sleep(100);
    let saved = [];
    for (let i = 0; i < 50 && !saved.length; i += 1) {
      await sleep(100);
      saved = fs.readdirSync(path.join(card, 'SAMPLES', 'q')).filter((f) => f.endsWith('.spa') && fs.statSync(path.join(card, 'SAMPLES', 'q', f)).size > 1000);
    }
    assert.equal(saved.length, 1);
    step('project saved');

    // A <select>: its list is drawn by the shell and the page reacts to it.
    const device = page.locator('select:visible').first();
    const model = await device.inputValue();
    await sleep(500);
    await click(page, device);
    await shell.locator('#choose.on').waitFor();
    await sleep(200);
    step('select list');
    await hat(17, 1); await tap('a');
    await sleep(600);
    step('option chosen');
    if (await page.locator('[aria-modal="true"]').count() === 0) assert.notEqual(await device.inputValue(), model);
    else await tap('b');

    await page.evaluate(() => document.activeElement.blur());
    await hat(17, 1);
    assert((await page.evaluate(() => window.__keys)).includes('ArrowDown'));
    await tap('r1');
    assert((await page.evaluate(() => window.__keys)).includes('Space'));
    step('keys');

    // Hold Select + Start, refuse, then accept.
    for (const answer of ['b', 'a']) {
      down('select'); down('start'); await sleep(1300); up('start'); up('select');
      await shell.locator('#message.on').waitFor();
      if (answer === 'b') step('quit question');
      await sleep(100);
      await tap(answer);
    }
    const code = await Promise.race([exited, sleep(6000).then(() => 'timeout')]);
    assert.equal(code, 0);
    step('clean exit');
  } catch (err) {
    shot('failure');
    console.error(log.split('\n').filter((l) => !/dbus/.test(l)).slice(-20).join('\n'));
    try { console.error(fs.readFileSync(path.join(work, 'data/profile/crash-diagnostics.log'), 'utf8')); } catch { /* none */ }
    throw err;
  } finally {
    child.kill('SIGKILL');
    if (browser) await browser.close().catch(() => {});
    fs.closeSync(padFd);
    fs.rmSync(work, { recursive: true, force: true });
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
