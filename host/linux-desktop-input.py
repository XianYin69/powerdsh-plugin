#!/usr/bin/env python3
"""PowerDSH Linux desktop *input* driver (KDE Wayland via KWin EIS + libei).

Kept in its own file so a read-only call (probe/windows/a11y/screenshot) never
loads libei or opens an EIS connection. One JSON request per stdin line:

  {"op":"pointer","x":..,"y":..}
  {"op":"click","x":..,"y":..,"button":"left","count":1,"modifiers":["ctrl"]}
  {"op":"scroll","x":..,"y":..,"dy":-3}          # wheel notches
  {"op":"key","keys":"ctrl+s"}                   # chord or single key
  {"op":"type","text":"hello"}                   # ASCII via evdev, others via clipboard
  {"op":"drag","from":[x,y],"to":[x,y]}
  {"op":"activate","id":"{...}"}                 # KWin window internalId
  {"op":"close","id":"{...}"}
  {"op":"minimize","id":"{...}"}
  {"op":"cursor"}                                # read pointer position

Coordinates are KWin *logical* pixels. The connection is opened per request and
closed afterwards; `steps` (list of the ops above) runs several actions on one
connection when they must share pointer state.
"""
import ctypes
import json
import os
import select
import sys
import time
import traceback

try:
    # Every SessionBus in this process (EIS, klipper, KWin scripting) must share
    # a main loop; exporting the KWin script sink on a bus that was first opened
    # without one raises "connections must be attached to a main loop".
    import dbus.mainloop.glib

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
except Exception:
    pass

# libei
CAP_POINTER = 1 << 0
CAP_ABS = 1 << 1
CAP_KEYBOARD = 1 << 2
CAP_SCROLL = 1 << 4
CAP_BUTTON = 1 << 5

EV_CONNECT, EV_DISCONNECT, EV_SEAT_ADDED = 1, 2, 3
EV_DEVICE_ADDED, EV_DEVICE_REMOVED, EV_DEVICE_PAUSED, EV_DEVICE_RESUMED = 5, 6, 7, 8

PRESSED, RELEASED = 1, 0

BTN = {"left": 0x110, "right": 0x111, "middle": 0x112}

# evdev keycodes (Linux input event codes)
KEYS = {
    "esc": 1, "escape": 1, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8,
    "8": 9, "9": 10, "0": 11, "minus": 12, "equal": 13, "backspace": 14, "tab": 15,
    "q": 16, "w": 17, "e": 18, "r": 19, "t": 20, "y": 21, "u": 22, "i": 23, "o": 24,
    "p": 25, "leftbrace": 26, "rightbrace": 27, "enter": 28, "return": 28,
    "ctrl": 29, "control": 29, "a": 30, "s": 31, "d": 32, "f": 33, "g": 34, "h": 35,
    "j": 36, "k": 37, "l": 38, "semicolon": 39, "apostrophe": 40, "grave": 41,
    "shift": 42, "backslash": 43, "z": 44, "x": 45, "c": 46, "v": 47, "b": 48,
    "n": 49, "m": 50, "comma": 51, "dot": 52, "slash": 53, "alt": 56, "space": 57,
    "capslock": 58, "f1": 59, "f2": 60, "f3": 61, "f4": 62, "f5": 63, "f6": 64,
    "f7": 65, "f8": 66, "f9": 67, "f10": 68, "numlock": 69, "scrolllock": 70,
    "f11": 87, "f12": 88, "home": 102, "up": 103, "pageup": 104, "left": 105,
    "right": 106, "end": 107, "down": 108, "pagedown": 109, "insert": 110,
    "delete": 111, "super": 125, "meta": 125, "win": 125, "menu": 127,
}
MODS = {"ctrl", "control", "shift", "alt", "super", "meta", "win"}
MOD_KEYS = {"ctrl": 29, "control": 29, "shift": 42, "alt": 56, "super": 125, "meta": 125, "win": 125}

