// scripts/install-voice.sh in a fake checkout: a stub base python whose
// "venv" logs pip calls instead of downloading, a stub listener/fetch_models,
// and a stub pm2. Covers install, idempotent re-runs, the API key file, every
// config.yaml shape, --check, --disable, --refresh, --remove-key, --uninstall
// and the refusals that must change nothing. Run: npm run test:update
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sk-ant-api03-TESTKEY_testkey-0123456789abcdefghijklmnopqrstuvwxyz';
// A python3 the installer accepts (3.11+, with ssl); the first on PATH may not be
const PY = (() => {
  const found = spawnSync('/bin/sh', ['-c', 'which -a python3 python3.13 python3.12 python3.11'], {
    encoding: 'utf8',
  }).stdout.split('\n');
  for (const p of found.filter(Boolean)) {
    const r = spawnSync(
      p,
      ['-c', 'import sys, ssl; assert sys.version_info >= (3, 11); print(sys.executable)'],
      {
        encoding: 'utf8',
      }
    );
    if (r.status === 0) return r.stdout.trim();
  }
  throw new Error('no python3 >= 3.11 with ssl on PATH');
})();
const supported =
  (process.platform === 'darwin' && process.arch === 'arm64') || process.platform === 'linux';

let dir;
let server;
afterEach(() => {
  server?.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const repo = (...p) => join(dir, 'repo', ...p);
const voice = (...p) => repo('data', 'voice', ...p);
const venv = (...p) => repo('packages', 'voice', 'venv', ...p);
const cfg = () => readFileSync(repo('config', 'config.yaml'), 'utf8');
const lines = (name) =>
  existsSync(join(dir, `${name}.log`))
    ? readFileSync(join(dir, `${name}.log`), 'utf8')
        .split('\n')
        .filter(Boolean)
    : [];

function put(p, content, mode) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  if (mode) chmodSync(p, mode);
}

async function setup({ config = 'voice:\n  enabled: false\n  wake_word: hey mirror\n' } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'install-voice-'));
  for (const f of ['install-voice.sh', 'lib/addon.sh']) {
    put(repo('scripts', f), readFileSync(join(SCRIPTS, f)), 0o755);
  }
  if (config !== null) put(repo('config', 'config.yaml'), config);
  const v = (f) => repo('packages', 'voice', f);
  put(v('requirements.txt'), 'numpy==2.1.0\n');
  put(v('models.json'), '{}\n');
  put(
    v('fetch_models.py'),
    `import os, sys
d = sys.argv[sys.argv.index('--models-dir') + 1]
open(${JSON.stringify(join(dir, 'fetch.log'))}, 'a').write(d + '\\n')
if os.environ.get('FETCH_FAIL'): sys.exit(1)
os.makedirs(d, exist_ok=True)
open(os.path.join(d, 'model.bin'), 'w').write('m')
`
  );
  put(
    v('listener.py'),
    `import json, os, sys
open(${JSON.stringify(join(dir, 'listener.log'))}, 'a').write(' '.join(sys.argv[1:]) + ' dir=' + os.environ.get('SKYGLASS_VOICE_DIR', '') + '\\n')
if '--check' in sys.argv:
    print('loading models...')
    print(json.dumps({'ok': not os.environ.get('CHECK_FAIL')}))
    sys.exit(1 if os.environ.get('CHECK_FAIL') else 0)
if '--list-devices' in sys.argv:
    print(os.environ.get('DEVICES', json.dumps({'inputs': [{'name': 'USB Mic'}], 'outputs': [{'name': 'HDMI'}]})))
`
  );

  const bin = join(dir, 'bin');
  // Base python: "-m venv DIR" makes a stub venv; everything else is real python
  put(
    join(bin, 'base-python'),
    `#!/bin/bash
if [ "$1" = -m ] && [ "$2" = venv ]; then
  mkdir -p "$3/bin" "$3/fakesite/pip"
  : > "$3/fakesite/pip/__init__.py"
  cat > "$3/bin/python" << 'EOF'
#!/bin/bash
here="$(cd "$(dirname "$0")/.." && pwd)"
if [ "$1" = -I ] && [ "$2" = -m ] && [ "$3" = pip ]; then
  echo "env=[$(env | grep '^PIP_' | sort | tr '\\n' ' ')] $*" >> "${join(dir, 'pip.log')}"
  [ -n "$FAKE_PIPSAY" ] && echo "$FAKE_PIPSAY" >&2
  exit "\${FAKE_PIPEXIT:-0}"
fi
PYTHONPATH="$here/fakesite" exec "${PY}" "$@"
EOF
  chmod 755 "$3/bin/python"
  exit 0
fi
exec "${PY}" "$@"
`,
    0o755
  );
  // pm2: logs calls; "describe skyglass-backend" succeeds with PM2_BACKEND=1
  put(
    join(bin, 'pm2'),
    `#!/bin/bash
echo "$*" >> "${join(dir, 'pm2.log')}"
case "$1" in
  describe) [ -n "$PM2_BACKEND" ] ;;
  pid) echo 0 ;;
  *) exit 0 ;;
esac
`,
    0o755
  );
  // python3 for the config.yaml edits: the same interpreter
  put(join(bin, 'python3'), `#!/bin/bash\nexec "${PY}" "$@"\n`, 0o755);
  // pipewire-alsa for the Linux check: installed unless DPKG_ALSA=missing
  put(
    join(bin, 'dpkg-query'),
    `#!/bin/bash\n[ "$DPKG_ALSA" = missing ] && { echo -n "unknown ok not-installed"; exit 0; }\necho -n "install ok installed"\n`,
    0o755
  );
  // PortAudio for the Linux check
  put(
    join(bin, 'ldconfig'),
    `#!/bin/bash\necho "\tlibportaudio.so.2 (libc6,AArch64) => /usr/lib/libportaudio.so.2"\n`,
    0o755
  );

  const env = {};
  if (process.platform === 'linux') {
    const rt = join(dir, 'run');
    mkdirSync(rt);
    server = createServer();
    await new Promise((ok) => server.listen(join(rt, 'pipewire-0'), ok));
    env.XDG_RUNTIME_DIR = rt;
  }
  return env;
}

