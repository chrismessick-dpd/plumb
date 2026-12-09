r"""Start the Plumb bench bridge. Nothing to install by hand:

    python bridge/run.py              # starts the bridge for the Plumb page (the first run sets itself up)
    python bridge/run.py sim          # starts the simulated supply and device instead, for trying it with no bench
    python bridge/run.py run BENCH.json --tests PWR-01 --operator console    # runs tests with no browser

The first run makes a private Python environment beside this file (bridge/.venv) and installs the bridge's few
pinned packages into it (requirements.txt), so nothing touches the rest of the PC. Later runs start at once; a
changed requirements.txt is picked up by itself. Needs Python 3.10 or newer.

Launch links (Windows): the page's Start bridge button, and any other app that speaks Plumb's app contract
(docs/app-contract.md):

    python bridge/run.py install-launcher [--dry-run]    # once: registers plumb-app: links for this user, and the bridge
    python bridge/run.py add-app ID --port N [--title T] [--dry-run] -- COMMAND ...   # lists another app
    python bridge/run.py remove-app ID                   # takes one off the list
    python bridge/run.py apps                            # shows the list
    python bridge/run.py uninstall-launcher              # takes the links and the whole list away again

A link is plumb-app://start/ID and only ever means "start the app listed as ID on this PC": the handler takes the URL
Windows passes, reads just the id from it, starts that id's command line from the list (HKCU\Software\Dovetail\Plumb\
Apps\ID), and passes nothing else on, since any web page can open a plumb-app: link. An id that isn't listed starts
nothing. An app already listening on its port is left alone (the second start says so and exits). The bridge holds a
USB adapter only while it runs, so start it when you want it and stop it from the page (Stop bridge) to give it back.
"""
import hashlib
import os
import re
import socket
import subprocess
import sys
import time
import venv

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, '.venv')
REQ = os.path.join(HERE, 'requirements.txt')
PY = os.path.join(VENV, 'Scripts', 'python.exe') if os.name == 'nt' else os.path.join(VENV, 'bin', 'python')
STAMP = os.path.join(VENV, 'plumb-requirements.sha256')
SCHEME = 'plumb-app'
PORT = 47615
APPS_KEY = r'Software\Dovetail\Plumb\Apps'
APP_ID = re.compile(r'^[a-z][a-z0-9-]{0,31}$')


def ready():
    want = hashlib.sha256(open(REQ, 'rb').read()).hexdigest()
    have = open(STAMP).read().strip() if os.path.exists(STAMP) else ''
    return want, os.path.exists(PY) and have == want


def setup():
    want, ok = ready()
    if ok:
        return
    if sys.version_info < (3, 10):
        sys.exit('The bench bridge needs Python 3.10 or newer (this is %d.%d).' % sys.version_info[:2])
    if not os.path.exists(PY):
        print('Setting up the bench bridge (once): a private Python environment in bridge/.venv ...', flush=True)
        venv.EnvBuilder(with_pip=True).create(VENV)
    print('Installing the bridge\'s packages into it (requirements.txt) ...', flush=True)
    subprocess.check_call([PY, '-m', 'pip', 'install', '--disable-pip-version-check', '-q', '-r', REQ])
    open(STAMP, 'w').write(want)
    print('Set up.', flush=True)


# ---------------------------------------------------------------- plumb-app: links
def listening(port):
    """Whether something already listens on a port on this PC."""
    try:
        with socket.create_connection(('127.0.0.1', int(port)), timeout=0.3):
            return True
    except (OSError, ValueError):
        return False


def running():
    return listening(PORT)


def launch_id(url):
    """The app id in a launch link, or None. Only plumb-app://start/ID with a plain id: no paths, flags, or queries."""
    if not isinstance(url, str):
        return None
    m = re.match(r'^plumb-app:(?://)?start/([a-z][a-z0-9-]{0,31})/?$', url.strip().lower())
    return m.group(1) if m else None


def handler_command():
    """The command Windows runs for a plumb-app: link: this Python, this file, the verb, and the URL to check."""
    return '"%s" "%s" launch "%%1"' % (sys.executable, os.path.abspath(__file__))


def bridge_app():
    """The bridge's own entry on the list: this Python and this file (which sets the bridge up), serving."""
    return {'command': '"%s" "%s" serve' % (sys.executable, os.path.abspath(__file__)), 'port': PORT,
            'title': 'Plumb bench bridge'}


def registry_entries():
    """(key, name, value) under HKCU, as install-launcher writes them."""
    base = r'Software\Classes\%s' % SCHEME
    b = bridge_app()
    return [(base, '', 'URL:Plumb app'), (base, 'URL Protocol', ''),
            (base + r'\shell\open\command', '', handler_command())] + app_entries('bridge', b)


def app_entries(app_id, app):
    key = APPS_KEY + '\\' + app_id
    return [(key, 'command', app['command']), (key, 'port', int(app['port'])), (key, 'title', app.get('title') or app_id)]


def write_entries(entries, dry):
    if dry:
        print('Would write (HKEY_CURRENT_USER, this user only):')
        for key, name, value in entries:
            print('  %s  %s = %s' % (key, name or '(default)', value))
        return False
    import winreg
    for key, name, value in entries:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as k:
            if isinstance(value, int):
                winreg.SetValueEx(k, name, 0, winreg.REG_DWORD, value)
            else:
                winreg.SetValueEx(k, name, 0, winreg.REG_SZ, value)
    return True


