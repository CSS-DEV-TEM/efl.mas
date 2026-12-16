"""
MAS Mailer - sends the MAS Automate Pick mails from an office PC by Gmail SMTP (Windows 10 / 11).

The Gmail script (Apps Script) may send only 100 recipients a day; Gmail itself lets the same account send about
500 a day by SMTP. This small program runs in the background on a PC that is on during the working day: every
30 seconds it asks the system for Packing List mails and mails written in the system that wait to be sent, sends
them through smtp.gmail.com with a Gmail App password, and tells the system how it went. What it cannot send
(PC off, an error) the Gmail script still sends, as before. The planner team's replies always go from the script.

* Python 3.9+ standard library only - nothing to pip install, no admin rights.
* The App password is kept encrypted for this Windows user (Windows DPAPI), never in the code or on GitHub.
* Setup:  python mas_mailer.py --setup        Test:  python mas_mailer.py --test you@company.com
* Log:    %LOCALAPPDATA%\\MASMailer\\mailer.log
"""
from __future__ import annotations

import base64
import getpass
import json
import logging
import logging.handlers
import os
import platform
import smtplib
import socket
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

VERSION = '1.1 (v279)'
HOME = os.environ.get('MAS_MAILER_HOME') or os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'MASMailer')
CONFIG = os.path.join(HOME, 'config.json')
LOCK_PORT = 47614  # 127.0.0.1 only: one MAS Mailer per PC
POLL_S = 30
HOST = platform.node()[:40] or 'PC'

log = logging.getLogger('mas-mailer')


def setup_log(console: bool) -> None:
    os.makedirs(HOME, exist_ok=True)
    log.setLevel(logging.INFO)
    h = logging.handlers.RotatingFileHandler(os.path.join(HOME, 'mailer.log'), maxBytes=1_000_000, backupCount=3, encoding='utf-8')
    h.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
    log.addHandler(h)
    if console:
        c = logging.StreamHandler(sys.stdout)
        c.setFormatter(logging.Formatter('%(message)s'))
        log.addHandler(c)


# ---------------------------------------------------------------- the App password, encrypted for this Windows user
def _dpapi(data: bytes, protect: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class BLOB(ctypes.Structure):
        _fields_ = [('cbData', wintypes.DWORD), ('pbData', ctypes.POINTER(ctypes.c_char))]

    buf = ctypes.create_string_buffer(data, len(data))
    src = BLOB(len(data), buf)
    out = BLOB()
    crypt = ctypes.windll.crypt32
    fn = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    if not fn(ctypes.byref(src), None, None, None, None, 0x01, ctypes.byref(out)):  # 0x01: no UI
        raise OSError('Windows could not ' + ('lock' if protect else 'open') + ' the saved password')
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(out.pbData)


def seal(secret: str) -> str:
    if os.name == 'nt':
        return 'dpapi:' + base64.b64encode(_dpapi(secret.encode('utf-8'), True)).decode()
    return 'plain:' + base64.b64encode(secret.encode('utf-8')).decode()  # tests on Linux only


def unseal(v: str) -> str:
    if v.startswith('dpapi:'):
        return _dpapi(base64.b64decode(v[6:]), False).decode('utf-8')
    if v.startswith('plain:'):
        return base64.b64decode(v[6:]).decode('utf-8')
    return v


def load_config() -> dict:
    try:
        with open(CONFIG, encoding='utf-8') as f:
            c = json.load(f)
        return c if isinstance(c, dict) else {}
    except (OSError, ValueError):
        return {}


def save_config(c: dict) -> None:
    os.makedirs(HOME, exist_ok=True)
    tmp = CONFIG + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(c, f, indent=2)
    os.replace(tmp, CONFIG)


# ---------------------------------------------------------------- the system
class Api:
    def __init__(self, cfg: dict) -> None:
        self.base = str(cfg.get('api') or '').rstrip('/')
        self.key = str(cfg.get('key') or '')

    def call(self, path: str, body: dict | None = None, timeout: int = 30) -> dict:
        req = urllib.request.Request(self.base + path, data=json.dumps(body).encode() if body is not None else None, method='POST' if body is not None else 'GET', headers={
            'X-Mailer-Key': self.key, 'X-Mailer-Host': HOST, 'X-Mailer-Version': VERSION, 'Accept': 'application/json',
            'Content-Type': 'application/json', 'User-Agent': f'MASMailer/{VERSION}',
        })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode('utf-8') or '{}')
        except urllib.error.HTTPError as e:
            msg = ''
            try:
                msg = json.loads(e.read().decode('utf-8')).get('error', '')
            except Exception:
                pass
            raise RuntimeError(f'system {e.code}: {msg or e.reason}') from None
        except (urllib.error.URLError, OSError) as e:
            raise RuntimeError(f'network: {e}') from None


