// Merges the app page, the shell overlay (dialogs, on-screen keyboard) and the
// pointer into one BGRA frame, and sends only the rows that changed.

// Rows of the arrow pointer: '#' = white, '.' = black outline.
const ARROW = [
  '.',
  '..',
  '.#.',
  '.##.',
  '.###.',
  '.####.',
  '.#####.',
  '.######.',
  '.#######.',
  '.########.',
  '.#########.',
  '.######.....',
  '.###.##.',
  '.##. .##.',
  '.#.  .##.',
  '..    .##.',
  '.     .##.',
  '       ..',
];
const ARROW_SCALE = 2;
const CURSOR_H = ARROW.length * ARROW_SCALE;
const WHITE = 0xffffffff;
const BLACK = 0xff000000;

class Compositor {
  constructor(fb, keyboardHeight) {
    this.fb = fb;
    this.w = fb.width;
    this.h = fb.height;
    this.keyboardHeight = keyboardHeight;
    this.page = new Uint32Array(this.w * this.h).fill(0xff121316);
    this.overlay = new Uint32Array(this.w * this.h).fill(0xff121316);
    this.out = new Uint32Array(this.w * this.h);
    this.outBytes = Buffer.from(this.out.buffer);
    this.mode = 'page'; // page | keyboard | dialog
    this.keyboardTop = false;
    this.loupe = false;
    this.pointer = { x: this.w >> 1, y: this.h >> 1, visible: true };
    this.top = 0;
    this.bottom = this.h;
  }

  /** Store a full-size BGRA frame of one layer. */
  update(layer, bitmap, dirty) {
    if (bitmap.length !== this.w * this.h * 4) return;
    Buffer.from(this[layer].buffer).set(bitmap);
    if (layer === 'overlay' && this.mode === 'page') return;
    if (layer === 'page' && this.mode === 'dialog') return;
    if (this.loupe || layer === 'overlay') this.damage(0, this.h);
    else this.damage(dirty.y, dirty.y + dirty.height);
  }

  damage(top, bottom) {
    this.top = Math.max(0, Math.min(this.top, Math.floor(top)));
    this.bottom = Math.min(this.h, Math.max(this.bottom, Math.ceil(bottom)));
  }

  setMode(mode) {
    this.mode = mode;
    this.damage(0, this.h);
  }

  setLoupe(on) {
    this.loupe = on;
    this.damage(0, this.h);
  }

  movePointer(x, y) {
    const p = this.pointer;
    p.x = Math.max(0, Math.min(this.w - 1, x));
    if (this.zoomed()) {
      p.y = Math.max(0, Math.min(this.h - 1, y));
      this.damage(0, this.h);
      return;
    }
    this.damage(p.y, p.y + CURSOR_H);
    p.y = Math.max(0, Math.min(this.h - 1, y));
    this.damage(p.y, p.y + CURSOR_H);
  }

  zoomed() {
    return this.loupe && this.mode === 'page';
  }

  /** First row of the on-screen keyboard strip. */
  stripTop() {
    return this.keyboardTop ? 0 : this.h - this.keyboardHeight;
  }

  overStrip() {
    const y = this.pointer.y - this.stripTop();
    return this.mode === 'keyboard' && y >= 0 && y < this.keyboardHeight;
  }

  flush() {
    if (this.top >= this.bottom) return;
    const { w, h, out } = this;
    const { top, bottom } = this;
    this.top = h;
    this.bottom = 0;
    let px = Math.round(this.pointer.x);
    let py = Math.round(this.pointer.y);

    if (this.zoomed()) {
      // The view slides with the pointer, so every corner stays reachable.
      const sx = px >> 1;
      const sy = py >> 1;
      for (let y = top; y < bottom; y += 1) {
        const at = y * w;
        if ((y & 1) && y > top) {
          out.copyWithin(at, at - w, at);
          continue;
        }
        let from = (sy + (y >> 1)) * w + sx;
        for (let x = 0; x < w; x += 2) {
          const c = this.page[from++];
          out[at + x] = c;
          out[at + x + 1] = c;
        }
      }
      px = (px - sx) * 2;
      py = (py - sy) * 2;
    } else {
      const base = this.mode === 'dialog' ? this.overlay : this.page;
      out.set(base.subarray(top * w, bottom * w), top * w);
      if (this.mode === 'keyboard') {
        const strip = this.stripTop();
        const from = Math.max(top, strip);
        const to = Math.min(bottom, strip + this.keyboardHeight);
        const shift = h - this.keyboardHeight - strip; // the page draws it at the bottom
        if (from < to) out.set(this.overlay.subarray((from + shift) * w, (to + shift) * w), from * w);
      }
    }
    if (this.pointer.visible) this.drawPointer(px, py, top, bottom);
    this.fb.writeRows(this.outBytes, top, bottom);
  }

  drawPointer(px, py, top, bottom) {
    for (let r = 0; r < CURSOR_H; r += 1) {
      const y = py + r;
      if (y < top || y >= bottom) continue;
      const row = ARROW[(r / ARROW_SCALE) | 0];
      for (let c = 0; c < row.length * ARROW_SCALE; c += 1) {
        const x = px + c;
        const dot = row[(c / ARROW_SCALE) | 0];
        if (x >= this.w || dot === ' ') continue;
        this.out[y * this.w + x] = dot === '#' ? WHITE : BLACK;
      }
    }
  }
}

module.exports = { Compositor };