# US QWERTY: character -> (keycode, needs_shift)
_CHAR_MAP = {}


def _build_char_map():
    rows = [
        ("`1234567890-=", "~!@#$%^&*()_+", [41, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
        ("qwertyuiop[]\\", "QWERTYUIOP{}|", [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 43]),
        ("asdfghjkl;'", 'ASDFGHJKL:"', [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]),
        ("zxcvbnm,./", "ZXCVBNM<>?", [44, 45, 46, 47, 48, 49, 50, 51, 52, 53]),
    ]
    for normal, shifted, codes in rows:
        for i, code in enumerate(codes):
            _CHAR_MAP[normal[i]] = (code, False)
            _CHAR_MAP[shifted[i]] = (code, True)
    _CHAR_MAP[" "] = (57, False)
    _CHAR_MAP["\n"] = (28, False)
    _CHAR_MAP["\t"] = (15, False)


_build_char_map()


def load_libei():
    lib = ctypes.CDLL("libei.so.1")
    P = ctypes.c_void_p
    lib.ei_new_sender.restype = P
    lib.ei_new_sender.argtypes = [P]
    lib.ei_configure_name.restype = None
    lib.ei_configure_name.argtypes = [P, ctypes.c_char_p]
    lib.ei_setup_backend_fd.restype = ctypes.c_int
    lib.ei_setup_backend_fd.argtypes = [P, ctypes.c_int]
    lib.ei_dispatch.restype = None
    lib.ei_dispatch.argtypes = [P]
    lib.ei_get_event.restype = P
    lib.ei_get_event.argtypes = [P]
    lib.ei_event_get_type.restype = ctypes.c_int
    lib.ei_event_get_type.argtypes = [P]
    lib.ei_event_unref.restype = P
    lib.ei_event_unref.argtypes = [P]
    lib.ei_unref.restype = P
    lib.ei_unref.argtypes = [P]
    lib.ei_get_fd.restype = ctypes.c_int
    lib.ei_get_fd.argtypes = [P]
    lib.ei_event_get_seat.restype = P
    lib.ei_event_get_seat.argtypes = [P]
    lib.ei_seat_has_capability.restype = ctypes.c_int
    lib.ei_seat_has_capability.argtypes = [P, ctypes.c_uint]
    lib.ei_event_get_device.restype = P
    lib.ei_event_get_device.argtypes = [P]
    lib.ei_device_has_capability.restype = ctypes.c_int
    lib.ei_device_has_capability.argtypes = [P, ctypes.c_uint]
    lib.ei_device_ref.restype = P
    lib.ei_device_ref.argtypes = [P]
    lib.ei_device_unref.restype = P
    lib.ei_device_unref.argtypes = [P]
    lib.ei_device_pointer_motion_absolute.restype = None
    lib.ei_device_pointer_motion_absolute.argtypes = [P, ctypes.c_double, ctypes.c_double]
    lib.ei_device_button_button.restype = None
    lib.ei_device_button_button.argtypes = [P, ctypes.c_uint32, ctypes.c_int]
    lib.ei_device_keyboard_key.restype = None
    lib.ei_device_keyboard_key.argtypes = [P, ctypes.c_uint32, ctypes.c_int]
    lib.ei_device_frame.restype = None
    lib.ei_device_frame.argtypes = [P, ctypes.c_uint64]
    lib.ei_device_start_emulating.restype = None
    lib.ei_device_start_emulating.argtypes = [P, ctypes.c_uint32]
    lib.ei_device_stop_emulating.restype = None
    lib.ei_device_stop_emulating.argtypes = [P]
    lib.ei_device_scroll_discrete.restype = None
    lib.ei_device_scroll_discrete.argtypes = [P, ctypes.c_int, ctypes.c_int]
    return lib


class Eis:
    def __init__(self):
        import dbus

        self.dbus = dbus
        self.lib = load_libei()
        bus = dbus.SessionBus()
        obj = bus.get_object("org.kde.KWin", "/org/kde/KWin/EIS/RemoteDesktop")
        self.iface = dbus.Interface(obj, "org.kde.KWin.EIS.RemoteDesktop")
        caps = CAP_POINTER | CAP_ABS | CAP_KEYBOARD | CAP_BUTTON | CAP_SCROLL
        result = self.iface.connectToEIS(dbus.Int32(caps))
        fd = result[0].take()
        self.cookie = int(result[1])
        self.ei = self.lib.ei_new_sender(None)
        if not self.ei:
            raise RuntimeError("ei_new_sender failed")
        self.lib.ei_configure_name(self.ei, b"powerdsh")
        rc = self.lib.ei_setup_backend_fd(self.ei, fd)
        if rc != 0:
            raise RuntimeError("ei_setup_backend_fd failed: %d" % rc)
        self.efd = self.lib.ei_get_fd(self.ei)
        self.pointer = 0
        self.keyboard = 0
        self.emulating = set()
        self.disconnected = False
        self._negotiate()

    def _dispatch(self, timeout):
        try:
            r, _, _ = select.select([self.efd], [], [], timeout)
        except Exception:
            r = []
        if r:
            self.lib.ei_dispatch(self.ei)
        while True:
            ev = self.lib.ei_get_event(self.ei)
            if not ev:
                break
            self._handle(ev)

    def _handle(self, ev):
        t = self.lib.ei_event_get_type(ev)
        if t == EV_DISCONNECT:
            self.disconnected = True
        elif t == EV_SEAT_ADDED:
            seat = self.lib.ei_event_get_seat(ev)
            caps = [c for c in (CAP_POINTER, CAP_ABS, CAP_KEYBOARD, CAP_BUTTON, CAP_SCROLL)
                    if self.lib.ei_seat_has_capability(seat, c)]
            fn = self.lib.ei_seat_bind_capabilities
            fn.restype = None
            fn(seat, *[ctypes.c_uint(c) for c in caps], ctypes.c_void_p(None))
        elif t == EV_DEVICE_ADDED:
            dev = self.lib.ei_event_get_device(ev)
            if self.lib.ei_device_has_capability(dev, CAP_ABS) and not self.pointer:
                self.pointer = self.lib.ei_device_ref(dev)
            if self.lib.ei_device_has_capability(dev, CAP_KEYBOARD) and not self.keyboard:
                self.keyboard = self.lib.ei_device_ref(dev)
        elif t == EV_DEVICE_RESUMED:
            dev = self.lib.ei_event_get_device(ev)
            if dev and dev not in self.emulating:
                self.lib.ei_device_start_emulating(dev, 0)
                self.emulating.add(dev)
        self.lib.ei_event_unref(ev)

    def _negotiate(self, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self._dispatch(0.2)
            if self.disconnected:
                raise RuntimeError("EIS disconnected during handshake")
            if self.pointer and self.keyboard:
                break
        for dev in {self.pointer, self.keyboard}:
            if dev and dev not in self.emulating:
                self.lib.ei_device_start_emulating(dev, 0)
                self.emulating.add(dev)
        if not self.pointer:
            raise RuntimeError("no pointer device from EIS")
        if not self.keyboard:
            raise RuntimeError("no keyboard device from EIS")

    def _now(self):
        return int(time.monotonic() * 1e6)

    def move(self, x, y):
        # Same-position moves are dropped by KWin; visit a neighbour first.
        if x > 0:
            self.lib.ei_device_pointer_motion_absolute(self.pointer, float(x - 1), float(y))
        else:
            self.lib.ei_device_pointer_motion_absolute(self.pointer, float(x + 1), float(y))
        self.lib.ei_device_pointer_motion_absolute(self.pointer, float(x), float(y))
        self.lib.ei_device_frame(self.pointer, self._now())
        self._dispatch(0.05)

    def button(self, code, pressed):
        self.lib.ei_device_button_button(self.pointer, code, PRESSED if pressed else RELEASED)
        self.lib.ei_device_frame(self.pointer, self._now())
        self._dispatch(0.02)

    def key(self, code, pressed):
        self.lib.ei_device_keyboard_key(self.keyboard, code, PRESSED if pressed else RELEASED)
        self.lib.ei_device_frame(self.keyboard, self._now())
        self._dispatch(0.02)

    def scroll(self, dx, dy):
        self.lib.ei_device_scroll_discrete(self.pointer, int(dx), int(dy))
        self.lib.ei_device_frame(self.pointer, self._now())
        self._dispatch(0.05)

    def close(self):
        try:
            self.lib.ei_unref(self.ei)
        except Exception:
            pass
        try:
            self.iface.disconnect(self.dbus.Int32(self.cookie))
        except Exception:
            pass


def _mod_key(name):
    name = name.lower()
    if name not in MOD_KEYS:
        raise ValueError("unknown modifier: %s" % name)
    return MOD_KEYS[name]


def _resolve_key(name):
    key = name.lower()
    if key in KEYS:
        return KEYS[key]
    if len(name) == 1 and name in _CHAR_MAP:
        return _CHAR_MAP[name][0]
    raise ValueError("unknown key: %s" % name)


def _chord_parts(keys):
    parts = [p.strip() for p in keys.replace("+", " ").split() if p.strip()]
    mods = [p for p in parts if p.lower() in MOD_KEYS]
    rest = [p for p in parts if p.lower() not in MOD_KEYS]
    if not rest:
        # A chord of only modifiers ("shift") means tapping that key.
        if len(parts) == 1:
            return [], parts
        raise ValueError("no non-modifier key in chord: %s" % keys)
    return mods, rest


def do_key(eis, keys):
    mods, rest = _chord_parts(keys)
    for m in mods:
        eis.key(_mod_key(m), True)
        time.sleep(0.01)
    for r in rest:
        code = _resolve_key(r)
        eis.key(code, True)
        time.sleep(0.01)
        eis.key(code, False)
        time.sleep(0.01)
    for m in reversed(mods):
        eis.key(_mod_key(m), False)
        time.sleep(0.01)


def do_type_ascii(eis, text):
    for ch in text:
        if ch not in _CHAR_MAP:
            raise ValueError("non-ASCII character in direct typing: %r" % ch)
        code, shift = _CHAR_MAP[ch]
        if shift:
            eis.key(42, True)
        eis.key(code, True)
        eis.key(code, False)
        if shift:
            eis.key(42, False)
        time.sleep(0.008)


def set_clipboard(text):
    """Set the KDE clipboard via klipper; returns the previous contents."""
    import dbus

    bus = dbus.SessionBus()
    if not bus.name_has_owner("org.kde.klipper"):
        raise RuntimeError("org.kde.klipper is not available")
    obj = bus.get_object("org.kde.klipper", "/klipper")
    iface = dbus.Interface(obj, "org.kde.klipper.klipper")
    try:
        previous = str(iface.getClipboardContents())
    except Exception:
        previous = None
    iface.setClipboardContents(dbus.String(text))
    return previous


# Terminals paste with Ctrl+Shift+V; everything else uses Ctrl+V.
_TERMINAL_CLASSES = frozenset({
    "alacritty", "com.gexperts.tilix", "com.mitchellh.ghostty", "foot", "footclient",
    "gnome-terminal-server", "kitty", "org.gnome.console", "org.gnome.terminal",
    "org.kde.konsole", "org.kde.yakuake", "org.wezfurlong.wezterm", "st-256color",
    "terminator", "xfce4-terminal", "konsole", "xterm",
})


def _active_window_class():
    """Active window's WM_CLASS via KWin scripting; None when it cannot be read."""
    try:
        info = kwin_window_op("active", None)
        return str(info.get("class") or "") if isinstance(info, dict) else None
    except Exception:
        return None


def _paste_chord(active_class):
    if active_class is None:
        return "ctrl+v"
    cls = active_class.lower()
    if cls in _TERMINAL_CLASSES or "term" in cls or "rxvt" in cls:
        return "ctrl+shift+v"
    return "ctrl+v"


def do_type(eis, text):
    """Type text by clipboard paste.

    Direct evdev typing looks cheaper but is wrong on a real desktop: an active
    fcitx/ibus input method composes the letters as pinyin ("hello" became
    "和酿藕" on this machine), and the layout may not be US QWERTY at all.
    Clipboard paste is the only path that reliably lands the exact text.
    """
    if not text:
        return
    prev = set_clipboard(text)
    try:
        time.sleep(0.05)
        do_key(eis, _paste_chord(_active_window_class()))
        time.sleep(0.15)
    finally:
        if prev is not None:
            try:
                set_clipboard(prev)
            except Exception:
                pass


def atspi_action(req):
    """Invoke a control's AT-SPI action directly — no physical input.

    This is the "script-first" path: the action reaches the *application* as a
    D-Bus event, so the user's pointer/keyboard are untouched (unlike EIS ops,
    which move the real mouse). It still changes app state, so the Node layer
    gates it behind confirm:true like every other write op.

    Request: {"op":"atspi","app":"edge","role":"push button","name":"Save",
              "action":"doDefault"}
      app    — substring of the top-level application name (required)
      role   — substring match on the node's role name (optional)
      name   — substring match on the node's accessible name (optional)
      action — action name to invoke; defaults to "doDefault"
    Returns the matched node info; no match -> ok:false.
    """
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi

    app_needle = str(req.get("app") or "").lower()
    if not app_needle:
        return {"ok": False, "error": "atspi action needs app（应用名子串）"}
    role_needle = str(req.get("role") or "").lower()
    name_needle = str(req.get("name") or "").lower()
    action_name = str(req.get("action") or "doDefault")

    desktop = Atspi.get_desktop(0)
    matches = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        if app_needle not in (app.get_name() or "").lower():
            continue
        stack = [(app, 0)]
        while stack:
            node, depth = stack.pop()
            if node is None:
                continue
            try:
                role = node.get_role_name() or ""
                name = node.get_name() or ""
            except Exception:
                role = name = ""
            ok_role = not role_needle or role_needle in role.lower()
            ok_name = not name_needle or name_needle in name.lower()
            if ok_role and ok_name:
                try:
                    act = node.get_action_iface()
                    n = act.get_n_actions() if act is not None else 0
                except Exception:
                    n = 0
                if n > 0:
                    matches.append((node, role, name, act, n))
            if depth < 10:
                try:
                    count = node.get_child_count()
                except Exception:
                    count = 0
                for j in range(count - 1, -1, -1):
                    try:
                        stack.append((node.get_child_at_index(j), depth + 1))
                    except Exception:
                        pass
    if not matches:
        return {
            "ok": False,
            "error": "no a11y node matched app/role/name（没有可调用动作的节点）；先 pdsh_desktop {action:'a11y'} 看看控件树",
        }
    # 精确的（role+name 都给了）优先，其次 name 匹配；同分时动作更多的节点排前
    # （富动作的 webContents frame 比外壳 frame 更可能是目标）。
    def score(entry):
        _, role, name, _, n = entry
        s = n
        if role_needle and role_needle in role.lower():
            s += 1000
        if name_needle and name_needle in name.lower():
            s += 500
        return s

    matches.sort(key=score, reverse=True)
    # 找第一个真的带目标动作的节点：富动作常在更深的 webContents frame 上，
    # 外壳 frame 只有 doDefault，不能因为排前面就把整个请求判死。
    last_error = None
    for node, role, name, act, n in matches:
        index = None
        available = []
        for j in range(n):
            try:
                an = str(act.get_action_name(j) or "")
                if j < 8:
                    available.append(an)
                if an.lower() == action_name.lower():
                    index = j
                    break
            except Exception:
                pass
        if index is None:
            last_error = {
                "ok": False,
                "error": f"动作 {action_name} 不在节点 {role}「{name[:60]}」上；该节点可用：{available}",
                "node": {"role": role, "name": name[:200]},
            }
            continue
        try:
            done = act.do_action(index)
        except Exception as exc:
            return {"ok": False, "error": f"do_action failed: {type(exc).__name__}: {exc}", "node": {"role": role, "name": name[:200]}}
        return {
            "ok": True,
            "node": {"role": role, "name": name[:200]},
            "action": action_name,
            # do_action 的返回值意义随应用而异（True/None 都见过），如实带回。
            "result": done if isinstance(done, (bool, int, str)) else None,
        }
    return last_error or {"ok": False, "error": f"动作 {action_name} 不在任何匹配节点上"}


def run_op(eis, req):
    op = req.get("op")
    if op == "pointer":
        eis.move(float(req.get("x", 0)), float(req.get("y", 0)))
    elif op == "click":
        eis.move(float(req.get("x", 0)), float(req.get("y", 0)))
        time.sleep(0.02)
        code = BTN.get(str(req.get("button", "left")), BTN["left"])
        count = max(1, int(req.get("count", 1)))
        mods = req.get("modifiers") or []
        for m in mods:
            eis.key(_mod_key(m), True)
            time.sleep(0.01)
        for i in range(count):
            if i:
                time.sleep(0.06)
            eis.button(code, True)
            time.sleep(0.03)
            eis.button(code, False)
        for m in reversed(mods):
            time.sleep(0.01)
            eis.key(_mod_key(m), False)
    elif op == "scroll":
        if "x" in req and "y" in req:
            eis.move(float(req["x"]), float(req["y"]))
        dx = int(req.get("dx", 0))
        dy = int(req.get("dy", 0))
        eis.scroll(dx, dy)
    elif op == "key":
        do_key(eis, str(req.get("keys", "")))
    elif op == "type":
        do_type(eis, str(req.get("text", "")))
    elif op == "drag":
        fx, fy = req.get("from", [0, 0])
        tx, ty = req.get("to", [0, 0])
        eis.move(float(fx), float(fy))
        time.sleep(0.05)
        eis.button(BTN["left"], True)
        steps = 12
        for i in range(1, steps + 1):
            eis.move(float(fx + (tx - fx) * i / steps), float(fy + (ty - fy) * i / steps))
            time.sleep(0.01)
        eis.button(BTN["left"], False)
    else:
        raise ValueError("unknown input op: %s" % op)


def kwin_window_op(op, window_id):
    """activate / close / minimize / cursor via KWin scripting."""
    import dbus
    import dbus.service
    from dbus.mainloop.glib import DBusGMainLoop
    from gi.repository import GLib

    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    sink_name = "io.github.powerdsh.Input.p%d" % os.getpid()
    sink_path = "/input"
    bus_name = dbus.service.BusName(sink_name, bus)
    received = []

    class _Sink(dbus.service.Object):
        @dbus.service.method(sink_name, in_signature="s", out_signature="")
        def Report(self, payload):
            received.append(str(payload))

    sink = _Sink(bus, sink_path)
    if op == "activate":
        body = """
var ws = workspace.windowList();
var target = null;
for (var i = 0; i < ws.length; i++) {
  if (String(ws[i].internalId) == %s) { target = ws[i]; break; }
}
if (target) { workspace.activeWindow = target; }
callDBus(sink, path, sink, "Report", JSON.stringify(target ? String(target.internalId) : ""));
""" % json.dumps(str(window_id))
    elif op == "close":
        body = """
var ws = workspace.windowList();
var ok = false;
for (var i = 0; i < ws.length; i++) {
  if (String(ws[i].internalId) == %s) { ws[i].closeWindow(); ok = true; break; }
}
callDBus(sink, path, sink, "Report", JSON.stringify(ok));
""" % json.dumps(str(window_id))
    elif op == "minimize":
        body = """
var ws = workspace.windowList();
var ok = false;
for (var i = 0; i < ws.length; i++) {
  if (String(ws[i].internalId) == %s) { ws[i].minimized = true; ok = true; break; }
}
callDBus(sink, path, sink, "Report", JSON.stringify(ok));
""" % json.dumps(str(window_id))
    elif op == "cursor":
        body = """
callDBus(sink, path, sink, "Report", JSON.stringify({x: workspace.cursorPos.x, y: workspace.cursorPos.y}));
"""
    elif op == "active":
        body = """
var w = workspace.activeWindow;
callDBus(sink, path, sink, "Report", JSON.stringify(w ? {
  id: String(w.internalId), title: String(w.caption || ""), class: String(w.resourceClass || "")
} : null));
"""
    else:
        raise ValueError("unknown window op: %s" % op)
    body = "var sink = %s;\nvar path = %s;\n%s" % (
        json.dumps(sink_name), json.dumps(sink_path), body)
    import tempfile

    tmp = tempfile.mkdtemp(prefix="pdsh-kwin-")
    path = os.path.join(tmp, "s.js")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(body)
    scripting = dbus.Interface(bus.get_object("org.kde.KWin", "/Scripting"),
                               "org.kde.kwin.Scripting")
    try:
        scripting.loadScript(path)
        scripting.start()
        ctx = GLib.MainContext.default()
        deadline = time.monotonic() + 4.0
        while not received and time.monotonic() < deadline:
            ctx.iteration(False) or time.sleep(0.005)
    finally:
        try:
            scripting.unloadScript(path)
        except Exception:
            pass
        sink.remove_from_connection()
        del bus_name
        try:
            os.unlink(path)
            os.rmdir(tmp)
        except OSError:
            pass
    if not received:
        raise RuntimeError("KWin did not answer %s" % op)
    return json.loads(received[0])


def run_request(req):
    op = req.get("op")
    if op in ("activate", "close", "minimize"):
        return {"ok": True, "op": op, "result": kwin_window_op(op, req.get("id"))}
    if op == "cursor":
        return {"ok": True, "op": op, "cursor": kwin_window_op("cursor", None)}
    if op == "active":
        return {"ok": True, "op": op, "active": kwin_window_op("active", None)}
    if op == "atspi":
        # 脚本优先路径：应用级动作，不碰 EIS/物理输入。单个请求一个节点动作。
        return atspi_action(req)
    steps = req.get("steps") if op == "steps" else [req]
    # burst 编排：按声明顺序执行。atspi 步骤发事件给应用（不占 EIS 连接），
    # EIS 步骤共享一条懒开的连接；任一步失败即中止整个序列（后续步骤依赖
    # 前面的状态，盲跑下去只会把错误状态踩得更深）。
    results = []
    eis = None
    try:
        for idx, step in enumerate(steps):
            sop = step.get("op")
            if sop == "atspi":
                outcome = atspi_action(step)
                ok = bool(outcome.get("ok"))
                entry = {"index": idx, "op": "atspi", "ok": ok}
                if ok:
                    entry["action"] = outcome.get("action")
                else:
                    entry["error"] = outcome.get("error")
                results.append(entry)
                if not ok:
                    return {"ok": False, "op": op, "steps": results, "failedAt": idx,
                            "error": outcome.get("error"), "node": outcome.get("node")}
            else:
                if eis is None:
                    eis = Eis()
                run_op(eis, step)
                results.append({"index": idx, "op": sop, "ok": True})
        return {"ok": True, "op": op, "steps": results}
    finally:
        if eis is not None:
            eis.close()


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            result = run_request(req)
        except Exception as exc:
            result = {"ok": False, "error": "%s: %s" % (type(exc).__name__, exc),
                      "trace": traceback.format_exc(limit=2)}
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