# ---------------------------------------------------------------- Gmail SMTP
class Smtp:
    def __init__(self, cfg: dict) -> None:
        self.user = str(cfg.get('gmail') or '')
        self.pwd = unseal(str(cfg.get('password') or ''))
        self.name = str(cfg.get('name') or 'MAS Email auto')
        self.host = str(cfg.get('smtp_host') or 'smtp.gmail.com')
        self.port = int(cfg.get('smtp_port') or 587)
        self.tls = str(cfg.get('smtp_tls') or 'starttls')  # starttls | ssl | none (none: tests only)
        self.auth_plain = bool(cfg.get('smtp_auth_plain'))  # tests only
        self.conn: smtplib.SMTP | None = None

    def open(self) -> None:
        if self.conn:
            try:
                self.conn.noop()
                return
            except smtplib.SMTPException:
                self.close()
            except OSError:
                self.close()
        if self.tls == 'ssl':
            c: smtplib.SMTP = smtplib.SMTP_SSL(self.host, self.port, timeout=60, context=ssl.create_default_context())
        else:
            c = smtplib.SMTP(self.host, self.port, timeout=60)
            c.ehlo()
            if self.tls == 'starttls':
                c.starttls(context=ssl.create_default_context())
                c.ehlo()
        if self.tls != 'none' or self.auth_plain:  # 'none' is a local test server only
            c.login(self.user, self.pwd)
        self.conn = c

    def close(self) -> None:
        if self.conn:
            try:
                self.conn.quit()
            except Exception:
                pass
        self.conn = None

    def send(self, to: list[str], subject: str, text: str, html: str, files: list[tuple[str, str, bytes]]) -> None:
        m = EmailMessage()
        m['From'] = formataddr((self.name, self.user))
        m['To'] = ', '.join(to)
        m['Subject'] = subject
        m['Message-ID'] = make_msgid(domain=self.user.split('@')[-1] or 'mas.local')
        m.set_content(text or ' ')
        if html:
            m.add_alternative(html, subtype='html')
        for name, mime, data in files:
            main, _, sub = (mime or 'application/octet-stream').partition('/')
            m.add_attachment(data, maintype=main or 'application', subtype=sub or 'octet-stream', filename=name)
        self.open()
        assert self.conn is not None
        self.conn.send_message(m, from_addr=self.user, to_addrs=to)


def is_limit(e: Exception) -> bool:
    s = str(e)
    return '5.4.5' in s or 'sending limit' in s.lower() or 'daily user sending quota' in s.lower()


def is_network(e: Exception) -> bool:
    return isinstance(e, (OSError, smtplib.SMTPServerDisconnected, smtplib.SMTPConnectError)) and not isinstance(e, smtplib.SMTPResponseException) or str(e).startswith('network:')


def is_login(e: Exception) -> bool:
    return isinstance(e, smtplib.SMTPAuthenticationError) or '535' in str(e) or 'Application-specific password required' in str(e)