def windows_only():
    if os.name != 'nt':
        sys.exit('Launch links are for Windows; start the bridge with: python bridge/run.py')


def install_launcher(dry):
    windows_only()
    if write_entries(registry_entries(), dry):
        print('Installed plumb-app: links for this user, with the bench bridge listed as "bridge". The Plumb page\'s')
        print('Start bridge button now starts it; the browser asks once to allow it.')
        print('Take it all away with: python bridge/run.py uninstall-launcher')


def read_app(app_id):
    """An app's entry from the list, or None."""
    if os.name != 'nt' or not APP_ID.match(app_id or ''):
        return None
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, APPS_KEY + '\\' + app_id) as k:
            out = {}
            for name in ('command', 'port', 'title'):
                try:
                    out[name] = winreg.QueryValueEx(k, name)[0]
                except FileNotFoundError:
                    pass
            return out if out.get('command') else None
    except FileNotFoundError:
        return None


def list_apps():
    if os.name != 'nt':
        return []
    import winreg
    out = []
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, APPS_KEY) as k:
            i = 0
            while True:
                try:
                    name = winreg.EnumKey(k, i)
                except OSError:
                    break
                i += 1
                a = read_app(name)
                if a:
                    out.append((name, a))
    except FileNotFoundError:
        pass
    return out


def add_app(args):
    windows_only()
    if '--' not in args:
        sys.exit('Usage: python bridge/run.py add-app ID --port N [--title T] [--dry-run] -- COMMAND ...')
    k = args.index('--')
    opts, cmd = args[:k], args[k + 1:]
    app_id = opts[0] if opts else ''
    if not APP_ID.match(app_id):
        sys.exit('An app id is lowercase letters, digits, and hyphens, starting with a letter (up to 32).')
    if app_id == 'bridge':
        sys.exit('"bridge" is the bench bridge, set by install-launcher.')
    def opt(name):
        return opts[opts.index(name) + 1] if name in opts and opts.index(name) + 1 < len(opts) else None
    port = opt('--port')
    if not port or not port.isdigit() or not 1024 <= int(port) <= 65535:
        sys.exit('--port is the app\'s WebSocket port on 127.0.0.1 (1024 to 65535).')
    if not cmd:
        sys.exit('Give the command line after --.')
    command = subprocess.list2cmdline(cmd)
    if write_entries(app_entries(app_id, {'command': command, 'port': int(port), 'title': opt('--title')}), '--dry-run' in opts):
        print('Listed %s: plumb-app://start/%s now starts: %s' % (app_id, app_id, command))


def remove_app(app_id):
    windows_only()
    if not APP_ID.match(app_id or ''):
        sys.exit('No such app id.')
    import winreg
    try:
        winreg.DeleteKey(winreg.HKEY_CURRENT_USER, APPS_KEY + '\\' + app_id)
        print('Removed %s from the list.' % app_id)
    except FileNotFoundError:
        print('%s isn\'t listed.' % app_id)


def show_apps():
    apps = list_apps()
    if not apps:
        print('No apps listed (install-launcher lists the bridge).')
    for name, a in apps:
        print('%-12s port %-6s %s\n             %s' % (name, a.get('port', '-'), a.get('title', ''), a['command']))


def uninstall_launcher():
    if os.name != 'nt':
        return
    import winreg
    base = r'Software\Classes\%s' % SCHEME
    for name, _ in list_apps():
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, APPS_KEY + '\\' + name)
        except FileNotFoundError:
            pass
    for sub in (base + r'\shell\open\command', base + r'\shell\open', base + r'\shell', base, APPS_KEY):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, sub)
        except (FileNotFoundError, OSError):
            pass
    print('Removed plumb-app: links and the list of apps.')


def launch(url):
    app_id = launch_id(url)
    app = read_app(app_id) if app_id else None
    if not app:
        print('Not a link this starts from (only plumb-app://start/ID for an app listed on this PC): %r. Nothing started.' % (url,))
        time.sleep(4)
        sys.exit(2)
    if app.get('port') and listening(app['port']):
        print('%s is already running on this PC (port %s is taken). Nothing to do.' % (app.get('title') or app_id, app['port']))
        time.sleep(4)
        return
    # The listed command line, exactly: nothing from the URL beyond the id it was looked up by.
    sys.exit(subprocess.call(app['command']))


def main():
    args = sys.argv[1:]
    if args[:1] == ['install-launcher']:
        return install_launcher('--dry-run' in args)
    if args[:1] == ['uninstall-launcher']:
        return uninstall_launcher()
    if args[:1] == ['add-app']:
        return add_app(args[1:])
    if args[:1] == ['remove-app']:
        return remove_app(args[1] if len(args) > 1 else '')
    if args[:1] == ['apps']:
        return show_apps()
    if args[:1] == ['launch']:
        return launch(args[1] if len(args) > 1 else '')
    setup()
    if args[:1] == ['--setup-only']:
        return
    if (not args or args[:1] == ['serve']) and running():
        sys.exit('The bench bridge is already running on this PC (port %d is taken).' % PORT)
    sys.exit(subprocess.call([PY, '-m', 'plumb_bridge'] + (args or ['serve']), cwd=HERE))


if __name__ == '__main__':
    main()
