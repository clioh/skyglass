// scripts/update.sh: which release --apply picks (the newest this mirror can
// verify, so a mirror that skipped a key rotation still updates), and the
// handover to the release's own update.sh.
// Run: npm run test:update
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { World, VERSIONS, UPDATE_SH, assertEnd } from './lib/world.mjs';

const { OLD, NEW } = VERSIONS;
const NEWER = '2.1.0';
let w;
afterEach(() => w?.cleanup());

/** sign(tarball, version) with a key this mirror doesn't have. */
function otherSigner(w, sign) {
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  return (tb, v) => sign(tb, v, other);
}

describe('picking a release', () => {
  test('the newest release is installed when its signature verifies', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const env = w.publish([
      { version: NEWER, tarball: w.release({ version: NEWER }), sign },
      { version: NEW, tarball: w.release(), sign },
    ]);
    const r = w.run(['--apply'], env);
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, {
      version: NEWER,
      marker: 'old',
      logLine: /Signature verified \(v2\.1\.0\)/,
    });
  });

  test('skipped a key rotation: installs the newest release its key verifies first', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const env = w.publish([
      { version: NEWER, tarball: w.release({ version: NEWER }), sign: otherSigner(w, sign) },
      { version: NEW, tarball: w.release(), sign },
    ]);
    const check = w.run(['--check'], env);
    assert.equal(check.status, 0, check.out);
    assert.match(check.out, /v2\.0\.0 available/);

    const r = w.run(['--apply'], env);
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, {
      version: NEW,
      marker: 'old',
      logLine:
        /Installing v2\.0\.0 first, the newest release signed by this mirror's key; v2\.1\.0 can follow/,
    });
    assert.match(
      w.updateLog(),
      /v2\.1\.0 can't be verified with this mirror's key \(Bad signature/
    );
  });

  test('no release verifies: the newest is refused and nothing changes', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const bad = otherSigner(w, sign);
    const env = w.publish([
      { version: NEWER, tarball: w.release({ version: NEWER }), sign: bad },
      { version: NEW, tarball: w.release(), sign: bad },
    ]);
    const r = w.run(['--apply'], env);
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /Bad signature: this file is not the signed v2\.1\.0 release/,
    });
  });

  test('an unsigned newest release is skipped for an older signed one', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const env = w.publish([
      { version: NEWER, tarball: w.release({ version: NEWER }) },
      { version: NEW, tarball: w.release(), sign },
    ]);
    const r = w.run(['--apply'], env);
    assert.equal(r.status, 0, r.out);
    assert.equal(w.version(), NEW);
    assert.match(w.updateLog(), /v2\.1\.0 can't be verified with this mirror's key \(not signed\)/);
  });

  test('releases no newer than the installed one are never picked', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const env = w.publish([
      { version: NEWER, tarball: w.release({ version: NEWER }), sign: otherSigner(w, sign) },
      { version: OLD, tarball: w.release({ version: OLD }), sign },
    ]);
    const r = w.run(['--apply'], env);
    assert.equal(r.status, 1, r.out);
    assert.equal(w.version(), OLD);
    assert.match(w.updateLog(), /Bad signature/);
  });
});

// The release's update.sh: this repo's, with a line that shows it ran
function releaseUpdateSh({ marker = true } = {}) {
  let sh = fs
    .readFileSync(UPDATE_SH, 'utf8')
    .replace('log_info "Extracting update..."', 'log_info "Extracting update (release copy)..."');
  if (!marker) sh = sh.replace(/^# skyglass-update-handoff-protocol: 1\n/m, '');
  return sh;
}

describe('handover to the release update.sh', () => {
  test("the release's own update.sh does the install", () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release({ extra: { 'scripts/update.sh': releaseUpdateSh() } });
    sign(tb);
    const r = w.run(['--apply-tarball', tb, '--sha256', w.sha256(tb), '--version', NEW]);
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Update complete!/ });
    const log = w.updateLog();
    assert.match(log, /Handing the install over to v2\.0\.0's update\.sh/);
    assert.match(log, /Extracting update \(release copy\)/);
    // checked twice: by the installed script, then again by the release's
    assert.equal(log.match(/Signature verified \(v2\.0\.0\)/g).length, 2);
    assert.doesNotMatch(log, /stale update lock/);
    assert.equal(w.exists('.update-lock'), false, 'lock released');
    assert.deepEqual(fs.readdirSync(w.env.TMPDIR), [], 'handover copy removed');
    assert.equal(
      fs.readFileSync(path.join(w.root, 'scripts/update.sh'), 'utf8'),
      releaseUpdateSh()
    );
  });

  test('a failed install by the release update.sh is rolled back by it', () => {
    w = new World();
    const tb = w.release({ extra: { 'scripts/update.sh': releaseUpdateSh() } });
    const r = w.run(['--apply-tarball', tb, '--version', NEW], {
      HEALTH_MODE: 'never',
      BAD_VERSION: NEW,
    });
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      logLine: /Extracting update \(release copy\)/,
    });
    assert.equal(w.exists('.update-lock'), false);
    assert.equal(
      fs.readFileSync(path.join(w.root, 'scripts/update.sh'), 'utf8'),
      fs.readFileSync(UPDATE_SH, 'utf8')
    );
  });

  test('no handover to a script without the protocol line', () => {
    w = new World();
    const tb = w.release({ extra: { 'scripts/update.sh': releaseUpdateSh({ marker: false }) } });
    const r = w.run(['--apply-tarball', tb, '--version', NEW]);
    assert.equal(r.status, 0, r.out);
    assert.equal(w.version(), NEW);
    assert.doesNotMatch(w.updateLog(), /Handing the install over|release copy/);
  });

  test('nothing is handed over before the installed key has checked the release', () => {
    w = new World();
    const sign = w.installReleaseKey();
    const tb = w.release({ extra: { 'scripts/update.sh': releaseUpdateSh() } });
    sign(tb, NEW, crypto.generateKeyPairSync('ed25519').privateKey);
    const r = w.run(['--apply-tarball', tb, '--version', NEW]);
    assert.equal(r.status, 1, r.out);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      started: 'never-stopped',
      logLine: /Bad signature/,
    });
    assert.doesNotMatch(w.updateLog(), /Handing the install over|release copy/);
  });

  test('a release update.sh identical to the installed one runs no handover', () => {
    w = new World();
    const r = w.run(['--apply-tarball', w.release(), '--version', NEW]);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(w.updateLog(), /Handing the install over/);
  });
});
