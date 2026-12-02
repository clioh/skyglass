// scripts/update.sh: signed releases (config/release-public-key.pem installed)
// and systemd units installed by an update and put back by a rollback.
// Run: npm run test:update
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { World, VERSIONS, assertEnd } from './lib/world.mjs';

const { OLD, NEW } = VERSIONS;
let w;
afterEach(() => w?.cleanup());

const apply = (tb, extra = []) => [
  '--apply-tarball',
  tb,
  '--sha256',
  w.sha256(tb),
  '--version',
  NEW,
  ...extra,
];

describe('signed releases', () => {
  test('a release signed by the installed key installs', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release();
    sign(tb);
    const r = w.run(apply(tb));
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, {
      version: NEW,
      marker: 'old',
      logLine: /Signature verified \(v2\.0\.0\)/,
    });
  });

  test('an unsigned release is refused before anything changes', () => {
    w = new World();
    w.installReleaseKey();
    const tb = w.release();
    const r = w.run(apply(tb));
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /is not signed/,
    });
  });

  test('a signature by another key is refused', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release();
    sign(tb, NEW, crypto.generateKeyPairSync('ed25519').privateKey);
    const r = w.run(apply(tb));
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /Bad signature/,
    });
  });

  test('a release signed as another version is refused (no relabelling)', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release();
    sign(tb, '1.5.0');
    const r = w.run(apply(tb));
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /Bad signature/,
    });
  });

  test('a signed tarball whose own VERSION differs from the signed version is refused', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release({ version: '1.5.0' }); // VERSION inside says 1.5.0
    sign(tb, NEW); // ...but it is signed (and offered) as 2.0.0
    const r = w.run(apply(tb));
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /not v2\.0\.0, the version it was signed as/,
    });
  });

  test('a tarball changed after signing is refused', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release();
    sign(tb);
    fs.appendFileSync(tb, 'x');
    const r = w.run(['--apply-tarball', tb, '--version', NEW]);
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /Bad signature/,
    });
  });

  test('--allow-unsigned (dev-deploy) installs without a signature', () => {
    w = new World();
    w.installReleaseKey();
    const tb = w.release();
    const r = w.run(apply(tb, ['--allow-unsigned']));
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /--allow-unsigned/ });
  });

  test('--apply downloads and checks <asset>.sig', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release();
    const json = path.join(w.dir, 'release.json');
    const sumFile = path.join(w.dir, 'release.sha256');
    fs.writeFileSync(
      json,
      `{\n"tag_name": "v${NEW}",\n"name": "SkyGlass v${NEW}",\n"browser_download_url": "https://example.test/skyglass-v${NEW}.tar.gz"\n}\n`
    );
    fs.writeFileSync(sumFile, `${w.sha256(tb)}  skyglass-v${NEW}.tar.gz\n`);
    const env = {
      GITHUB_REPO: 'x/y',
      GH_RELEASE_JSON: json,
      GH_TARBALL: tb,
      GH_SHA256_FILE: sumFile,
    };

    const unsigned = w.run(['--apply'], env);
    assert.equal(unsigned.status, 1, unsigned.out);
    assert.equal(w.version(), OLD);

    const r = w.run(['--apply'], { ...env, GH_SIG_FILE: sign(tb) });
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Signature verified/ });
  });
});

describe('systemd units', () => {
  test('changed units are installed and reloaded; unchanged ones are left alone', () => {
    w = new World();
    w.installUnits();
    const bootBefore = w.unit('skyglass-boot');
    const tb = w.release({
      extra: World.unitFiles({
        'skyglass-boot': 'boot v1',
        'skyglass-provision': 'provision v1',
        'skyglass-watchdog': 'watchdog v2',
      }),
    });
    const r = w.run(apply(tb));
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, {
      version: NEW,
      marker: 'old',
      logLine: /systemd units changed: skyglass-watchdog/,
    });
    assert.match(w.unit('skyglass-watchdog'), /watchdog v2/);
    assert.ok(
      w.unit('skyglass-watchdog').includes(`WorkingDirectory=${w.root}`),
      'rendered for this install'
    );
    assert.equal(w.unit('skyglass-boot'), bootBefore);
    const calls = w.stubLog('systemctl');
    assert.ok(calls.includes('daemon-reload'), calls.join('\n'));
    assert.ok(calls.includes('try-restart skyglass-watchdog.service'), calls.join('\n'));
    assert.equal(w.exists('.update-snapshot'), false, 'snapshots cleaned');
  });

  test('no unit changes: systemctl is never called', () => {
    w = new World();
    w.installUnits();
    const tb = w.release({
      extra: World.unitFiles({
        'skyglass-boot': 'boot v1',
        'skyglass-provision': 'provision v1',
        'skyglass-watchdog': 'watchdog v1',
      }),
    });
    const r = w.run(apply(tb));
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(w.stubLog('systemctl'), []);
  });

  test('a failed health check puts the previous units back', () => {
    w = new World();
    w.installUnits();
    const before = w.unit('skyglass-boot');
    const tb = w.release({
      extra: World.unitFiles({
        'skyglass-boot': 'boot v2',
        'skyglass-provision': 'provision v1',
        'skyglass-watchdog': 'watchdog v1',
      }),
    });
    const r = w.run(apply(tb), { HEALTH_MODE: 'never', BAD_VERSION: NEW });
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      logLine: /Restored the previous systemd units/,
    });
    assert.equal(w.unit('skyglass-boot'), before);
    assert.equal(w.stubLog('systemctl').filter((l) => l === 'daemon-reload').length, 2);
  });

  test('daemon-reload failing rolls the update back', () => {
    w = new World();
    w.installUnits();
    const before = w.unit('skyglass-provision');
    const tb = w.release({
      extra: World.unitFiles({
        'skyglass-boot': 'boot v1',
        'skyglass-provision': 'provision v2',
        'skyglass-watchdog': 'watchdog v1',
      }),
    });
    const r = w.run(apply(tb), { SYSTEMCTL_FAIL: 'daemon-reload' });
    assert.equal(r.status, 1, r.out);
    assert.equal(w.version(), OLD);
    assert.equal(w.unit('skyglass-provision'), before);
    assert.match(w.updateLog(), /Installing the changed systemd units failed/);
  });

  test('SIGKILL after the units changed: --recover puts them back', () => {
    w = new World();
    w.installUnits();
    const before = w.unit('skyglass-watchdog');
    const tb = w.release({
      extra: World.unitFiles({
        'skyglass-boot': 'boot v1',
        'skyglass-provision': 'provision v1',
        'skyglass-watchdog': 'watchdog v2',
      }),
    });
    // Units are installed before services start; the pm2 stub kills us there
    const r = w.run(apply(tb), { PM2_KILL_ON_START: '1' });
    assert.equal(r.signal ?? 'SIGKILL', 'SIGKILL');
    assert.match(w.unit('skyglass-watchdog'), /watchdog v2/);
    assert.equal(w.exists('.update-state'), true);
    const rec = w.run(['--recover']);
    assert.equal(rec.status, 0, rec.out);
    assert.equal(w.version(), OLD);
    assert.equal(w.unit('skyglass-watchdog'), before);
  });
});
