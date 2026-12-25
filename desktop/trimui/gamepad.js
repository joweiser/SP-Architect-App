// Gamepad reader for the built-in controls. TrimUI's input daemon exposes them
// as a virtual Xbox 360 pad on /dev/input/eventN; the raw evdev records are
// read without any native module.
const fs = require('fs');

const EVENT_SIZE = 24; // struct input_event on 64-bit: timeval(16) type(2) code(2) value(4)
const EV_KEY = 1;
const EV_ABS = 3;

// Labels printed on the case, not Xbox positions: A (right) sends BTN_EAST.
const DEFAULT_BUTTONS = {
  304: 'b', 305: 'a', 307: 'y', 308: 'x',
  310: 'l1', 311: 'r1', 314: 'select', 315: 'start', 316: 'menu',
  317: 'l3', 318: 'r3',
};
const STICKS = { 0: 'lx', 1: 'ly', 3: 'rx', 4: 'ry' };
const TRIGGERS = { 2: 'l2', 5: 'r2' };
const DEADZONE = 6000;

/** Find the pad in /proc/bus/input/devices; the event number is not stable. */
function findGamepad(listing) {
  let text = listing;
  if (text === undefined) {
    try { text = fs.readFileSync('/proc/bus/input/devices', 'utf8'); } catch { text = ''; }
  }
  for (const block of text.split(/\n\s*\n/)) {
    const pad = /Name="[^"]*TRIMUI Player1/i.test(block) || /Vendor=045e Product=028e/i.test(block);
    const event = /Handlers=.*\b(event\d+)/.exec(block);
    if (pad && event) return `/dev/input/${event[1]}`;
  }
  return '/dev/input/event3';
}

class Gamepad {
  constructor({ device, buttons, onButton }) {
    this.fixedDevice = device;
    this.buttons = { ...DEFAULT_BUTTONS, ...(buttons || {}) };
    this.onButton = onButton;
    this.axes = { lx: 0, ly: 0, rx: 0, ry: 0 };
    this.held = new Set();
    this.buffer = Buffer.alloc(EVENT_SIZE * 64);
    this.fd = null;
    this.retryAt = 0;
  }

  open() {
    try {
      this.fd = fs.openSync(
        this.fixedDevice || findGamepad(),
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
      );
    } catch {
      this.fd = null;
      this.retryAt = Date.now() + 1000;
    }
  }

  /** Drain pending events. Non-blocking, so it is called from the frame loop. */
  poll() {
    if (this.fd === null) {
      if (Date.now() < this.retryAt) return;
      this.open();
      if (this.fd === null) return;
    }
    for (;;) {
      let n = 0;
      try {
        n = fs.readSync(this.fd, this.buffer, 0, this.buffer.length, null);
      } catch (err) {
        if (err.code !== 'EAGAIN') this.close();
        return;
      }
      for (let at = 0; at + EVENT_SIZE <= n; at += EVENT_SIZE) {
        this.handle(
          this.buffer.readUInt16LE(at + 16),
          this.buffer.readUInt16LE(at + 18),
          this.buffer.readInt32LE(at + 20)
        );
      }
      if (n < this.buffer.length) return;
    }
  }

  handle(type, code, value) {
    if (type === EV_KEY) {
      if (this.buttons[code] && value !== 2) this.set(this.buttons[code], value === 1);
    } else if (type === EV_ABS) {
      if (STICKS[code]) {
        const size = Math.abs(value);
        this.axes[STICKS[code]] = size < DEADZONE
          ? 0
          : (Math.sign(value) * Math.min(1, (size - DEADZONE) / (32767 - DEADZONE)));
      } else if (TRIGGERS[code]) {
        // Works for both a 0..255 and a -32768..32767 trigger range.
        this.set(TRIGGERS[code], value >= 128);
      } else if (code === 16) {
        this.set('left', value < 0);
        this.set('right', value > 0);
      } else if (code === 17) {
        this.set('up', value < 0);
        this.set('down', value > 0);
      }
    }
  }

  set(name, down) {
    if (this.held.has(name) === down) return;
    if (down) this.held.add(name);
    else this.held.delete(name);
    this.onButton(name, down);
  }

  /** Release everything, so a lost device cannot leave a button stuck. */
  close() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* already gone */ }
    }
    this.fd = null;
    this.retryAt = Date.now() + 1000;
    this.axes = { lx: 0, ly: 0, rx: 0, ry: 0 };
    for (const name of [...this.held]) this.set(name, false);
  }
}

module.exports = { Gamepad, findGamepad };