function run(args, env = {}, input) {
  const r = spawnSync('bash', [repo('scripts', 'install-voice.sh'), ...args], {
    encoding: 'utf8',
    input,
    env: {
      PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
      HOME: dir,
      SKYGLASS_VOICE_BASE_PYTHON: join(dir, 'bin', 'base-python'),
      ...env,
    },
  });
  return { status: r.status, out: r.stdout + r.stderr };
}

const mode = (p) => statSync(p).mode & 0o777;

describe(
  'install-voice.sh install',
  { skip: !supported && 'Linux or Apple silicon macOS only' },
  () => {
    test('fresh install with --no-key: venv, pinned pip, models, check, enabled', async () => {
      const env = await setup();
      // pip settings from the environment must not reach pip
      const r = run(['--no-key'], {
        ...env,
        PIP_EXTRA_INDEX_URL: 'http://evil.test/simple',
        PIP_FIND_LINKS: '/tmp/evil',
        PIP_TRUSTED_HOST: 'evil.test',
        PIP_INDEX_URL: 'http://evil.test/simple',
        PIP_ONLY_BINARY: ':none:',
      });
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(venv('bin', 'python')));
      const pip = lines('pip');
      assert.equal(pip.length, 2, pip.join('\n'));
      for (const l of pip) {
        assert.match(l, /^env=\[PIP_CONFIG_FILE=\/dev\/null \] /);
        assert.match(l, /--only-binary :all: --index-url https:\/\/pypi\.org\/simple/);
        assert.doesNotMatch(l, /evil|http:\/\/|extra-index-url|piwheels/);
      }
      assert.match(pip[0], /--upgrade pip/);
      assert.match(pip[1], /-r \S+\/packages\/voice\/requirements\.txt/);
      assert.ok(existsSync(voice('models', 'model.bin')));
      assert.equal(mode(voice()), 0o700);
      assert.ok(!existsSync(voice('api-key')));
      // The backend's data dir is passed (macOS tmp resolves under /private)
      assert.match(lines('listener').join('\n'), /^--check dir=\/\S+\/repo\/data\/voice$/m);
      assert.match(cfg(), /^voice:\n {2}enabled: true\n {2}wake_word: hey mirror\n$/);
      assert.match(r.out, /Listener self-check passed: \{"ok": true\}/);
      assert.match(r.out, /Input: USB Mic/);
      assert.match(r.out, /"hey mirror, add milk to my shopping list"/);
      assert.match(r.out, /not running under PM2/);
      assert.deepEqual(readdirSync(voice()).sort(), ['models']);
    });

    test('a second run changes nothing and creates no new venv', async () => {
      const env = await setup();
      assert.equal(run(['--no-key'], env).status, 0);
      const before = statSync(venv('bin', 'python')).ino;
      const r = run(['--no-key'], env, '');
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /Python venv found/);
      assert.match(r.out, /voice\.enabled is already true/);
      assert.equal(statSync(venv('bin', 'python')).ino, before);
      assert.deepEqual(readdirSync(voice()).sort(), ['models']);
    });

    test('a broken venv is created again', async () => {
      const env = await setup();
      put(venv('bin', 'python'), '#!/bin/sh\nexit 1\n', 0o755);
      const r = run(['--no-key'], env);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /broken or too old; creating it again/);
    });

    test('--key-file: stored mode 600, never printed; same key again is unchanged', async () => {
      const env = await setup();
      put(join(dir, 'key'), `  ${KEY}\n`);
      let r = run(['--key-file', join(dir, 'key')], env);
      assert.equal(r.status, 0, r.out);
      assert.equal(readFileSync(voice('api-key'), 'utf8'), `${KEY}\n`);
      assert.equal(mode(voice('api-key')), 0o600);
      assert.ok(!r.out.includes(KEY), 'key printed');
      assert.ok(!r.out.includes('TESTKEY'), 'part of the key printed');
      r = run([`--key-file=${join(dir, 'key')}`], env);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /API key in .* is unchanged/);
      assert.ok(!r.out.includes(KEY));
      // A later run without a key keeps it
      r = run(['--no-key'], env);
      assert.match(r.out, /API key found/);
      assert.ok(existsSync(voice('api-key')));
    });

    for (const [name, content] of [
      ['not an Anthropic key', 'not a key; secret-ish words\n'],
      ['too short', 'sk-ant-secretish\n'],
      ['bad characters', `${KEY}é-secretish\n`],
    ]) {
      test(`a key file that is ${name} is refused before anything changes, not echoed`, async () => {
        const env = await setup();
        put(join(dir, 'key'), content);
        const r = run(['--key-file', join(dir, 'key')], env);
        assert.notEqual(r.status, 0);
        assert.match(r.out, /does not hold an Anthropic API key/);
        assert.ok(!r.out.includes('secretish'));
        assert.ok(!existsSync(venv()));
        assert.ok(!existsSync(voice()));
        assert.match(cfg(), /enabled: false/);
      });
    }

    test('no terminal and no --no-key: key prompt skipped, install still finishes', async () => {
      const env = await setup();
      const r = run([], env);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /No terminal to ask for an API key; skipped/);
    });

    test('a failing self-check leaves voice off', async () => {
      const env = await setup();
      const r = run(['--no-key'], { ...env, CHECK_FAIL: '1' });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /did not pass its self-check, so it was not turned on/);
      assert.match(r.out, /loading models/);
      assert.match(cfg(), /enabled: false/);
    });

    test('pip failing (network): voice stays off, a re-run picks up', async () => {
      const env = await setup();
      let r = run(['--no-key'], { ...env, FAKE_PIPEXIT: '1' });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /failed \(network\?\)/);
      assert.match(cfg(), /enabled: false/);
      assert.ok(!existsSync(voice('.install-lock')), 'lock released');
      r = run(['--no-key'], env);
      assert.equal(r.status, 0, r.out);
      assert.match(cfg(), /enabled: true/);
    });

    test('no microphone: warns, does not fail', async () => {
      const env = await setup();
      const r = run(['--no-key'], { ...env, DEVICES: '{"inputs": [], "outputs": []}' });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /No microphone found/);
      assert.match(r.out, /voice\.input_device/);
    });

    for (const bad of [
      '--extra-index-url http://evil.test/simple\nnumpy==1.0\n',
      '-r more.txt\n',
      '-c constraints.txt\n',
      '-e .\n',
      'numpy @ https://evil.test/numpy.whl\n',
      'git+https://evil.test/x\n',
      'file:///tmp/x.whl\n',
      'numpy>=1.0\n',
      'numpy\n',
    ]) {
      test(`requirements.txt line ${JSON.stringify(bad.split('\n')[0])} is refused`, async () => {
        const env = await setup();
        put(repo('packages', 'voice', 'requirements.txt'), bad);
        const r = run(['--no-key'], env);
        assert.notEqual(r.status, 0);
        assert.match(r.out, /may only pin packages \(name==version\), line 1: /);
        assert.ok(!existsSync(venv()));
      });
    }

    test('pins with comments, markers and --hash continuations are accepted', async () => {
      const env = await setup();
      put(
        repo('packages', 'voice', 'requirements.txt'),
        '# c\n\nnumpy==2.4.6 ; python_version >= "3.11"  # why\ncffi==2.1.1 \\\n    --hash=sha256:00ff\n'
      );
      const r = run(['--no-key'], env);
      assert.equal(r.status, 0, r.out);
    });

    test('no wheel for this platform: a readable error naming the package and Python', async () => {
      const env = await setup();
      const r = run(['--no-key'], {
        ...env,
        FAKE_PIPEXIT: '1',
        FAKE_PIPSAY: 'ERROR: No matching distribution found for sherpa-onnx==9.9.9',
      });
      assert.notEqual(r.status, 0);
      assert.match(
        r.out,
        /No prebuilt package \(wheel\) of sherpa-onnx==9\.9\.9 for Python 3\.\d+ on \S+ \S+, and SkyGlass does not build packages from source/
      );
      assert.match(cfg(), /enabled: false/);
    });

    test('Linux with PipeWire and no pipewire-alsa: the apt line asks for it', async (t) => {
      if (process.platform !== 'linux') return t.skip('Linux only');
      const env = await setup();
      const r = run(['--no-key'], { ...env, DPKG_ALSA: 'missing' });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /sudo apt install pipewire-alsa/);
      assert.ok(!existsSync(venv()));
    });

    test('a base python without ssl is refused before a venv is made', async () => {
      const env = await setup();
      const nossl = join(dir, 'bin', 'nossl-python');
      put(
        nossl,
        `#!/bin/bash\ncase "$*" in *'import ssl'*) exit 1 ;; esac\nexec "${PY}" "$@"\n`,
        0o755
      );
      const r = run(['--no-key'], { ...env, SKYGLASS_VOICE_BASE_PYTHON: nossl });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /has no ssl module/);
      assert.ok(!existsSync(venv()));
    });

    test('config.yaml missing: refused before anything is installed', async () => {
      const env = await setup({ config: null });
      const r = run(['--no-key'], env);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /Finish setting up the mirror first/);
      assert.ok(!existsSync(venv()));
    });

    test('another run holding the lock: refused, nothing changed', async () => {
      const env = await setup();
      mkdirSync(voice(), { recursive: true });
      symlinkSync(String(process.pid), voice('.install-lock'));
      const r = run(['--no-key'], env);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /Another install-voice\.sh is running/);
      assert.ok(!existsSync(venv()));
    });

    test('with the backend under PM2: restarted once, not again when nothing changed', async () => {
      const env = { ...(await setup()), PM2_BACKEND: '1' };
      // The stub backend never starts a listener: --disable needs none
      assert.equal(run(['--disable'], env).status, 0);
      assert.deepEqual(
        lines('pm2').filter((l) => l.startsWith('restart')),
        [],
        'already false: no restart'
      );
      writeFileSync(repo('config', 'config.yaml'), 'voice:\n  enabled: true\n');
      const r = run(['--disable'], env);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(
        lines('pm2').filter((l) => l.startsWith('restart')),
        ['restart skyglass-backend']
      );
    });
  }
);

