# TrimUI Brick Pro build

Runs the desktop version of SP Architect on the Brick Pro (TG4040), from the
stock firmware's Apps menu. No custom firmware, chroot or root change is needed.

**Status:** tested with the real arm64 package under emulation and with simulated
gamepad input on a PC. Not yet confirmed on a physical Brick Pro; screen, button
and audio details come from community documentation of the device.

## Install

1. Unpack `SP-Architect-TrimUI-Brick-Pro-<version>.zip` at the root of the SD
   card. This gives `Apps/SPArchitect/launch.sh`.
2. Restart the handheld: the stock menu only looks for new apps when it starts.
3. Open **Apps > SP Architect**. The first start is slower, because it prepares
   a 512 MB swap file on the internal storage.

On NextUI, copy the folder to `Tools/tg5040/SP Architect.pak/` instead (untested).

Exports that are not sent to a chosen folder land in `SP-Architect/` on the card.

## Controls

| Control | Action |
| --- | --- |
| Left stick / right stick | Pointer / scroll |
| A | Click; hold and move to drag |
| B | Escape; cancels a drag |
| X | Right click |
| Y | On-screen keyboard (also opens on a text field) |
| D-pad, Start, Select | Arrow keys, Enter, Tab |
| L1 / R1 | Undo / stop all sound |
| L2 / R2 | Magnifier / interface size (100, 125, 150 %) |
| Menu | Controls page |
| Select + Start for one second | Quit |

To remap buttons, put a `controls.json` next to `launch.sh`, with evdev codes as
keys: `{"304": "a", "305": "b"}` swaps A and B.

## Known limitations

- **SP-404 MK2 USB link:** the app needs a `/dev/ttyACM*` port, so the kernel must
  have the `cdc_acm` driver. The original Brick's kernel is reported not to have
  it. `log.txt` says `cdc_acm: yes` or `no` for yours. Without it, use the MK2's
  SD card and the card import/export.
- **MIDI** (SP-555 panel) is not available.
- **Dragging a sample out** to another application makes no sense here.
- 1 GB of RAM: very large sets are slower than on a computer and can run out of
  memory. Save often. An empty file named `noswap` disables the swap file.

## If it does not start

`Apps/SPArchitect/log.txt` has the firmware details and the error. The app's own
crash log is `/mnt/UDISK/sp-architect/profile/crash-diagnostics.log`.

To uninstall, delete `Apps/SPArchitect` and `/mnt/UDISK/sp-architect`.

## Build

```sh
npm run build
bash HARNESSES/trimui/package-trimui.sh
```

## How it works

The firmware has no X server, Wayland or KMS. Electron runs on Chromium's
headless platform and renders offscreen; `desktop/trimui/` copies the frames to
`/dev/fb0`, reads the gamepad from evdev, and draws the pointer, keyboard, file
picker and message boxes itself. `SPA_TRIMUI=1` turns it on; the macOS, Windows
and Linux builds are not affected.

`test-shell.cjs` runs the real app on a PC with a file as framebuffer and a FIFO
as gamepad:

```sh
ELECTRON=/path/to/x64/electron node HARNESSES/trimui/test-shell.cjs [shots-dir]
```
