"""
MAS Messenger - desktop app for the MAS Automate Pick system (Windows 10 / 11).

The whole MAS system (it opens on the system's sign-in) with chat, voice calls (1:1 and group up to 4) and
screen share (view only); "💬 Messenger" in the top bar / tray -> Messenger gives the small chat window.
It opens the system's own pages in Microsoft Edge WebView2 (already part of Windows 10/11),
so everything goes through the same system API, the same sign-in and the same rules as the website.

What this file adds on top of the page:
  * a tray icon (Open / Start with Windows / Quit) - closing the window only hides it
  * Windows notices for new messages and incoming calls while the window is hidden
  * the window comes to the front when someone calls
  * "Start with Windows" for this Windows user only (HKCU, no admin)

No admin rights: setup.bat installs it for the current Windows user only (%LOCALAPPDATA%\\MASMessenger).
No password or token is written to disk by this file; the sign-in is kept by WebView2 like a browser keeps it.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

APP_NAME = 'MAS Messenger'
APP_ID = 'MASMessenger'
VERSION = '1.2 (v271)'
TITLES = {'messenger': 'MAS Messenger', 'full': 'MAS Automate Pick'}
SIZES = {'messenger': (430, 740), 'full': (1280, 820)}
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), APP_ID)
CONFIG = os.path.join(HERE, 'config.json')
SINGLE_PORT = 47613  # only on 127.0.0.1 - a second start just shows the first window
RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'

# WebView2: let the ring / voice play without a click.
# v271: no more "keep rendering while hidden / covered" flags - they kept the page drawing all the time and made
# slower PCs stick. A call keeps running in the background anyway (Chromium never pauses live audio / WebRTC),
# and the live hub still delivers rings while the window is hidden; the check below is the spare.
os.environ['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--disable-features=ElasticOverscroll --autoplay-policy=no-user-gesture-required'


def log(*a: object) -> None:
    try:
        os.makedirs(DATA, exist_ok=True)
        with open(os.path.join(DATA, 'messenger.log'), 'a', encoding='utf-8') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S ') + ' '.join(str(x) for x in a) + '\n')
    except OSError:
        pass


def load_config() -> dict:
    try:
        with open(CONFIG, encoding='utf-8') as f:
            c = json.load(f)
        return c if isinstance(c, dict) else {}
    except (OSError, ValueError):
        return {}


def site_url(cfg: dict) -> str:
    s = str(cfg.get('site') or '').strip().rstrip('/')
    if s and not s.startswith(('https://', 'http://')):
        s = 'https://' + s
    return s


# ---------------------------------------------------------------- single instance
def already_running() -> bool:
    """True when another MAS Messenger is open (it is asked to show its window)."""
    try:
        with socket.create_connection(('127.0.0.1', SINGLE_PORT), timeout=1) as c:
            c.sendall(b'show')
        return True
    except OSError:
        return False


def listen_for_second_start(on_show) -> None:
    def run() -> None:
        try:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.bind(('127.0.0.1', SINGLE_PORT))
            srv.listen(2)
        except OSError as e:
            log('single-instance port busy:', e)
            return
        while True:
            try:
                c, _ = srv.accept()
                with c:
                    if c.recv(16).startswith(b'show'):
                        on_show()
            except OSError:
                time.sleep(1)

    threading.Thread(target=run, daemon=True, name='single').start()


# ---------------------------------------------------------------- start with Windows (this user only)
def autostart_cmd() -> str:
    exe = sys.executable
    if exe.lower().endswith('python.exe'):
        w = exe[:-10] + 'pythonw.exe'
        if os.path.exists(w):
            exe = w
    return f'"{exe}" "{os.path.abspath(__file__)}" --tray'


def autostart_on() -> bool:
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            winreg.QueryValueEx(k, APP_ID)
        return True
    except (OSError, ImportError):
        return False


def set_autostart(on: bool) -> None:
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            if on:
                winreg.SetValueEx(k, APP_ID, 0, winreg.REG_SZ, autostart_cmd())
            else:
                try:
                    winreg.DeleteValue(k, APP_ID)
                except FileNotFoundError:
                    pass
    except (OSError, ImportError) as e:
        log('autostart:', e)


# ---------------------------------------------------------------- the app
class App:
    def __init__(self, site: str, start_hidden: bool, mode: str = 'full') -> None:
        self.site = site
        self.mode = mode if mode in TITLES else 'full'
        self.start_hidden = start_hidden
        self.window = None  # webview.Window
        self.tray = None  # pystray.Icon
        self.visible = not start_hidden
        self.minimized = False
        self.quitting = False
        self.lock = threading.Lock()
        # given by the page after sign-in (kept in memory only)
        self.token = ''
        self.user = ''
        self.api = ''
        self.div = 'active'
        self.unread = 0
        self.rang: set[str] = set()
        self.tab = 'desk-' + uuid.uuid4().hex[:10]
        self.sig_since = 0

    # ---- window
    def url_for(self, mode: str) -> str:
        return self.site + ('/' if mode == 'full' else '/messenger/')

    def set_mode(self, mode: str) -> None:
        """Messenger (small window) or the whole system (big window) - same sign-in, same app."""
        mode = mode if mode in TITLES else 'messenger'
        w = self.window
        if not w:
            return
        try:
            if mode != self.mode:
                self.mode = mode
                w.set_title(TITLES[mode])
                if mode == 'full':
                    w.resize(*SIZES['full'])
                    w.maximize()
                else:
                    w.restore()
                    w.resize(*SIZES['messenger'])
                w.load_url(self.url_for(mode))
            self.show()
        except Exception as e:
            log('mode:', e)

    def reload(self) -> None:
        try:
            if self.window:
                self.window.evaluate_js('location.reload()')
        except Exception as e:
            log('reload:', e)

    def show(self) -> None:
        w = self.window
        if not w:
            return
        try:
            w.show()
            if self.minimized:  # un-minimize only - a maximized full system stays maximized
                w.restore()
            w.on_top = True  # come to the front, then behave normally again
            threading.Timer(1.2, lambda: setattr(w, 'on_top', False)).start()
            self.visible = True
        except Exception as e:  # window is closing
            log('show:', e)

    def hide(self) -> None:
        if self.window:
            try:
                self.window.hide()
            except Exception as e:
                log('hide:', e)
        self.visible = False

    def on_closing(self):
        if self.quitting:
            return True
        self.hide()
        if not getattr(self, '_told_tray', False):
            self._told_tray = True
            self.notify(APP_NAME, 'Still running in the tray (bottom right). Right-click the icon → Quit to close it.')
        return False  # keep running in the tray

    def quit(self) -> None:
        self.quitting = True
        try:
            if self.tray:
                self.tray.stop()
        except Exception:
            pass
        try:
            if self.window:
                self.window.destroy()
        except Exception:
            pass

    # ---- notices
    def notify(self, title: str, body: str) -> None:
        try:
            if self.tray and getattr(self.tray, 'HAS_NOTIFICATION', False):
                self.tray.notify(body[:250] or ' ', title[:60])
        except Exception as e:
            log('notify:', e)

    def set_badge(self, n: int) -> None:
        self.unread = max(0, int(n or 0))
        t = self.tray
        if not t:
            return
        try:
            t.icon = icon_image(self.unread > 0)
            t.title = f'{APP_NAME} — {self.unread} new' if self.unread else APP_NAME
        except Exception as e:
            log('badge:', e)

    # ---- tray
    def build_tray(self):
        import pystray

        def toggle_auto(icon, item) -> None:
            set_autostart(not autostart_on())

        menu = pystray.Menu(
            pystray.MenuItem('Open', lambda i, it: self.show(), default=True),
            pystray.MenuItem('Messenger', lambda i, it: self.set_mode('messenger'), checked=lambda it: self.mode == 'messenger', radio=True),
            pystray.MenuItem('Full system', lambda i, it: self.set_mode('full'), checked=lambda it: self.mode == 'full', radio=True),
            pystray.MenuItem('Reload', lambda i, it: self.reload()),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem('Start with Windows', toggle_auto, checked=lambda it: autostart_on()),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(f'Version {VERSION}', None, enabled=False),
            pystray.MenuItem('Quit', lambda i, it: self.quit()),
        )
        self.tray = pystray.Icon(APP_ID, icon_image(False), APP_NAME, menu)
        self.tray.run_detached()

    # ---- background check (only while the window is hidden; the page itself does it while open)
    def req(self, path: str) -> dict | None:
        if not (self.token and self.api):
            return None
        r = urllib.request.Request(self.api + path, headers={
            'Authorization': 'Bearer ' + self.token, 'X-Div': self.div, 'Accept': 'application/json',
            'User-Agent': f'MASMessenger/{VERSION}',
        })
        try:
            with urllib.request.urlopen(r, timeout=15) as res:
                return json.loads(res.read().decode('utf-8') or '{}')
        except urllib.error.HTTPError as e:
            if e.code == 401:  # signed out / expired: wait for the page to sign in again
                self.token = ''
            log('api', path.split('?')[0], e.code)
        except (urllib.error.URLError, OSError, ValueError) as e:
            log('api', path.split('?')[0], e)
        return None

    def poller(self) -> None:
        # a spare check only: the hidden page itself still gets rings and messages at once through the live hub
        last_unread_check = 0.0
        while not self.quitting:
            time.sleep(15)
            if self.visible or not self.token:
                continue
            st = self.req(f'/api/call/state?tab={self.tab}&since={self.sig_since}')
            if st:
                try:
                    self.sig_since = max(self.sig_since, int(st.get('last') or 0))
                except (TypeError, ValueError):
                    pass
                for c in st.get('rings') or []:
                    cid = str((c or {}).get('id') or '')
                    if cid and cid not in self.rang:
                        self.rang.add(cid)
                        who = str((c or {}).get('by') or 'Someone')
                        self.notify('📞 Incoming call', f'{who} is calling you')
                        self.show()
            if time.time() - last_unread_check > 120:
                last_unread_check = time.time()
                u = self.req('/api/chat/unread')
                if u:
                    total = int(u.get('total') or 0)
                    if total > self.unread:
                        self.notify(APP_NAME, f'{total} new message{"" if total == 1 else "s"}')
                    self.set_badge(total)


class Bridge:
    """Called from the /messenger/ page as window.pywebview.api.* (runs on a pywebview thread)."""

    def __init__(self, app: App) -> None:
        self._app = app  # leading _ : pywebview does not hand this to the page

    def session(self, token: str, user: str, api: str, div: str) -> bool:
        a = self._app
        api = str(api or '').strip().rstrip('/')
        if not api.startswith(('https://', 'http://')):
            return False
        a.token, a.user, a.api, a.div = str(token or ''), str(user or ''), api, 'kreeda' if div == 'kreeda' else 'active'
        log('signed in as', a.user)
        return True

    def notify(self, title: str, body: str) -> bool:
        if not self._app.visible or not self._focused():
            self._app.notify(str(title or APP_NAME), str(body or ''))
        return True

    def attention(self, why: str) -> bool:
        a = self._app
        if not a.visible:
            a.notify(APP_NAME, str(why or 'Incoming call'))
        a.show()
        return True

    def badge(self, n: int) -> bool:
        self._app.set_badge(n)
        return True

    def mode(self, m: str) -> bool:
        # from a pywebview thread; the window calls go to the UI thread
        threading.Thread(target=self._app.set_mode, args=(str(m or ''),), daemon=True).start()
        return True

    def signout(self) -> bool:
        a = self._app
        a.token = a.user = ''
        a.set_badge(0)
        return True

    def _focused(self) -> bool:
        try:
            import ctypes
            h = ctypes.windll.user32.GetForegroundWindow()
            buf = ctypes.create_unicode_buffer(256)
            ctypes.windll.user32.GetWindowTextW(h, buf, 256)
            return any(t in buf.value for t in TITLES.values())
        except Exception:
            return False


_ICONS: dict[bool, object] = {}


def icon_image(new: bool):
    from PIL import Image
    if new not in _ICONS:
        p = os.path.join(HERE, 'icon-new.png' if new else 'icon.png')
        try:
            _ICONS[new] = Image.open(p).convert('RGBA')
        except OSError:
            _ICONS[new] = Image.new('RGBA', (64, 64), (95, 243, 255, 255))
    return _ICONS[new]


def save_config(changes: dict) -> None:
    cfg = load_config()
    cfg.update(changes)
    try:
        with open(CONFIG, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, indent=2)
    except OSError as e:
        log('config:', e)


def ask_site() -> str:
    """First start without a site address: ask once (a small Windows input box) and keep it in config.json."""
    try:
        import tkinter as tk
        from tkinter import simpledialog
        root = tk.Tk()
        root.withdraw()
        s = simpledialog.askstring(APP_NAME, 'Website address of the MAS system\n(e.g. https://your-site.vercel.app):', parent=root) or ''
        root.destroy()
    except Exception:
        s = ''
    s = s.strip().rstrip('/')
    if s and not s.startswith(('https://', 'http://')):
        s = 'https://' + s
    if s:
        save_config({'site': s})
    return s


def main() -> int:
    start_hidden = '--tray' in sys.argv
    if already_running():
        return 0
    cfg = load_config()
    site = site_url(cfg) or ask_site()
    if not site:
        return 1
    try:
        import webview
    except ImportError:
        print('pywebview is missing - run setup.bat again.')
        return 1

    os.makedirs(os.path.join(DATA, 'webview'), exist_ok=True)
    # the whole system has Excel / zip / packing-list downloads: ask where to save (Downloads first)
    webview.settings['ALLOW_DOWNLOADS'] = True
    # v271: always opens the whole system first (its sign-in page when signed out); Messenger is one click away.
    # config.json "start": "messenger" opens the small Messenger window instead.
    app = App(site, start_hidden, 'messenger' if cfg.get('start') == 'messenger' else 'full')
    url = app.url_for(app.mode)
    w, h = SIZES[app.mode]
    win = webview.create_window(
        TITLES[app.mode], url, js_api=Bridge(app), width=w, height=h, min_size=(360, 520),
        hidden=start_hidden, maximized=app.mode == 'full' and not start_hidden, text_select=True, background_color='#04060b',
    )
    app.window = win
    win.events.closing += app.on_closing
    win.events.loaded += lambda: log('page loaded')
    win.events.minimized += lambda: setattr(app, 'minimized', True)
    win.events.restored += lambda: setattr(app, 'minimized', False)
    win.events.maximized += lambda: setattr(app, 'minimized', False)

    def started() -> None:
        listen_for_second_start(app.show)
        app.build_tray()
        threading.Thread(target=app.poller, daemon=True, name='poller').start()

    log('start', VERSION, url, 'hidden' if start_hidden else '')
    webview.start(
        started, gui='edgechromium', private_mode=False, storage_path=os.path.join(DATA, 'webview'),
        icon=os.path.join(HERE, 'icon.ico'),
    )
    app.quitting = True
    try:
        if app.tray:
            app.tray.stop()
    except Exception:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