describe('install-voice.sh --config-only', () => {
  const shapes = [
    [
      'no voice block',
      'airport: KSEA # home\n',
      'airport: KSEA # home\n\nvoice:\n  enabled: true\n',
    ],
    [
      'enabled: false with a comment',
      '# top\nvoice:\n  enabled: false # off for now\n  wake_word: hey mirror\nother: 1\n',
      '# top\nvoice:\n  enabled: true # off for now\n  wake_word: hey mirror\nother: 1\n',
    ],
    [
      'block without enabled',
      'voice:\n    wake_word: x\n',
      'voice:\n    enabled: true\n    wake_word: x\n',
    ],
    ['empty block', 'voice:\nb: 2\n', 'voice:\n  enabled: true\nb: 2\n'],
  ];
  for (const [name, before, after] of shapes) {
    test(name, async () => {
      await setup({ config: before });
      const r = run(['--config-only']);
      assert.equal(r.status, 0, r.out);
      assert.equal(cfg(), after);
      assert.ok(!existsSync(join(dir, 'pm2.log')), 'no restart');
    });
  }

  test('already true: left alone', async () => {
    await setup({ config: 'voice:\n  enabled: true\n' });
    const r = run(['--config-only']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /already true/);
  });

  test('inline voice: {...} is refused, file unchanged', async () => {
    await setup({ config: 'voice: {enabled: false}\n' });
    const r = run(['--config-only']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /written inline/);
    assert.equal(cfg(), 'voice: {enabled: false}\n');
    assert.ok(!existsSync(repo('config', 'config.yaml.voice-tmp')));
  });

  test('config.yaml missing: refused', async () => {
    await setup({ config: null });
    const r = run(['--config-only']);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /not found/);
  });

  test('mode flags are exclusive; --key-file only with an install', async () => {
    await setup();
    assert.match(run(['--config-only', '--disable']).out, /cannot be combined/);
    assert.match(run(['--check', '--key-file', '/x']).out, /only go with a full install/);
    assert.match(run(['--disable', '--yes']).out, /--yes only goes with --uninstall/);
    assert.match(cfg(), /enabled: false/);
  });
});

