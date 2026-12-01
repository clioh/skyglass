// scripts/reference-card.sh: writes cloud-init user-data and network-config to
// a stock Raspberry Pi OS boot partition (a temp directory here), and refuses
// anything that isn't one or that someone else already configured.
// Run: npm run test:update
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, test } from 'node:test';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'reference-card.sh');
const STOCK = '#cloud-config\n\n# Stock template\n#hostname: raspberrypi\n';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHJW2n test@example';

let dir;
afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

/** A fake boot partition; `files` overrides or (null) removes the stock ones. */
function card(files = {}) {
  dir = mkdtempSync(join(tmpdir(), 'reference-card-'));
  const all = {
    'config.txt': '',
    'meta-data': 'instance_id: rpios-image\n',
    'user-data': STOCK,
    'network-config': '# Stock template\n#network:\n',
    'key.pub': `${KEY}\n`,
    ...files,
  };
  for (const [name, content] of Object.entries(all)) {
    if (content !== null) writeFileSync(join(dir, name), content);
  }
}

function run(args, env = {}) {
  const r = spawnSync(
    '/bin/bash',
    [SCRIPT, dir, '--ssh-key', join(dir, 'key.pub'), '--timezone', 'America/Los_Angeles', ...args],
    { encoding: 'utf8', env: { ...process.env, SKYGLASS_WIFI_PASSWORD: '', ...env } }
  );
  return { status: r.status, out: r.stdout + r.stderr };
}

const read = (name) => readFileSync(join(dir, name), 'utf8');

describe('reference-card.sh', () => {
  test('writes the user, key, hostname and SSH to user-data', () => {
    card();
    const r = run([]);
    assert.equal(r.status, 0, r.out);
    const userData = read('user-data');
    assert.match(userData, /^#cloud-config\n/);
    assert.match(userData, /^hostname: "skyglass"$/m);
    assert.match(userData, /^timezone: "America\/Los_Angeles"$/m);
    assert.match(userData, /^user:\n {2}name: "skyglass"\n/m);
    assert.match(userData, /^ {2}lock_passwd: true$/m);
    assert.ok(userData.includes(`  ssh_authorized_keys:\n  - "${KEY}"\n`));
    assert.match(userData, /^- \[ systemctl, enable, --now, ssh \]$/m);
    // No WiFi asked for: the stock network-config stays
    assert.equal(read('network-config'), '# Stock template\n#network:\n');
    assert.match(r.out, /ssh -i .*key skyglass@skyglass\.local/);
  });

  test('writes WiFi with the name and password escaped', () => {
    card();
    const r = run(
      ['--wifi-ssid', 'Hangar "5" \\ WiFi', '--wifi-country', 'GB', '--user', 'pilot'],
      {
        SKYGLASS_WIFI_PASSWORD: 'pa"ss: w\\rd',
      }
    );
    assert.equal(r.status, 0, r.out);
    const net = read('network-config');
    assert.match(net, /^ {6}regulatory-domain: "GB"$/m);
    assert.ok(
      net.includes('        "Hangar \\"5\\" \\\\ WiFi":\n          password: "pa\\"ss: w\\\\rd"\n')
    );
    assert.match(read('user-data'), /name: "pilot"/);
    assert.ok(!r.out.includes('pa"ss'), 'the password is not printed');
  });

  test('reads the password from a file', () => {
    card({ 'wifi.txt': 'correct horse\r\nsecond line\n' });
    const r = run(['--wifi-ssid', 'Home', '--wifi-password-file', join(dir, 'wifi.txt')]);
    assert.equal(r.status, 0, r.out);
    assert.match(read('network-config'), /password: "correct horse"\n/);
  });

  test('--dry-run writes nothing and hides the password', () => {
    card();
    const r = run(['--wifi-ssid', 'Home', '--dry-run'], {
      SKYGLASS_WIFI_PASSWORD: 'hunter2hunter2',
    });
    assert.equal(r.status, 0, r.out);
    assert.equal(read('user-data'), STOCK);
    assert.match(r.out, /DRY-RUN: write .*network-config/);
    assert.match(r.out, /password: "\*{8}"/);
    assert.ok(!r.out.includes('hunter2'));
  });

  test('every run sets a new instance-id, so a card that has booted applies the settings', () => {
    card({ 'meta-data': '# stock\ndsmode: local\ninstance_id: rpios-image\n' });
    assert.equal(run([]).status, 0);
    const first = read('meta-data');
    assert.match(first, /^# stock\ndsmode: local\n/);
    assert.ok(!first.includes('instance_id'), first);
    const id = /^instance-id: (skyglass-\d{14}-\d+)$/m.exec(first)?.[1];
    assert.ok(id, first);

    assert.equal(run([]).status, 0);
    const second = read('meta-data');
    assert.equal(second.match(/^instance-id: /gm).length, 1, second);
    assert.equal(second.match(/Written by/g).length, 1, second);
    assert.ok(!second.includes(id), 'a second run changes the id');

    assert.equal(run(['--dry-run']).status, 0);
    assert.equal(read('meta-data'), second);
  });

  test('runs again over its own files, but not over someone else’s without --force', () => {
    card();
    assert.equal(run([]).status, 0);
    assert.equal(run(['--user', 'again']).status, 0);
    assert.match(read('user-data'), /name: "again"/);

    writeFileSync(join(dir, 'user-data'), '#cloud-config\nhostname: imager\n');
    const refused = run([]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.out, /already holds first-boot settings/);
    assert.match(read('user-data'), /hostname: imager/);
    assert.equal(run(['--force']).status, 0);
    assert.match(read('user-data'), /hostname: "skyglass"/);
  });

  test('refuses a volume that is not a cloud-init Raspberry Pi OS card', () => {
    card({ 'config.txt': null });
    assert.match(run([]).out, /doesn't look like a Raspberry Pi boot partition/);
    rmSync(dir, { recursive: true, force: true });

    card({ 'user-data': null, 'meta-data': null });
    const r = run([]);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /no cloud-init files/);
    assert.ok(!existsSync(join(dir, 'user-data')));
  });

  test('refuses bad input before writing', () => {
    card();
    for (const [args, message] of [
      [['--user', 'Root User'], /valid user name/],
      [['--hostname', 'sky_glass'], /valid hostname/],
      [['--wifi-country', 'usa'], /two-letter code/],
      [['--ssh-key', join(dir, 'config.txt')], /not an SSH public key/],
    ]) {
      const r = run(args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.out, message);
    }
    const short = run(['--wifi-ssid', 'Home'], { SKYGLASS_WIFI_PASSWORD: 'short' });
    assert.match(short.out, /8 to 63 characters/);
    assert.equal(read('user-data'), STOCK);
  });
});
