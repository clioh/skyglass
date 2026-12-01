// scripts/install-spotify.sh with curl stubbed to serve a local tarball: the
// --update-binary download, its checks and failure paths (the installed
// binary is never touched unless the new one runs), and the API key file.
// Run: npm run test:update
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  createWriteStream,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'spak_TESTKEYtestkey0123456789abcdef';

let dir;
let server;
afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'install-spotify-'));
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'repo', 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'repo', 'config'));
  copyFileSync(
    join(SCRIPTS, 'install-spotify.sh'),
    join(dir, 'repo', 'scripts', 'install-spotify.sh')
  );
  mkdirSync(join(dir, 'repo', 'scripts', 'lib'));
  copyFileSync(join(SCRIPTS, 'lib', 'addon.sh'), join(dir, 'repo', 'scripts', 'lib', 'addon.sh'));
  writeFileSync(join(dir, 'repo', 'config', 'config.yaml'), 'spotify:\n  enabled: false\n');
  // curl stub: copies $dir/served.tgz to the -o path, counts calls
  writeFileSync(
    join(dir, 'bin', 'curl'),
    `#!/bin/bash\necho x >> "${dir}/curl-calls"\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\n` +
      // With $dir/slow: hold the "download" open and record overlapping runs
      `if [ -f "${dir}/slow" ]; then mkdir "${dir}/inside" 2> /dev/null || echo x >> "${dir}/overlap"; sleep 0.5; rmdir "${dir}/inside" 2> /dev/null; fi\n` +
      `[ -f "${dir}/served.tgz" ] || exit 22\ncp "${dir}/served.tgz" "$out"\n`
  );
  chmodSync(join(dir, 'bin', 'curl'), 0o755);
  // No pm2 on PATH: the install run must not need one
}