describe(
  'install-voice.sh after an install',
  { skip: !supported && 'Linux or Apple silicon macOS only' },
  () => {
    async function installed(withKey = true) {
      const env = await setup();
      if (withKey) put(join(dir, 'key'), `${KEY}\n`);
      const r = run(withKey ? ['--key-file', join(dir, 'key')] : ['--no-key'], env);
      assert.equal(r.status, 0, r.out);
      rmSync(join(dir, 'pip.log'));
      rmSync(join(dir, 'fetch.log'));
      return env;
    }

    test('--check: reports, never prints the key, writes nothing', async () => {
      const env = await installed();
      const listing = () => execFileSync('ls', ['-lAR', voice()], { encoding: 'utf8' });
      const before = listing();
      const conf = cfg();
      const r = run(['--check'], env);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /voice\.enabled: true/);
      assert.match(r.out, /API key: present/);
      assert.match(r.out, /self-check passed/);
      assert.match(r.out, /Input: USB Mic/);
      assert.ok(!r.out.includes(KEY));
      assert.equal(listing(), before);
      assert.equal(cfg(), conf);
      assert.ok(!existsSync(join(dir, 'pip.log')));
    });

    test('--check when not installed fails', async () => {
      await setup();
      const r = run(['--check']);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /Not installed/);
    });

    test('--refresh: pip + models + check, no config change, no restart', async () => {
      const env = { ...(await installed()), PM2_BACKEND: '1' };
      const conf = cfg();
      const r = run(['--refresh'], env);
      assert.equal(r.status, 0, r.out);
      assert.equal(lines('pip').length, 2);
      assert.equal(lines('fetch').length, 1);
      assert.equal(cfg(), conf);
      assert.deepEqual(
        lines('pm2').filter((l) => l.startsWith('restart')),
        []
      );
      assert.equal(readFileSync(voice('api-key'), 'utf8'), `${KEY}\n`);
    });

    test('--refresh with a failing check exits non-zero', async () => {
      const env = await installed();
      const r = run(['--refresh'], { ...env, CHECK_FAIL: '1' });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /failed its self-check after the refresh/);
    });

    test('--refresh when not installed fails without creating anything', async () => {
      const env = await setup();
      const r = run(['--refresh'], env);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /not installed/);
      assert.ok(!existsSync(venv()));
      assert.ok(!existsSync(voice()));
    });

    test('--disable: enabled false, files stay', async () => {
      const env = await installed();
      const r = run(['--disable'], env);
      assert.equal(r.status, 0, r.out);
      assert.match(cfg(), /enabled: false/);
      assert.ok(existsSync(venv('bin', 'python')));
      assert.ok(existsSync(voice('api-key')));
    });

    test('--remove-key deletes only the key', async () => {
      const env = await installed();
      let r = run(['--remove-key'], env);
      assert.equal(r.status, 0, r.out);
      assert.ok(!existsSync(voice('api-key')));
      assert.ok(existsSync(voice('models', 'model.bin')));
      r = run(['--remove-key'], env);
      assert.match(r.out, /No API key stored/);
    });

    test('--uninstall without --yes and no terminal: refused, nothing changed', async () => {
      const env = await installed();
      const r = run(['--uninstall'], env);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /--yes/);
      assert.ok(existsSync(venv()));
      assert.ok(existsSync(voice('api-key')));
      assert.match(cfg(), /enabled: true/);
    });

    test('--uninstall --yes: disabled, venv and data/voice gone, the rest kept', async () => {
      const env = await installed();
      const r = run(['--uninstall', '--yes'], env);
      assert.equal(r.status, 0, r.out);
      assert.match(cfg(), /^voice:\n {2}enabled: false\n {2}wake_word: hey mirror\n$/);
      assert.ok(!existsSync(venv()));
      assert.ok(!existsSync(voice()));
      assert.ok(existsSync(repo('data')));
      assert.ok(existsSync(repo('packages', 'voice', 'listener.py')));
      // And again: nothing left to do
      const again = run(['--uninstall', '--yes'], env);
      assert.equal(again.status, 0, again.out);
    });
  }
);

describe('lib/addon.sh addon_run_limited', () => {
  test('a timeout kills the whole process group, grandchildren included', async () => {
    dir = mkdtempSync(join(tmpdir(), 'addon-'));
    const flag = join(dir, 'late');
    const script = `set -euo pipefail
die() { echo "$1"; exit 1; }
log_warn() { :; }
. ${JSON.stringify(join(SCRIPTS, 'lib', 'addon.sh'))}
work() { (sleep 2; touch ${JSON.stringify(flag)}) & sleep 30; }
rc=0; addon_run_limited 1 ${JSON.stringify(join(dir, 'out'))} work || rc=$?
echo "rc=$rc"
`;
    const started = Date.now();
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    assert.match(r.stdout, /rc=124/, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 10000);
    await new Promise((ok) => setTimeout(ok, 2500));
    assert.ok(!existsSync(flag), 'a grandchild outlived the timeout');
  });
});
