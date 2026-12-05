#!/usr/bin/python3
"""X11 fallback for desktops with GStreamer but without ffmpeg and xdotool (e.g. CentOS GNOME)."""
import ctypes
import importlib.util
import os
import signal
import sys
import threading
import time

spec = importlib.util.spec_from_file_location("stillfail_linux_portal", os.path.join(os.path.dirname(__file__), "linux-portal.py"))
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
GLib, Gst = core.GLib, core.Gst

MAX_SPARE_KEYS = 32
# Heuristic guards against asynchronous X11 MappingNotify handling: a target client stalled longer than
# REUSE_COOLDOWN_S (only hit once all spares are full) or RESTORE_IDLE_MS could still read a newer mapping.
REUSE_COOLDOWN_S = 0.3
RESTORE_IDLE_MS = 1000


def function(library, name, result, args):
    call = getattr(library, name)
    call.restype, call.argtypes = result, args
    return call


class X11Input:
    def __init__(self, now=time.monotonic):
        self.x = ctypes.CDLL("libX11.so.6")
        self.xtest = ctypes.CDLL("libXtst.so.6")
        pointer, integer, uint, ulong = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong
        function(self.x, "XInitThreads", integer, [])()
        self.open = function(self.x, "XOpenDisplay", pointer, [ctypes.c_char_p])
        self.close_display = function(self.x, "XCloseDisplay", integer, [pointer])
        self.flush = function(self.x, "XFlush", integer, [pointer])
        self.sync = function(self.x, "XSync", integer, [pointer, integer])
        screen = function(self.x, "XDefaultScreen", integer, [pointer])
        width = function(self.x, "XDisplayWidth", integer, [pointer, integer])
        height = function(self.x, "XDisplayHeight", integer, [pointer, integer])
        self.display_keycodes = function(self.x, "XDisplayKeycodes", integer, [pointer, ctypes.POINTER(integer), ctypes.POINTER(integer)])
        self.get_mapping = function(self.x, "XGetKeyboardMapping", ctypes.POINTER(ulong), [pointer, ctypes.c_ubyte, integer, ctypes.POINTER(integer)])
        self.change_mapping = function(self.x, "XChangeKeyboardMapping", integer, [pointer, integer, integer, ctypes.POINTER(ulong), integer])
        self.free = function(self.x, "XFree", integer, [pointer])
        self.motion = function(self.xtest, "XTestFakeMotionEvent", integer, [pointer, integer, integer, integer, ulong])
        self.button = function(self.xtest, "XTestFakeButtonEvent", integer, [pointer, uint, integer, ulong])
        self.key = function(self.xtest, "XTestFakeKeyEvent", integer, [pointer, uint, integer, ulong])
        self.display = self.open(None)
        if not self.display:
            raise RuntimeError("cannot open the station user's X11 display")
        display_screen = screen(self.display)
        self.size = (width(self.display, display_screen), height(self.display, display_screen))
        if min(self.size) < 2 or max(self.size) > 16384:
            self.close_display(self.display)
            self.display = None
            raise RuntimeError("invalid X11 display size")
        self._init_state(now)

    def _init_state(self, now=time.monotonic):
        self.now = now
        self.keys, self.buttons = set(), set()
        self.wheel = {"x": 0.0, "y": 0.0}
        # Keep a pool of unused keycodes mapped across a text burst instead of overwriting one keycode every 40 ms:
        # X11 clients refresh their keymap asynchronously on MappingNotify, so reusing or clearing a keycode while
        # an earlier KeyPress is still queued makes them translate the earlier press with the new (or empty) keysym.
        self.spares = []
        self.mapped, self.mapped_rows, self.keysym_to_code = {}, {}, {}
        self.released_at = {}
        self.text_pressed = None

    def point(self, event):
        x = int(min(1.0, max(0.0, float(event.get("x", 0)))) * (self.size[0] - 1))
        y = int(min(1.0, max(0.0, float(event.get("y", 0)))) * (self.size[1] - 1))
        self.motion(self.display, -1, x, y, 0)

    def event(self, event):
        kind = event.get("t")
        if kind in ("pointer", "wheel"):
            self.point(event)
        if kind == "pointer":
            buttons = int(event.get("buttons", 0))
            for bit, code in ((1, 1), (2, 3), (4, 2)):
                down = bool(buttons & bit)
                if down != (code in self.buttons):
                    self.button(self.display, code, int(down), 0)
                    self.buttons.add(code) if down else self.buttons.discard(code)
        elif kind == "wheel":
            for axis in ("x", "y"):
                self.wheel[axis] += float(event.get("d" + axis, 0)) / 100
                whole = int(self.wheel[axis])
                count = min(20, abs(whole))
                self.wheel[axis] -= (1 if whole > 0 else -1) * count
                code = (5 if whole > 0 else 4) if axis == "y" else (7 if whole > 0 else 6)
                for _ in range(count):
                    self.button(self.display, code, 1, 0)
                    self.button(self.display, code, 0, 0)
        elif kind == "key":
            keycode = event.get("keycode")
            if isinstance(keycode, int) and 0 < keycode <= 247:
                code, down = keycode + 8, event.get("kind") == "down"
                self.key(self.display, code, int(down), 0)
                self.keys.add(code) if down else self.keys.discard(code)
        self.flush(self.display)

    def _scan_spares(self):
        first, last, per = ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
        self.display_keycodes(self.display, ctypes.byref(first), ctypes.byref(last))
        mapping = self.get_mapping(self.display, first.value, last.value - first.value + 1, ctypes.byref(per))
        if not mapping or per.value <= 0:
            if mapping:
                self.free(mapping)
            raise RuntimeError("cannot inspect the X11 keyboard map")
        spares = [slot for slot in self.mapped if slot not in self.keys]
        seen = set(spares)
        try:
            for code in range(last.value, first.value - 1, -1):
                if len(spares) >= MAX_SPARE_KEYS:
                    break
                if code in seen or code in self.keys:
                    continue
                current = [mapping[(code - first.value) * per.value + index] for index in range(per.value)]
                if not any(current):
                    spares.append(code)
                    seen.add(code)
        finally:
            self.free(mapping)
        self.spares = spares

    def reserve_keys(self):
        if not self.spares:
            self._scan_spares()
        if not self.spares:
            raise RuntimeError("the X11 keyboard has no spare key for text")

    def _read_row(self, code):
        per = ctypes.c_int()
        mapping = self.get_mapping(self.display, code, 1, ctypes.byref(per))
        if not mapping or per.value <= 0:
            if mapping:
                self.free(mapping)
            return None
        try:
            return [int(mapping[index]) for index in range(per.value)]
        finally:
            self.free(mapping)

    def _matches_slot(self, row, code):
        expected = self.mapped_rows.get(code)
        return row is not None and expected is not None and row == expected

    def _drop_slot(self, code):
        prev = self.mapped.pop(code, None)
        self.mapped_rows.pop(code, None)
        if prev is not None and self.keysym_to_code.get(prev) == code:
            del self.keysym_to_code[prev]
        if code in self.spares:
            self.spares.remove(code)

    def text_press(self, keysym):
        if self.text_pressed is not None:
            self.text_release()
        self.reserve_keys()
        code = self.keysym_to_code.get(keysym)
        reused = False
        if code is not None and code not in self.keys:
            if self._matches_slot(self._read_row(code), code):
                reused = True
            else:
                self._drop_slot(code)
        if not reused:
            rescanned = False
            while True:
                candidates = [slot for slot in self.spares if slot not in self.mapped and slot not in self.keys]
                if candidates:
                    code = min(candidates, key=lambda slot: self.released_at.get(slot, float("-inf")))
                    evict = None
                else:
                    evictable = [slot for slot in self.mapped if slot not in self.keys]
                    if not evictable:
                        if not rescanned:
                            rescanned = True
                            self._scan_spares()
                            continue
                        raise RuntimeError("the X11 keyboard has no spare key for text")
                    code = min(evictable, key=lambda slot: self.released_at.get(slot, float("-inf")))
                    evict = self.mapped[code]
                row = self._read_row(code)
                still_ours = (row is not None and not any(row)) if evict is None else self._matches_slot(row, code)
                if not still_ours:
                    self._drop_slot(code)
                    if not self.spares and not rescanned:
                        rescanned = True
                        self._scan_spares()
                    continue
                released = self.released_at.get(code)
                if released is not None:
                    wait_s = REUSE_COOLDOWN_S - (self.now() - released)
                    if wait_s > 0:
                        return max(1, int(wait_s * 1000) + 1)
                if evict is not None:
                    if self.keysym_to_code.get(evict) == code:
                        del self.keysym_to_code[evict]
                    self.mapped.pop(code, None)
                    self.mapped_rows.pop(code, None)
                replacement = (ctypes.c_ulong * len(row))(keysym, *([0] * (len(row) - 1)))
                self.change_mapping(self.display, code, len(replacement), replacement, 1)
                self.sync(self.display, 0)
                # Read back the server-normalized row (XKB replicates groups/columns) so later ownership checks match.
                self.mapped[code] = keysym
                self.mapped_rows[code] = self._read_row(code) or [int(sym) for sym in replacement]
                self.keysym_to_code[keysym] = code
                break
        self.key(self.display, code, 1, 0)
        self.text_pressed = code
        self.flush(self.display)
        return 0

    def text_release(self):
        if self.text_pressed is not None:
            code = self.text_pressed
            self.key(self.display, code, 0, 0)
            self.text_pressed = None
            self.released_at[code] = self.now()
            self.flush(self.display)

    def restore_keys(self):
        if self.display and self.mapped:
            restored = False
            for code in list(self.mapped):
                row = self._read_row(code)
                if self._matches_slot(row, code):
                    zeros = (ctypes.c_ulong * len(row))()
                    self.change_mapping(self.display, code, len(row), zeros, 1)
                    restored = True
            if restored:
                self.sync(self.display, 0)
        self.mapped.clear()
        self.mapped_rows.clear()
        self.keysym_to_code.clear()
        self.spares = []

    def close(self):
        if not self.display:
            return
        self.text_release()
        self.restore_keys()
        for key in self.keys:
            self.key(self.display, key, 0, 0)
        for button in self.buttons:
            self.button(self.display, button, 0, 0)
        self.sync(self.display, 0)
        self.close_display(self.display)
        self.display = None