# ---------------------------------------------------------------- the loop
class Mailer:
    def __init__(self, cfg: dict) -> None:
        self.api = Api(cfg)
        self.smtp = Smtp(cfg)
        self.sent: list[tuple[float, int]] = []  # (time, recipients) of the last 24 hours
        self.last_err = ''
        self.pause_until = 0.0

    def sent_24h(self) -> int:
        cut = time.time() - 86400
        self.sent = [x for x in self.sent if x[0] > cut]
        return sum(n for _, n in self.sent)

    def beat(self) -> None:
        try:
            self.api.call('/api/inbox/mailer/queue?' + urllib.parse.urlencode({'sent': self.sent_24h(), 'err': self.last_err[:200]}))
        except Exception as e:
            log.warning('%s', e)

    def once(self) -> int:
        """One pass: returns how many mails went."""
        q = self.api.call('/api/inbox/mailer/queue?' + urllib.parse.urlencode({'sent': self.sent_24h(), 'err': self.last_err[:200]}))
        mails = q.get('mails') or []
        if not mails or time.time() < self.pause_until:
            self.smtp.close()
            return 0
        try:
            self.smtp.open()  # sign in first: a wrong App password must not fail every mail
        except Exception as e:
            self.last_err = ('Gmail sign-in failed — make a new App password and run setup again: ' if is_login(e) else 'Gmail: ') + str(e)[:150]
            log.error(self.last_err)
            self.pause_until = time.time() + (600 if is_login(e) else 120)
            self.smtp.close()
            self.beat()  # the Admin sees it in Settings at once
            return 0
        n = 0
        for m in mails:
            if time.time() < self.pause_until:
                break
            mid = int(m['id'])
            if not self.api.call('/api/inbox/mailer/claim', {'id': mid}).get('ok'):
                continue
            try:
                files = []
                for f in m.get('files') or []:
                    d = self.api.call('/api/inbox/mailer/file?id=' + str(int(f['id'])), timeout=120)
                    files.append((str(d['name']), str(d.get('mime') or 'application/octet-stream'), base64.b64decode(d['b64'])))
                to = [str(a) for a in m.get('to') or []]
                self.smtp.send(to, str(m.get('subject') or ''), str(m.get('text') or ''), str(m.get('html') or ''), files)
                self.api.call('/api/inbox/mailer/done', {'id': mid, 'ok': True, 'n': len(to)})
                self.sent.append((time.time(), len(to)))
                self.last_err = ''
                n += 1
                log.info('sent %s → %d', str(m.get('subject'))[:80], len(to))
            except Exception as e:
                err = str(e)[:240]
                log.error('mail %s: %s', mid, err)
                # not the mail's fault (Gmail sign-in, the network): it goes back to the queue as it was
                release = is_login(e) or is_network(e)
                try:
                    self.api.call('/api/inbox/mailer/done', {'id': mid, 'ok': False, 'err': err, 'release': release})
                except Exception as e2:
                    log.error('could not tell the system: %s', e2)
                self.smtp.close()
                if is_limit(e):
                    self.last_err = 'Gmail daily sending limit reached — waits one hour (the Gmail script keeps them in its queue)'
                    self.pause_until = time.time() + 3600
                elif is_login(e):
                    self.last_err = 'Gmail sign-in failed — make a new App password and run setup again'
                    self.pause_until = time.time() + 600
                    self.beat()
                elif is_network(e):
                    self.last_err = 'Gmail could not be reached: ' + err[:150]
                    self.pause_until = time.time() + 120
        return n

    def run(self) -> None:
        log.info('MAS Mailer %s on %s → %s', VERSION, HOST, self.api.base)
        while True:
            try:
                went = self.once()
            except Exception as e:  # the network / the system for a moment
                went = 0
                log.warning('%s', e)
            time.sleep(5 if went else POLL_S)


# ---------------------------------------------------------------- commands
def one_instance() -> socket.socket | None:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(('127.0.0.1', LOCK_PORT))
        s.listen(1)
        return s
    except OSError:
        s.close()
        return None


def ask(label: str, now: str = '', secret: bool = False) -> str:
    shown = f' [{now}]' if now and not secret else (' [keep the saved one]' if now else '')
    v = (getpass.getpass if secret else input)(f'{label}{shown}: ').strip()
    return v or now


SETUP_FILE = 'mas-mailer-setup.json'


