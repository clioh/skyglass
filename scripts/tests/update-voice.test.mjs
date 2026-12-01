// scripts/update.sh and the opt-in voice assistant: the venv and data/voice/
// are never touched by an update; when a release changes the voice
// requirements or models, scripts/install-voice.sh --refresh runs (stubbed
// here), and a failed refresh only warns, with the previous venv put back.
// Run: npm run test:update
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { World, VERSIONS, assertEnd } from './lib/world.mjs';

const { OLD, NEW } = VERSIONS;
let w;
afterEach(() => w?.cleanup());

// install-voice.sh stub of release <label> (old | new). VOICE_MODE = ok |
// fail (garbles the venv first, like a half-done pip) | hang (leaves a
// grandchild that writes into the venv later, then hangs) | old-fail (the
// restored tree's refresh fails). Files are replaced, not rewritten, as pip
// does (the snapshot is hardlinks).
const stub = (label) => `#!/bin/bash
m="$(cd "$(dirname "$0")/.." && pwd)/packages/voice/venv/marker"
echo "${label} $*" >> "$STUB_LOGS/install-voice.log"
mode="\${VOICE_MODE:-ok}"
[ "${label}" = old ] && { [ "$mode" = old-fail ] && exit 4; exit 0; }
case "$mode" in
  fail) rm -f "$m"; echo garbage > "$m"; exit 3 ;;
  hang) (sleep 3; rm -f "$m"; echo late > "$m") & sleep 60 ;;
  *) rm -f "$m"; echo new > "$m"; exit 0 ;;
esac
`;