class X11(core.Portal):
    def __init__(self):
        super().__init__(session_bus=False)
        self.device = None
        self.restore_timer = None

    def prepare(self):
        self.device = X11Input()
        self.logical = self.device.size
        signal.signal(signal.SIGTERM, lambda *_args: GLib.idle_add(self.stop))
        core.status("ready", width=self.logical[0], height=self.logical[1])

    def capture_source(self):
        return "ximagesrc name=source use-damage=false show-pointer=true"

    def configure_source(self, _source):
        pass

    def deliver_input(self, event):
        if self.started:
            self.device.event(event)

    def cancel_restore(self):
        if self.restore_timer is not None:
            GLib.source_remove(self.restore_timer)
            self.restore_timer = None

    def schedule_restore(self):
        self.cancel_restore()
        self.restore_timer = GLib.timeout_add(RESTORE_IDLE_MS, self.restore_idle)

    def restore_idle(self):
        self.restore_timer = None
        if not self.typing and self.pipeline and self.device and self.device.text_pressed is None:
            self.device.restore_keys()
        return False

    def type_text(self, value):
        self.cancel_restore()
        self.type_character(value, 0)

    def type_character(self, text, index, pressed=False):
        if not self.pipeline:
            self.typing = False
            return False
        if pressed:
            self.device.text_release()
            GLib.timeout_add(20, self.type_character, text, index + 1)
            return False
        if index >= len(text):
            self.typing = False
            self.schedule_restore()
            self.drain_input()
            return False
        char = text[index]
        codepoint = ord(char)
        keysym = {"\n": 0xff0d, "\r": 0xff0d, "\t": 0xff09}.get(char, codepoint if codepoint < 256 else 0x01000000 | codepoint)
        try:
            wait_ms = self.device.text_press(keysym)
        except Exception as error:
            self.device.text_release()
            self.typing = False
            sys.stderr.write("x11 text input failed: %s\n" % error)
            self.schedule_restore()
            self.drain_input()
            return False
        if wait_ms:
            GLib.timeout_add(wait_ms, self.type_character, text, index)
            return False
        GLib.timeout_add(20, self.type_character, text, index, True)
        return False

    def stop(self):
        self.cancel_restore()
        return super().stop()

    def close(self):
        self.stop()
        if self.device:
            self.device.close()


def main():
    Gst.init(None)
    for element in ("ximagesrc", "queue", "identity", "videoconvert", "videoscale", "jpegenc", "appsink"):
        if not Gst.ElementFactory.find(element):
            raise RuntimeError("missing GStreamer component: " + element)
    desktop = X11()
    try:
        desktop.prepare()
        threading.Thread(target=desktop.commands, daemon=True).start()
        desktop.loop.run()
    finally:
        desktop.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        core.status("error", message=str(error))
        sys.exit(1)