/** Build $dir/served.tgz from `entries` (name -> content, or {link}). */
function serve(entries, { raw } = {}) {
  const src = join(dir, 'src', 'a');
  rmSync(join(dir, 'src'), { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  for (const [name, v] of Object.entries(entries)) {
    const p = join(src, name);
    mkdirSync(dirname(p), { recursive: true });
    if (v && typeof v === 'object') symlinkSync(v.link, p);
    else {
      writeFileSync(p, v);
      chmodSync(p, 0o755);
    }
  }
  execFileSync('tar', ['-czPf', join(dir, 'served.tgz'), ...(raw ?? Object.keys(entries))], {
    cwd: src,
  });
}

const fakeSoloist = (version) => `#!/bin/sh\necho "soloist ${version} build 1 (20990101) (fake)"\n`;
const goodArchive = (version = '9.9.9') => ({
  soloist: fakeSoloist(version),
  'CHANGELOG.md': 'changes\n',
  'THIRD_PARTY_LICENSES.txt': 'licenses\n',
});

function run(args, { env = {}, input } = {}) {
  const r = spawnSync('bash', [join(dir, 'repo', 'scripts', 'install-spotify.sh'), ...args], {
    encoding: 'utf8',
    input,
    // Minimal environment, like a PM2 child
    env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

function runAsync(args) {
  return new Promise((resolve) => {
    const child = spawn('bash', [join(dir, 'repo', 'scripts', 'install-spotify.sh'), ...args], {
      env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin` },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ status, out }));
  });
}

/** $dir/served.tgz holding one file `soloist` of `size` zero bytes, written
 *  as a stream (a hand-made ustar header), so nothing that big hits the disk
 *  uncompressed. */
async function serveZeros(size) {
  const header = Buffer.alloc(512);
  const put = (off, str) => header.write(str, off, 'latin1');
  put(0, 'soloist');
  put(100, '0000755\0');
  put(108, '0000000\0');
  put(116, '0000000\0');
  put(124, size.toString(8).padStart(11, '0') + '\0');
  put(136, '00000000000\0');
  put(148, '        ');
  put(156, '0');
  put(257, 'ustar\0');
  put(263, '00');
  let sum = 0;
  for (const b of header) sum += b;
  put(148, sum.toString(8).padStart(6, '0') + '\0 ');
  const chunk = Buffer.alloc(1 << 20);
  async function* gen() {
    yield header;
    let left = size;
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      yield n === chunk.length ? chunk : chunk.subarray(0, n);
      left -= n;
    }
    yield Buffer.alloc((512 - (size % 512)) % 512);
    yield Buffer.alloc(1024);
  }
  await pipeline(
    Readable.from(gen()),
    createGzip({ level: 1 }),
    createWriteStream(join(dir, 'served.tgz'))
  );
}

/** True for any entry, a dangling symlink included (locks are symlinks to a pid). */
function present(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The pid of a process that has exited. */
const deadPid = () => spawnSync('true').pid;

/** A lock (a symlink to the holder's pid), as the installer writes it. */
function lock(pid, name = '.install-lock') {
  mkdirSync(spotify(), { recursive: true });
  symlinkSync(String(pid), spotify(name));
}

const spotify = (...p) => join(dir, 'repo', 'data', 'spotify', ...p);
const curlCalls = () =>
  existsSync(join(dir, 'curl-calls'))
    ? readFileSync(join(dir, 'curl-calls'), 'utf8').split('\n').length - 1
    : 0;

function installed() {
  return readFileSync(spotify('bin', 'soloist'), 'utf8');
}

describe('install-spotify.sh --update-binary', () => {
  test('installs the binary and its text files, mode 755, data dir 700', () => {
    setup();
    serve(goodArchive());
    const r = run(['--update-binary']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Installed soloist 9\.9\.9/);
    assert.equal(installed(), fakeSoloist('9.9.9'));
    assert.equal(statSync(spotify('bin', 'soloist')).mode & 0o777, 0o755);
    assert.equal(statSync(spotify()).mode & 0o777, 0o700);
    assert.ok(existsSync(spotify('bin', 'CHANGELOG.md')));
    // Nothing left behind
    const left = execFileSync('ls', ['-A', spotify()], { encoding: 'utf8' }).trim();
    assert.equal(left, 'bin');
  });

  test('same build again leaves the binary (and its mtime) alone', () => {
    setup();
    serve(goodArchive());
    assert.equal(run(['--update-binary']).status, 0);
    const before = statSync(spotify('bin', 'soloist')).mtimeMs;
    const r = run(['--update-binary']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /already the current build/);
    assert.equal(statSync(spotify('bin', 'soloist')).mtimeMs, before);
  });

  test('a newer build replaces the old one', () => {
    setup();
    serve(goodArchive('1.0.0'));
    assert.equal(run(['--update-binary']).status, 0);
    serve(goodArchive('2.0.0'));
    const r = run(['--update-binary']);
    assert.equal(r.status, 0, r.out);
    assert.equal(installed(), fakeSoloist('2.0.0'));
  });

  const keepsOld = (name, archive, pattern, raw) =>
    test(`${name}: fails and keeps the installed binary`, () => {
      setup();
      serve(goodArchive('1.0.0'));
      assert.equal(run(['--update-binary']).status, 0);
      if (archive) serve(archive, { raw });
      else rmSync(join(dir, 'served.tgz'));
      const r = run(['--update-binary']);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, pattern);
      assert.equal(installed(), fakeSoloist('1.0.0'));
      assert.deepEqual(
        execFileSync('ls', ['-A', spotify()], { encoding: 'utf8' }).trim().split('\n'),
        ['bin']
      );
    });

  keepsOld('download fails', null, /Download failed/);
  keepsOld(
    'new binary needs a newer glibc',
    { soloist: '#!/bin/sh\necho "soloist: version \\`GLIBC_2.38\' not found" >&2\nexit 1\n' },
    /Trixie/
  );
  keepsOld('new build already expired', { soloist: '#!/bin/sh\nexit 10\n' }, /expired/);
  keepsOld('no soloist in the archive', { 'other/soloist': fakeSoloist('3') }, /no soloist binary/);
  keepsOld(
    'too many entries',
    Object.fromEntries([
      ['soloist', fakeSoloist('3')],
      ...Array.from({ length: 120 }, (_, i) => [`f${i}`, 'x']),
    ]),
    /entries/
  );
  keepsOld('symlink entry', { soloist: { link: '/bin/sh' } }, /links or special files/);
  keepsOld(
    'path escaping the folder',
    { soloist: fakeSoloist('3'), '../evil': 'x' },
    /unexpected file name|outside its folder/,
    ['soloist', '../evil']
  );

  test('archive unpacking to more than 500 MB: refused before extraction, old binary kept', async () => {
    setup();
    serve(goodArchive('1.0.0'));
    assert.equal(run(['--update-binary']).status, 0);
    await serveZeros(510 * 1024 * 1024);
    const r = run(['--update-binary']);
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /unpacks to more than 500 MB/);
    assert.equal(installed(), fakeSoloist('1.0.0'));
    assert.deepEqual(
      execFileSync('ls', ['-A', spotify()], { encoding: 'utf8' }).trim().split('\n'),
      ['bin']
    );
  });

  test('another run holding the lock: refuses, changes nothing', () => {
    setup();
    serve(goodArchive('1.0.0'));
    assert.equal(run(['--update-binary']).status, 0);
    lock(process.pid);
    serve(goodArchive('2.0.0'));
    const r = run(['--update-binary']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /Another install-spotify\.sh is running/);
    assert.equal(installed(), fakeSoloist('1.0.0'));
  });

  test('runs that all find the same stale lock never install at the same time', async () => {
    setup();
    serve(goodArchive());
    writeFileSync(join(dir, 'slow'), '');
    for (let round = 0; round < 3; round++) {
      lock(deadPid());
      const results = await Promise.all(
        Array.from({ length: 6 }, () => runAsync(['--update-binary']))
      );
      for (const r of results) {
        if (r.status !== 0) assert.match(r.out, /Another install-spotify\.sh is running/, r.out);
      }
      assert.ok(
        results.some((r) => r.status === 0),
        'one run must win'
      );
      assert.ok(!present(join(dir, 'overlap')), 'two runs held the lock at once');
      assert.deepEqual(
        execFileSync('ls', ['-A', spotify()], { encoding: 'utf8' }).trim().split('\n'),
        ['bin']
      );
    }
    assert.equal(installed(), fakeSoloist('9.9.9'));
  });

  test('a takeover breaker left by a dead run: refused once and cleared, the next run works', () => {
    setup();
    serve(goodArchive());
    lock(deadPid());
    lock(deadPid(), '.install-lock.break');
    let r = run(['--update-binary']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /Another install-spotify\.sh is running/);
    assert.ok(!present(spotify('.install-lock.break')));
    r = run(['--update-binary']);
    assert.equal(r.status, 0, r.out);
    assert.ok(!present(spotify('.install-lock')));
  });

  test('a live takeover breaker is left alone', () => {
    setup();
    serve(goodArchive());
    lock(deadPid());
    lock(process.pid, '.install-lock.break');
    const r = run(['--update-binary']);
    assert.notEqual(r.status, 0);
    assert.equal(lstatSync(spotify('.install-lock.break')).isSymbolicLink(), true);
    assert.equal(curlCalls(), 0);
  });

  test('stale lock and download dir from a killed run are cleared', () => {
    setup();
    serve(goodArchive());
    lock(deadPid());
    mkdirSync(spotify('.download.abc123'));
    const r = run(['--update-binary']);
    assert.equal(r.status, 0, r.out);
    assert.ok(!existsSync(spotify('.download.abc123')));
    assert.ok(!present(spotify('.install-lock')));
  });
});

describe('install-spotify.sh API key', () => {
  test('a missing --key-file fails before anything changes', () => {
    setup();
    serve(goodArchive());
    const r = run(['--key-file', join(dir, 'nope')]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /not found or not readable/);
    assert.equal(curlCalls(), 0);
    assert.ok(!existsSync(spotify()));
  });

  test('--key-file is refused with --update-binary', () => {
    setup();
    const r = run(['--update-binary', '--key-file', join(dir, 'k')]);
    assert.notEqual(r.status, 0);
    assert.equal(curlCalls(), 0);
  });

  test('full install: key stored mode 600, never printed; second run downloads nothing', async (t) => {
    setup();
    const env = {};
    if (process.platform === 'linux') {
      // A PipeWire socket for the audio check
      const rt = join(dir, 'run');
      mkdirSync(rt);
      server = createServer();
      await new Promise((ok) => server.listen(join(rt, 'pipewire-0'), ok));
      env.XDG_RUNTIME_DIR = rt;
    } else if (process.platform !== 'darwin') {
      t.skip('Linux or macOS only');
      return;
    }
    serve(goodArchive());
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    let r = run(['--key-file', join(dir, 'key')], { env });
    assert.equal(r.status, 0, r.out);
    assert.equal(readFileSync(spotify('api-key'), 'utf8'), `${KEY}\n`);
    assert.equal(statSync(spotify('api-key')).mode & 0o777, 0o600);
    assert.ok(!r.out.includes(KEY), 'key printed');
    assert.match(readFileSync(join(dir, 'repo', 'config', 'config.yaml'), 'utf8'), /enabled: true/);
    assert.equal(curlCalls(), 1);

    r = run(['--key-file', join(dir, 'key')], { env });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /already installed/);
    assert.match(r.out, /API key in .* is unchanged/);
    assert.match(r.out, /already true/);
    assert.equal(curlCalls(), 1);
    assert.ok(!r.out.includes(KEY), 'key printed');
  });

  test('a key starting with - is refused (the backend would not use it)', async (t) => {
    setup();
    const env = {};
    if (process.platform === 'linux') {
      const rt = join(dir, 'run');
      mkdirSync(rt);
      server = createServer();
      await new Promise((ok) => server.listen(join(rt, 'pipewire-0'), ok));
      env.XDG_RUNTIME_DIR = rt;
    } else if (process.platform !== 'darwin') {
      t.skip('Linux or macOS only');
      return;
    }
    serve(goodArchive());
    writeFileSync(join(dir, 'key'), `-${KEY}\n`);
    const r = run(['--key-file', join(dir, 'key')], { env });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /not starting with -/);
    assert.ok(!r.out.includes(KEY));
    assert.ok(!existsSync(spotify('api-key')));
  });

  test('a key file that is not a key is refused without echoing it', async (t) => {
    setup();
    const env = {};
    if (process.platform === 'linux') {
      const rt = join(dir, 'run');
      mkdirSync(rt);
      server = createServer();
      await new Promise((ok) => server.listen(join(rt, 'pipewire-0'), ok));
      env.XDG_RUNTIME_DIR = rt;
    } else if (process.platform !== 'darwin') {
      t.skip('Linux or macOS only');
      return;
    }
    serve(goodArchive());
    writeFileSync(join(dir, 'key'), 'not a key; secret-ish words\n');
    const r = run(['--key-file', join(dir, 'key')], { env });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /does not hold a Soloist API key/);
    assert.ok(!r.out.includes('secret-ish'));
    assert.ok(!existsSync(spotify('api-key')));
  });
});