def setup_defaults() -> dict:
    """API address + key from the set-up file the system gives (Settings → Email auto → Mail sending)"""
    here = os.path.dirname(os.path.abspath(__file__))
    for p in (os.path.join(HOME, SETUP_FILE), os.path.join(here, SETUP_FILE), os.path.join(os.path.expanduser('~'), 'Downloads', SETUP_FILE)):
        try:
            with open(p, encoding='utf-8-sig') as f:
                d = json.load(f)
            if isinstance(d, dict) and d.get('api') and str(d.get('key', '')).startswith('mml_'):
                d['_path'] = p
                return d
        except (OSError, ValueError):
            continue
    return {}


def do_setup() -> int:
    c = load_config()
    sf = setup_defaults()
    if sf:
        print(f'Using the set-up file from the system: {sf["_path"]}')
        c['api'], c['key'] = str(sf['api']).rstrip('/'), str(sf['key'])
    print('\nMAS Mailer setup — the values come from: the system → Settings → Email auto → Mail sending → MAS Mailer\n')
    api = ask('System API address (e.g. https://xxx.workers.dev)', c.get('api', '')).rstrip('/')
    if api and not api.startswith(('https://', 'http://')):
        api = 'https://' + api
    key = ask('MAS Mailer key (mml_…)', c.get('key', ''))
    gmail = ask('Gmail address the mails go from', c.get('gmail', ''))
    pw_saved = c.get('password', '')
    pw = getpass.getpass('Gmail App password (16 letters; Enter = keep the saved one): ').replace(' ', '').strip()
    c.update({'api': api, 'key': key, 'gmail': gmail, 'name': c.get('name') or 'MAS Email auto'})
    if pw:
        c['password'] = seal(pw)
    elif not pw_saved:
        print('An App password is needed: Google Account → Security → 2-Step Verification → App passwords.')
        return 1
    save_config(c)
    if sf:  # it holds the key: not left lying in Downloads
        for p in {sf['_path'], os.path.join(HOME, SETUP_FILE), os.path.join(os.path.dirname(os.path.abspath(__file__)), SETUP_FILE), os.path.join(os.path.expanduser('~'), 'Downloads', SETUP_FILE)}:
            try:
                os.remove(p)
            except OSError:
                pass
        print('(The set-up file was used and removed — the key is now kept only in the MAS Mailer settings.)')
    print('Saved. Checking…')
    try:
        Api(c).call('/api/inbox/mailer/queue?sent=0')
        print('  the system: OK')
    except Exception as e:
        print('  the system: ' + str(e))
        return 1
    try:
        s = Smtp(c)
        s.open()
        s.close()
        print('  Gmail sign-in: OK')
    except Exception as e:
        print('  Gmail sign-in: ' + str(e)[:200])
        return 1
    return 0


def do_test(to: str) -> int:
    c = load_config()
    try:
        s = Smtp(c)
        s.send([to], 'MAS Mailer — test mail', f'This is a test mail from MAS Mailer on {HOST}.', '', [])
        s.close()
        print('Sent to ' + to + ' — check the inbox (and Spam).')
        return 0
    except Exception as e:
        print('Could not send: ' + str(e)[:300])
        return 1


def main() -> int:
    args = sys.argv[1:]
    setup_log(console='--setup' in args or '--test' in args or '--once' in args or (sys.stdout is not None and sys.stdout.isatty()))
    if '--setup' in args:
        return do_setup()
    if '--test' in args:
        i = args.index('--test')
        return do_test(args[i + 1] if len(args) > i + 1 else input('Send a test mail to: ').strip())
    c = load_config()
    if not (c.get('api') and c.get('key') and c.get('gmail') and c.get('password')):
        log.error('Not set up — run setup.bat (or: python mas_mailer.py --setup)')
        return 1
    if '--once' in args:
        n = Mailer(c).once()
        print(f'{n} mail(s) sent')
        return 0
    lock = one_instance()
    if not lock:
        log.info('MAS Mailer is already running on this PC')
        return 0
    Mailer(c).run()
    return 0


if __name__ == '__main__':
    sys.exit(main())
