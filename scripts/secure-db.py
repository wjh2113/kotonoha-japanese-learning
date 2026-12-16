"""Run on the application host with sudo. Preserve existing random credentials."""
import os
from pathlib import Path
import re
import secrets
import subprocess
from urllib.parse import urlparse

path = Path('.env')
env = path.read_text()
match = re.search(r'^DATABASE_URL=(.*)$', env, re.M)
url = urlparse(match[1].strip("'\"") if match else '')
if url.hostname not in ('localhost', '127.0.0.1') or url.username != 'kotonoha_app' or url.path != '/kotonoha':
    raise SystemExit('Expected the local kotonoha database')
if len(url.password or '') < 24:
    password = secrets.token_hex(32)
    updated = f'postgresql://kotonoha_app:{password}@127.0.0.1:{url.port or 5432}/kotonoha'
    tmp = Path('.env.rotating')
    os.umask(0o077)
    tmp.write_text(env[:match.start(1)] + updated + env[match.end(1):])
    subprocess.run(['sudo', '-u', 'postgres', 'psql', '-p', str(url.port or 5432), '-v', 'ON_ERROR_STOP=1', '-d', 'kotonoha'],
                   input=f"ALTER ROLE kotonoha_app PASSWORD '{password}';", text=True, check=True)
    tmp.replace(path)
path.chmod(0o600)
