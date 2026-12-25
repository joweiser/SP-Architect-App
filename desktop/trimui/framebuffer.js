// Linux framebuffer output. The TrimUI firmware has no X server, Wayland or
// KMS: the only way to the panel is /dev/fb0 (1024x768, 32 bpp, BGRA).
const fs = require('fs');

const sysfs = (name) => {
  try { return fs.readFileSync(`/sys/class/graphics/fb0/${name}`, 'utf8').trim(); } catch { return ''; }
};

class Framebuffer {
  /** `device` other than /dev/fb0 is a plain file, used by the tests. */
  constructor(device, width, height) {
    this.device = device;
    this.width = width;
    this.height = height;
    this.stride = width * 4;
    this.offset = 0;
    this.real = device.startsWith('/dev/fb');
    if (this.real) {
      const bpp = Number(sysfs('bits_per_pixel'));
      if (bpp && bpp !== 32) throw new Error(`Unsupported framebuffer depth: ${bpp} bpp`);
      this.stride = Number(sysfs('stride')) || this.stride;
      if (this.stride < width * 4) {
        throw new Error(`Unsupported framebuffer: stride ${this.stride} is too small for ${width} px`);
      }
    }
    this.fd = fs.openSync(device, this.real ? 'r+' : 'w+');
    this.syncPan();
  }

  /** The stock UI flips pages, so the visible one is rarely the first. */
  syncPan() {
    if (!this.real) return false;
    const y = Number(sysfs('pan').split(',')[1]) || 0;
    const offset = y * this.stride;
    const moved = offset !== this.offset;
    this.offset = offset;
    return moved;
  }

  /** Copy whole rows [top, bottom) of a tightly packed BGRA buffer. */
  writeRows(pixels, top, bottom) {
    const row = this.width * 4;
    if (this.stride === row) {
      this.writeAll(pixels, top * row, (bottom - top) * row, this.offset + top * row);
      return;
    }
    for (let y = top; y < bottom; y += 1) {
      this.writeAll(pixels, y * row, row, this.offset + y * this.stride);
    }
  }

  writeAll(pixels, from, length, position) {
    let done = 0;
    while (done < length) {
      const n = fs.writeSync(this.fd, pixels, from + done, length - done, position + done);
      if (n <= 0) return;
      done += n;
    }
  }

  close() {
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}

module.exports = { Framebuffer };
