#!/usr/bin/env python3
"""Collect the arm64 shared libraries Electron needs and the firmware lacks.

They come from Ubuntu 20.04, whose glibc (2.31) is older than the firmware's
(2.33), so they run on the device's own C library. The archive signature is
checked with gpgv, then every download against the signed hashes.

usage: fetch-libs.py ELECTRON_BINARY CACHE_DIR OUT_DIR
"""
import gzip, hashlib, os, re, shutil, subprocess, sys, urllib.request
from concurrent.futures import ThreadPoolExecutor

MIRROR = 'http://ports.ubuntu.com/ubuntu-ports/'
KEYRING = '/usr/share/keyrings/ubuntu-archive-keyring.gpg'
SUITES = ('focal', 'focal-updates', 'focal-security')
COMPONENTS = ('main', 'universe')
ROOTS = ('libgtk-3-0 libnss3 libasound2 libcups2 libgbm1 libatk-bridge2.0-0 libxkbcommon0 libxcomposite1 '
         'libxdamage1 libxrandr2 libudev1 libatspi2.0-0 libgcc-s1 libstdc++6 fonts-dejavu-core').split()
# Loaded with dlopen by NSS, so they appear in no NEEDED entry.
NSS_MODULES = ['libsoftokn3.so', 'libfreebl3.so', 'libfreeblpriv3.so', 'libnssckbi.so']
# Never shipped: the C library must be the device's own.
GLIBC = re.compile(r'^(ld-linux.*|lib(c|m|dl|pthread|rt|resolv|util|nsl|anl)\.so.*)$')
GLIBC_MAX = (2, 33)

def fetch(rel, sha256=None):
    data = urllib.request.urlopen(MIRROR + rel, timeout=60).read()
    if sha256 and hashlib.sha256(data).hexdigest() != sha256:
        sys.exit(f'checksum mismatch: {rel}')
    return data

def signed_hashes(suite, cache):
    path = os.path.join(cache, f'{suite}.InRelease')
    with open(path, 'wb') as f:
        f.write(fetch(f'dists/{suite}/InRelease'))
    res = subprocess.run(['gpgv', '--keyring', KEYRING, '--output', '-', path], capture_output=True, text=True)
    if res.returncode:
        sys.exit(f'bad archive signature for {suite}:\n{res.stderr}')
    sums = res.stdout.split('\nSHA256:\n')[1]
    return {name: digest for digest, name in re.findall(r'^ (\w{64}) +\d+ (\S+)$', sums, re.M)}

def load_index(cache):
    packages, provides = {}, {}
    def one(suite):
        hashes = signed_hashes(suite, cache)
        names = [f'{c}/binary-arm64/Packages.gz' for c in COMPONENTS]
        return [gzip.decompress(fetch(f'dists/{suite}/{n}', hashes[n])).decode() for n in names]
    with ThreadPoolExecutor(3) as pool:
        texts = [t for group in pool.map(one, SUITES) for t in group]  # later suites win
    for text in texts:
        for stanza in text.split('\n\n'):
            f = dict(re.findall(r'^([\w-]+): (.*)$', stanza, re.M))
            if 'Package' in f:
                packages[f['Package']] = f
                for p in f.get('Provides', '').split(','):
                    if p.strip():
                        provides.setdefault(p.split()[0], f['Package'])
    return packages, provides

def dependencies(packages, provides):
    seen, todo = set(), list(ROOTS)
    while todo:
        name = todo.pop()
        name = name if name in packages else provides.get(name)
        # Only libraries matter; this drops systemd, perl and friends.
        if not name or name in seen or not (name.startswith('lib') or name in ROOTS or name in ('zlib1g', 'gcc-10-base')):
            continue
        seen.add(name)
        for dep in ','.join(packages[name].get(k, '') for k in ('Depends', 'Pre-Depends')).split(','):
            if dep.strip():
                todo.append(re.split(r'[ (:|]', dep.strip())[0])
    return sorted(seen)

def readelf(flag, path):
    return subprocess.run(['readelf', flag, path], capture_output=True, text=True, check=True).stdout

def needed(path):
    return re.findall(r'\(NEEDED\).*\[(.*)\]', readelf('-d', path))

def main():
    electron, cache, out = sys.argv[1:4]
    root = os.path.join(cache, 'root')
    shutil.rmtree(root, ignore_errors=True)
    os.makedirs(root)
    packages, provides = load_index(cache)
    names = dependencies(packages, provides)

    def get(name):
        p = packages[name]
        path = os.path.join(cache, os.path.basename(p['Filename']))
        if not os.path.exists(path) or hashlib.sha256(open(path, 'rb').read()).hexdigest() != p['SHA256']:
            data = fetch(p['Filename'], p['SHA256'])
            with open(path, 'wb') as f:
                f.write(data)
        return path
    with ThreadPoolExecutor(8) as pool:
        debs = list(pool.map(get, names))
    owner = {}
    for name, deb in zip(names, debs):
        subprocess.run(['dpkg-deb', '-x', deb, root], check=True, stderr=subprocess.DEVNULL)
        for line in subprocess.run(['dpkg-deb', '-c', deb], capture_output=True, text=True, check=True).stdout.splitlines():
            owner[os.path.basename(line.split(' -> ')[0].split()[-1])] = name

    dirs = [f'{root}/{d}aarch64-linux-gnu{s}' for d in ('lib/', 'usr/lib/') for s in ('', '/nss')]
    for d in ('lib', 'lib-fallback', 'fonts', 'licenses'):
        shutil.rmtree(os.path.join(out, d), ignore_errors=True)
        os.makedirs(os.path.join(out, d))
    beside = set(os.listdir(os.path.dirname(electron)))
    seen, todo, used, newest = set(), needed(electron) + NSS_MODULES, {'fonts-dejavu-core'}, (0, 0)
    while todo:
        lib = todo.pop()
        if lib in seen or lib in beside or GLIBC.match(lib):
            continue
        seen.add(lib)
        src = next((f'{d}/{lib}' for d in dirs if os.path.exists(f'{d}/{lib}')), None)
        if not src:
            sys.exit(f'library not found: {lib}')
        # FAT has no symlinks: store the real file under the name the linker asks for.
        shutil.copyfile(src, os.path.join(out, 'lib-fallback' if lib == 'libasound.so.2' else 'lib', lib))
        used.add(owner[lib])
        todo += needed(src)
        for v in re.findall(r'GLIBC_(\d+)\.(\d+)', readelf('-V', src)):
            newest = max(newest, (int(v[0]), int(v[1])))
    if newest > GLIBC_MAX:
        sys.exit(f'libraries need glibc {newest}, the firmware has {GLIBC_MAX}')
    for font in ('DejaVuSans.ttf', 'DejaVuSans-Bold.ttf', 'DejaVuSansMono.ttf'):
        shutil.copyfile(f'{root}/usr/share/fonts/truetype/dejavu/{font}', os.path.join(out, 'fonts', font))
    for name in sorted(used):
        shutil.copyfile(f'{root}/usr/share/doc/{name}/copyright', os.path.join(out, 'licenses', f'{name}.txt'))
    print(f'   {len(seen)} libraries from {len(used)} packages, newest glibc symbol {newest[0]}.{newest[1]}')

main()