function put(rel, content, mode) {
  const f = path.join(w.root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  if (mode) fs.chmodSync(f, mode);
}

/** A mirror with voice installed (or only its source, installed=false). */
function world({ installed = true } = {}) {
  w = new World();
  put('packages/voice/requirements.txt', 'engine==1.0\n');
  put('packages/voice/models.json', '{"v": 1}\n');
  put('packages/voice/listener.py', '# v1\n');
  put('scripts/install-voice.sh', stub('old'), 0o755);
  if (installed) {
    put('packages/voice/venv/bin/python', '#!/bin/sh\n', 0o755);
    put('packages/voice/venv/marker', 'old\n');
    put('data/voice/api-key', 'sk-ant-xxx\n', 0o600);
    put('data/voice/models/m.bin', 'model\n');
  }
}

function release({ requirements = 'engine==1.0\n', models = '{"v": 1}\n', ...opts } = {}) {
  return w.release({
    ...opts,
    extra: {
      'packages/voice/requirements.txt': requirements,
      'packages/voice/models.json': models,
      'packages/voice/listener.py': '# v2\n',
      'scripts/install-voice.sh': stub('new'),
    },
  });
}

const refreshes = () => w.stubLog('install-voice');
const voiceMarker = () => (w.read('packages/voice/venv/marker') || '').trim();
const keptVoiceData = () => {
  assert.equal(w.read('data/voice/api-key'), 'sk-ant-xxx\n');
  assert.equal(w.read('data/voice/models/m.bin'), 'model\n');
};

describe('update.sh with the voice assistant', () => {
  test('voice requirements unchanged: no refresh, venv and data/voice untouched', () => {
    world();
    const r = w.run(['--apply-tarball', release(), '--version', NEW]);
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Update complete!/ });
    assert.deepEqual(refreshes(), []);
    assert.equal(voiceMarker(), 'old');
    assert.equal(w.read('packages/voice/listener.py'), '# v2\n');
    keptVoiceData();
  });

  test('requirements changed: install-voice.sh --refresh runs once', () => {
    world();
    const r = w.run([
      '--apply-tarball',
      release({ requirements: 'engine==2.0\n' }),
      '--version',
      NEW,
    ]);
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Voice assistant refreshed/ });
    assert.deepEqual(refreshes(), ['new --refresh']);
    assert.equal(voiceMarker(), 'new');
    keptVoiceData();
  });

  test('models.json changed: refresh runs', () => {
    world();
    const r = w.run(['--apply-tarball', release({ models: '{"v": 2}\n' }), '--version', NEW]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refreshes(), ['new --refresh']);
  });

  test('voice not installed: never refreshed (no venv is created)', () => {
    world({ installed: false });
    const r = w.run([
      '--apply-tarball',
      release({ requirements: 'engine==2.0\n' }),
      '--version',
      NEW,
    ]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(refreshes(), []);
    assert.equal(w.exists('packages/voice/venv'), false);
  });

  test('refresh fails: the update still completes, previous venv put back', () => {
    world();
    const r = w.run(
      ['--apply-tarball', release({ requirements: 'engine==2.0\n' }), '--version', NEW],
      {
        VOICE_MODE: 'fail',
      }
    );
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Update complete!/ });
    assert.match(w.updateLog(), /Refreshing the voice assistant failed \(exit 3\)/);
    assert.match(
      w.updateLog(),
      /voice assistant is off until \.\/scripts\/install-voice\.sh is run/
    );
    assert.equal(voiceMarker(), 'old');
    keptVoiceData();
  });

  test('refresh hangs: the timeout stops its whole process group before the venv is put back', async () => {
    world();
    const r = w.run(
      ['--apply-tarball', release({ requirements: 'engine==2.0\n' }), '--version', NEW],
      {
        VOICE_MODE: 'hang',
        SKYGLASS_PIP_TIMEOUT: '1',
      }
    );
    assert.equal(r.status, 0, r.out);
    assertEnd(assert, w, { version: NEW, marker: 'old', logLine: /Update complete!/ });
    assert.match(w.updateLog(), /Refreshing the voice assistant failed/);
    // The grandchild would have written 3 s after starting
    await new Promise((ok) => setTimeout(ok, 3500));
    assert.equal(voiceMarker(), 'old', 'a leftover process wrote into the restored venv');
  });

  test('models changed, then a rollback: the restored tree fetches the previous models', () => {
    world();
    const r = w.run(['--apply-tarball', release({ models: '{"v": 2}\n' }), '--version', NEW], {
      HEALTH_MODE: 'never',
      BAD_VERSION: NEW,
    });
    assert.notEqual(r.status, 0);
    assertEnd(assert, w, {
      version: OLD,
      marker: 'old',
      logLine: /Voice assistant models restored/,
    });
    assert.deepEqual(refreshes(), ['new --refresh', 'old --refresh']);
    assert.equal(w.read('packages/voice/models.json'), '{"v": 1}\n');
  });

  test('models changed, rollback, previous models cannot be fetched: one clear warning', () => {
    world();
    const r = w.run(['--apply-tarball', release({ models: '{"v": 2}\n' }), '--version', NEW], {
      HEALTH_MODE: 'never',
      BAD_VERSION: NEW,
      VOICE_MODE: 'old-fail',
    });
    assert.notEqual(r.status, 0);
    assertEnd(assert, w, { version: OLD, marker: 'old', logLine: /Rolled back to v1\.0\.0/ });
    assert.match(
      w.updateLog(),
      /voice assistant is off until \.\/scripts\/install-voice\.sh is run/
    );
  });

  test('a rollback before the refresh ran fetches nothing', () => {
    world();
    const r = w.run(
      ['--apply-tarball', release({ models: '{"v": 2}\n', lockChanged: true }), '--version', NEW],
      {
        NPM_MODE: 'fail',
      }
    );
    assert.notEqual(r.status, 0);
    assertEnd(assert, w, { version: OLD, marker: 'old', logLine: /Rolled back to v1\.0\.0/ });
    assert.deepEqual(refreshes(), []);
  });

  test('requirements changed, then a rollback: venv restored, no model fetch', () => {
    world();
    const r = w.run(
      ['--apply-tarball', release({ requirements: 'engine==2.0\n' }), '--version', NEW],
      {
        HEALTH_MODE: 'never',
        BAD_VERSION: NEW,
      }
    );
    assert.notEqual(r.status, 0);
    assertEnd(assert, w, { version: OLD, marker: 'old', logLine: /Rolled back to v1\.0\.0/ });
    assert.deepEqual(refreshes(), ['new --refresh']);
    assert.equal(voiceMarker(), 'old');
    assert.equal(w.read('packages/voice/requirements.txt'), 'engine==1.0\n');
    assert.equal(w.read('packages/voice/listener.py'), '# v1\n');
    keptVoiceData();
  });
});
