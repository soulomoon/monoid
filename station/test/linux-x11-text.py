#!/usr/bin/python3
"""Deterministic regression checks for X11 fallback text typing and spare-keycode lifecycle."""
import ctypes
import importlib.util
import io
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch


def load_linux_x11():
    # Allow running these unit tests even on hosts without PyGObject installed; CI's x11 job has real gi.
    if "gi" not in sys.modules:
        try:
            import gi  # noqa: F401
        except ImportError:
            gi_mod = types.ModuleType("gi")
            gi_mod.require_version = lambda *_args: None
            repo_mod = types.ModuleType("gi.repository")
            repo_mod.Gio = types.SimpleNamespace(
                BusType=types.SimpleNamespace(SESSION=0),
                DBusSignalFlags=types.SimpleNamespace(NONE=0),
                DBusCallFlags=types.SimpleNamespace(NONE=0),
            )
            repo_mod.GLib = types.SimpleNamespace(
                MainLoop=lambda: types.SimpleNamespace(run=lambda: None, quit=lambda: None),
                idle_add=lambda fn, *args: fn(*args),
                timeout_add=lambda _ms, _fn, *_args: 0,
                source_remove=lambda _tid: True,
                Error=Exception,
            )
            repo_mod.Gst = types.SimpleNamespace(
                State=types.SimpleNamespace(NULL=0, PLAYING=1),
                FlowReturn=types.SimpleNamespace(OK=0, ERROR=-1, EOS=-2),
                MessageType=types.SimpleNamespace(ERROR=1, EOS=2),
            )
            gi_mod.repository = repo_mod
            sys.modules["gi"] = gi_mod
            sys.modules["gi.repository"] = repo_mod
    path = Path(__file__).resolve().parents[1] / "assets/screens/linux-x11.py"
    spec = importlib.util.spec_from_file_location("linux_x11_text_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


x11 = load_linux_x11()


class FakeClock:
    def __init__(self):
        self.t = 10.0
        self.next_id = 1
        self.timers = {}

    def now(self):
        return self.t

    def timeout_add(self, ms, fn, *args):
        tid = self.next_id
        self.next_id += 1
        self.timers[tid] = (self.t + ms / 1000.0, fn, args)
        return tid

    def source_remove(self, tid):
        self.timers.pop(tid, None)
        return True

    def step(self):
        if not self.timers:
            return False
        tid, (due, fn, args) = min(self.timers.items(), key=lambda item: (item[1][0], item[0]))
        del self.timers[tid]
        if due > self.t:
            self.t = due
        fn(*args)
        return True

    def run_until(self, predicate, limit=500):
        for _ in range(limit):
            if predicate():
                return
            if not self.step():
                break
        raise AssertionError("predicate did not become true")


class FakeX11Server:
    def __init__(self, spares, clock, per_keycode=4, xkb_normalize=False):
        self.first = 8
        self.last = 255
        self.per = per_keycode
        self.clock = clock
        self.xkb_normalize = xkb_normalize
        self.spares = set(spares)
        self.keymap = {
            code: ([0] * per_keycode if code in self.spares else [0x0061, *([0] * (per_keycode - 1))])
            for code in range(self.first, self.last + 1)
        }
        self.initial = {code: list(row) for code, row in self.keymap.items()}
        self.mapping_changes = []  # (time, code, new_row)
        self.key_events = []  # (time, code, down)
        self.closed = False
        self._bufs = []

    def make_input(self):
        device = object.__new__(x11.X11Input)
        device.display = 1
        device.size = (800, 600)
        device._init_state(self.clock.now)

        def display_keycodes(_disp, first_ptr, last_ptr):
            first_ptr._obj.value = self.first
            last_ptr._obj.value = self.last
            return 1

        def get_mapping(_disp, first_code, count, per_ptr):
            per_ptr._obj.value = self.per
            flat = []
            for code in range(first_code, first_code + count):
                flat.extend(self.keymap[code])
            arr = (ctypes.c_ulong * len(flat))(*flat)
            self._bufs.append(arr)
            return arr

        def change_mapping(_disp, first_code, per_code, syms, count):
            assert count == 1 and per_code == self.per
            row = [int(syms[i]) for i in range(per_code)]
            if self.xkb_normalize and any(row) and len(row) >= 3 and row[2] == 0:
                row[2] = row[0]  # Model XKB group replication seen on Xvfb (e.g. [sym, 0, sym, 0]).
            self.keymap[first_code] = row
            self.mapping_changes.append((self.clock.now(), first_code, row))
            return 0

        def fake_key(_disp, code, down, _delay):
            self.key_events.append((self.clock.now(), int(code), int(down)))
            return 1

        def close_display(_disp):
            self.closed = True
            return 0

        device.display_keycodes = display_keycodes
        device.get_mapping = get_mapping
        device.change_mapping = change_mapping
        device.free = lambda _ptr: 0
        device.sync = lambda _disp, _discard: 1
        device.flush = lambda _disp: 1
        device.key = fake_key
        device.button = lambda *_args: 1
        device.motion = lambda *_args: 1
        device.close_display = close_display
        return device

    def decode_presses_now(self):
        """Translate every recorded KeyPress using the CURRENT server keymap (models a delayed X11 client)."""
        return [self.keymap[code][0] for _t, code, down in self.key_events if down == 1]


class FakePipeline:
    def set_state(self, _state):
        return 0


class X11TextTests(unittest.TestCase):
    def make_view(self, spares, clock, xkb_normalize=True):
        server = FakeX11Server(spares, clock, xkb_normalize=xkb_normalize)
        view = x11.X11()
        view.device = server.make_input()
        view.pipeline = FakePipeline()
        view.started = True
        return view, server

    def test_distinct_unicode_chars_use_distinct_spares_and_survive_delayed_client(self):
        clock = FakeClock()
        view, server = self.make_view([248, 230, 222, 219], clock)
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove):
            view.typing = True
            view.type_text("你好")
            clock.run_until(lambda: not view.typing)

            # A client stalled across the whole burst queries the server keymap only at the end.
            self.assertEqual(server.decode_presses_now(), [0x01000000 | ord("你"), 0x01000000 | ord("好")])
            pressed_codes = [code for _t, code, down in server.key_events if down == 1]
            self.assertEqual(len(set(pressed_codes)), 2)

            # After the idle timeout, all modified spares are restored to all-zeros.
            clock.run_until(lambda: not clock.timers)
            self.assertEqual(server.keymap, server.initial)

    def test_repeated_characters_reuse_mapped_keycode_without_remapping(self):
        clock = FakeClock()
        view, server = self.make_view([248, 230, 222], clock)
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove):
            view.typing = True
            view.type_text("你你好你")
            clock.run_until(lambda: not view.typing)

            self.assertEqual(len(server.mapping_changes), 2)
            self.assertEqual(
                server.decode_presses_now(),
                [0x01000000 | ord(ch) for ch in "你你好你"],
            )

    def test_exhausted_pool_enforces_reuse_cooldown_before_eviction(self):
        for spares in ([248, 230], [248]):
            with self.subTest(spares=spares):
                clock = FakeClock()
                view, server = self.make_view(spares, clock)
                with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
                     patch.object(x11.GLib, "source_remove", clock.source_remove):
                    view.typing = True
                    view.type_text("你好世界")
                    clock.run_until(lambda: not view.typing)

                    # Verify every keycode remapping waited at least REUSE_COOLDOWN_S after its previous release.
                    last_release = {}
                    events = sorted(
                        [(t, 0, code, down) for t, code, down in server.key_events] +
                        [(t, 1, code, row) for t, code, row in server.mapping_changes],
                        key=lambda item: (item[0], item[1]),
                    )
                    for t, kind, code, payload in events:
                        if kind == 0 and payload == 0:
                            last_release[code] = t
                        elif kind == 1 and any(payload) and code in last_release:
                            self.assertGreaterEqual(t - last_release[code], x11.REUSE_COOLDOWN_S)

                    self.assertEqual(len([1 for _t, _c, d in server.key_events if d == 1]), 4)
                    clock.run_until(lambda: not clock.timers)
                    self.assertEqual(server.keymap, server.initial)

    def test_back_to_back_text_cancels_pending_idle_restore(self):
        clock = FakeClock()
        view, server = self.make_view([248, 230, 222], clock)
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove):
            view.typing = True
            view.type_text("你")
            clock.run_until(lambda: not view.typing)
            self.assertIsNotNone(view.restore_timer)

            clock.t += 0.5
            view.typing = True
            view.type_text("好")
            clock.run_until(lambda: not view.typing)

            self.assertEqual(server.decode_presses_now(), [0x01000000 | ord("你"), 0x01000000 | ord("好")])
            clock.run_until(lambda: not clock.timers)
            self.assertEqual(server.keymap, server.initial)

    def test_close_mid_typing_releases_held_key_and_restores_all_spares(self):
        clock = FakeClock()
        view, server = self.make_view([248, 230], clock)
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove):
            view.typing = True
            view.type_text("你好")
            # At this point "你" is pressed and awaiting its 20 ms release timer.
            self.assertEqual(view.device.text_pressed, 248)
            view.close()
            self.assertTrue(server.closed)
            self.assertEqual(server.keymap, server.initial)
            self.assertEqual([(c, d) for _t, c, d in server.key_events], [(248, 1), (248, 0)])

    def test_no_spare_keys_raises(self):
        clock = FakeClock()
        view, _server = self.make_view([], clock)
        with self.assertRaisesRegex(RuntimeError, "no spare key for text"):
            view.device.text_press(0x01004f60)

    def test_zero_spares_logs_error_without_ending_stream_and_unblocks_input(self):
        clock = FakeClock()
        view, server = self.make_view([], clock)
        stderr = io.StringIO()
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove), \
             patch.object(x11.core, "status") as status, \
             patch.object(x11.sys, "stderr", stderr):
            view.input({"t": "text", "text": "你"})
            view.input({"t": "key", "keycode": 30, "kind": "down"})
            clock.run_until(lambda: not view.typing and len(server.key_events) == 1)

            status.assert_not_called()
            self.assertIn("no spare key", stderr.getvalue())
            self.assertEqual([(c, d) for _t, c, d in server.key_events], [(38, 1)])

    def test_external_keymap_change_is_preserved_on_reuse_and_restore(self):
        clock = FakeClock()
        view, server = self.make_view([248, 230, 222], clock)
        external = [0xffbe, 0, 0, 0]
        with patch.object(x11.GLib, "timeout_add", clock.timeout_add), \
             patch.object(x11.GLib, "source_remove", clock.source_remove):
            view.typing = True
            view.type_text("你好")
            clock.run_until(lambda: not view.typing)
            self.assertEqual(server.keymap[248][0], 0x01004f60)
            self.assertEqual(server.keymap[230][0], 0x0100597d)

            # External client (e.g. setxkbmap) reassigns keycode 248 during the idle window while 230 stays ours.
            server.keymap[248] = list(external)
            view.typing = True
            view.type_text("你")
            clock.run_until(lambda: not view.typing)

            # Reuse check detected the mismatch, moved "你" to 222, kept 230 tracked, and left 248 intact.
            self.assertEqual(server.keymap[248], external)
            self.assertEqual(server.keymap[230][0], 0x0100597d)
            self.assertEqual(server.keymap[222][0], 0x01004f60)
            pressed = [code for _t, code, down in server.key_events if down == 1]
            self.assertEqual(pressed, [248, 230, 222])

            # Idle restore clears BOTH 230 and 222 back to zeros without touching 248.
            clock.run_until(lambda: not clock.timers)
            self.assertEqual(server.keymap[230], [0, 0, 0, 0])
            self.assertEqual(server.keymap[222], [0, 0, 0, 0])
            self.assertEqual(server.keymap[248], external)

            # Also verify restore_keys skips a slot overwritten right before idle restore fires.
            external2 = [0xffbf, 0, 0, 0]
            view.typing = True
            view.type_text("好")
            clock.run_until(lambda: not view.typing)
            server.keymap[230] = list(external2)
            clock.run_until(lambda: not clock.timers)
            self.assertEqual(server.keymap[230], external2)


if __name__ == "__main__":
    unittest.main()
