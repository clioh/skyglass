// scripts/build-release-tarball.sh and scripts/dev-deploy.sh, in a fake repo
// with ssh, scp, npx and git stubbed: what goes into the tarball, and the
// exact commands a deploy runs on the mirror. Run: npm run test:update
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..');

let dir;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

function put(rel, content = '') {
  const path = join(dir, 'repo', rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function stub(name, body) {
  const path = join(dir, 'bin', name);
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A fake built repo with both scripts copied in, and stubbed tools on PATH. */
function repo({ built = true, sshStatus = 0 } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'dev-deploy-'));
  mkdirSync(join(dir, 'bin'));
  for (const name of ['build-release-tarball.sh', 'dev-deploy.sh']) {
    put(`scripts/${name}`);
    copyFileSync(join(SCRIPTS, name), join(dir, 'repo', 'scripts', name));
    chmodSync(join(dir, 'repo', 'scripts', name), 0o755);
  }
  put('package.json', '{"version":"1.2.3"}');
  for (const f of ['package-lock.json', 'turbo.json', 'LICENSE', 'docs/README.md']) put(f);
  for (const f of ['scripts/update.sh', 'scripts/setup-pi.sh', 'config/pm2.config.cjs']) put(f);
  put('packages/presence/requirements.txt');
  put('packages/presence/models/face_detection_yunet_2023mar.onnx');
  for (const f of ['install-voice.sh', 'install-spotify.sh', 'lib/addon.sh']) put(`scripts/${f}`);
  for (const f of ['scripts/release-signature.mjs', 'scripts/lib/systemd-units.sh']) put(f);
  put('config/release-public-key.pem');
  for (const f of ['listener.py', 'fetch_models.py', 'requirements.txt', 'models.json']) {
    put(`packages/voice/${f}`);
  }
  if (built) {
    put('packages/backend/dist/server.js');
    put('packages/frontend/dist/index.html');
  }
  // Must never ship
  put('config/config.yaml', 'airport: KSAN\n');
  put('packages/backend/node_modules/x/index.js');
  put('packages/presence/face_data/me.npy');
  put('packages/mobile/app.json');
  put('packages/website/index.html');
  put('packages/backend/.env', 'SECRET=1\n');
  put('packages/voice/venv/bin/python');
  put('data/voice/api-key', 'sk-ant-x\n');
  put('data/voice/models/m.bin');

  const log = join(dir, 'calls.log');
  stub('ssh', `echo "ssh $*" >> "${log}"; exit ${sshStatus}`);
  stub('scp', `echo "scp $*" >> "${log}"; cp "\${@: -2:1}" "${join(dir, 'uploaded.tar.gz')}"`);
  stub('npx', `echo "npx $*" >> "${log}"`);
  stub('git', 'case "$1" in rev-parse) echo abc1234 ;; status) echo " M file" ;; esac');
}

function run(script, args) {
  const r = spawnSync('/bin/bash', [join(dir, 'repo', 'scripts', script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir },
  });
  const log = join(dir, 'calls.log');
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { status: r.status, stdout: r.stdout.trim(), out: r.stdout + r.stderr, calls };
}

const list = (tarball) =>
  execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.replace(/^\.\//, ''));

describe('build-release-tarball.sh', () => {
  test('packs the device files with VERSION and a checksum, and no runtime state', () => {
    repo();
    const r = run('build-release-tarball.sh', ['1.2.3', join(dir, 'out')]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.stdout, /\/out\/skyglass-v1\.2\.3\.tar\.gz$/);
    const files = list(r.stdout);
    for (const f of [
      'VERSION',
      'package.json',
      'scripts/update.sh',
      'packages/backend/dist/server.js',
      'packages/voice/listener.py',
      'scripts/install-voice.sh',
      'scripts/lib/addon.sh',
      'scripts/release-signature.mjs',
      'config/release-public-key.pem',
    ]) {
      assert.ok(files.includes(f), f);
    }
    for (const f of files) {
      assert.doesNotMatch(
        f,
        /node_modules|face_data|packages\/(mobile|website)|config\.yaml|\.env$|venv|^data\/|api-key/
      );
    }
    assert.equal(
      execFileSync('tar', ['-xzOf', r.stdout, 'VERSION'], { encoding: 'utf8' }),
      '1.2.3\n'
    );
    const digest = createHash('sha256').update(readFileSync(r.stdout)).digest('hex');
    assert.equal(readFileSync(`${r.stdout}.sha256`, 'utf8'), `${digest}  skyglass-v1.2.3.tar.gz\n`);
    assert.ok(!existsSync(join(dir, 'repo', 'VERSION')), 'the working tree is not touched');
  });

  test('refuses an unbuilt tree and a bad version', () => {
    repo({ built: false });
    assert.match(run('build-release-tarball.sh', ['1.2.3', join(dir, 'out')]).out, /build first/);
    assert.match(
      run('build-release-tarball.sh', ['latest', join(dir, 'out')]).out,
      /Not a version/
    );
  });
});

describe('dev-deploy.sh', () => {
  test('builds, copies the tarball and installs it through update.sh', () => {
    repo();
    const r = run('dev-deploy.sh', ['--host', 'mirror.local', '--user', 'pilot']);
    assert.equal(r.status, 0, r.out);
    const [check, build, copy, install] = r.calls;
    assert.match(check, /^ssh .*pilot@mirror\.local test -x 'SkyGlass\/scripts\/update\.sh'$/);
    assert.match(
      build,
      /^npx turbo build --filter=@skyglass\/backend --filter=@skyglass\/frontend$/
    );
    const version = /skyglass-v(1\.2\.3-dev\.\d{14}\.abc1234\.dirty)\.tar\.gz/.exec(copy)?.[1];
    assert.ok(version, copy);
    assert.match(copy, new RegExp(`pilot@mirror\\.local:/tmp/skyglass-v${version}\\.tar\\.gz$`));
    const digest = createHash('sha256')
      .update(readFileSync(join(dir, 'uploaded.tar.gz')))
      .digest('hex');
    assert.ok(
      install.includes(
        `'SkyGlass/scripts/update.sh' --apply-tarball '/tmp/skyglass-v${version}.tar.gz' --sha256 '${digest}' --version '${version}' --allow-unsigned`
      ),
      install
    );
    assert.match(r.out, new RegExp(`mirror\\.local is running ${version}`));
  });

  test('--skip-build packs without building', () => {
    repo();
    const r = run('dev-deploy.sh', ['--skip-build']);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.calls.some((c) => c.startsWith('npx')));
    assert.match(r.calls[0], /skyglass@skyglass\.local/);
  });

  test('stops before building when the mirror is unreachable', () => {
    repo({ sshStatus: 255 });
    const r = run('dev-deploy.sh', []);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /Can't reach skyglass@skyglass\.local/);
    assert.equal(r.calls.length, 1);
  });

  test('refuses arguments that would break the remote command', () => {
    repo();
    assert.match(run('dev-deploy.sh', ['--dir', "x'; rm -rf ~"]).out, /--dir may only hold/);
    assert.match(run('dev-deploy.sh', ['--host', 'a b']).out, /Not a host name/);
  });
});
