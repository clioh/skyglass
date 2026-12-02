#!/usr/bin/env node
//
// Release signatures (docs/UPDATES.md "Signed releases").
//
// A release tarball skyglass-vX.Y.Z.tar.gz ships with skyglass-vX.Y.Z.tar.gz.sig:
// one line of base64, an Ed25519 signature over
//
//   skyglass-release-v1\nversion=<X.Y.Z>\nsha256=<lowercase hex of the tarball>\n
//
// so a signature vouches for exactly one file under exactly one version (an old
// signed release can't be relabelled as a newer one). The mirror checks it with
// the public key it already has installed (config/release-public-key.pem), never
// with a key from the download.
//
// Usage:
//   node scripts/release-signature.mjs keygen <public-key-out.pem>
//       Writes the public key; prints the private key (PKCS8 PEM, base64 on one
//       line) on stdout for RELEASE_SIGNING_KEY. Store it in 1Password.
//   RELEASE_SIGNING_KEY=... node scripts/release-signature.mjs sign <tarball> <version>
//       Writes <tarball>.sig and checks it against config/release-public-key.pem.
//   node scripts/release-signature.mjs verify <public-key.pem> <sha256-hex> <version> <sig-file>
//       Exit 0 if the signature is valid, 1 if not (reason on stderr).
//   node scripts/release-signature.mjs releases <github-releases.json>
//       Prints "<version>\t<tarball url>" per published release (no drafts or
//       prereleases, X.Y.Z tags only), newest first. update.sh picks from these.
//
// No dependencies beyond node:crypto, so update.sh can run it on any install.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$/;

export function releaseMessage(version, sha256) {
  return Buffer.from(`skyglass-release-v1\nversion=${version}\nsha256=${sha256}\n`, 'utf8');
}

function die(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function checkArgs(version, sha256) {
  if (!VERSION_RE.test(version)) die(`Not a version: ${version}`);
  if (!/^[0-9a-f]{64}$/.test(sha256)) die(`Not a SHA-256: ${sha256}`);
}

export function verify(publicKeyPem, sha256, version, signatureB64) {
  const sig = Buffer.from(String(signatureB64).trim(), 'base64');
  if (sig.length !== 64) return false;
  const key = crypto.createPublicKey(publicKeyPem);
  return crypto.verify(null, releaseMessage(version, sha256), key, sig);
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'keygen') {
  const [pubOut] = args;
  if (!pubOut) die('Usage: release-signature.mjs keygen <public-key-out.pem>');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(pubOut, publicKey.export({ type: 'spki', format: 'pem' }));
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.stdout.write(`${Buffer.from(pem).toString('base64')}\n`);
} else if (cmd === 'sign') {
  const [tarball, version] = args;
  if (!tarball || !version) die('Usage: release-signature.mjs sign <tarball> <version>');
  const encoded = process.env.RELEASE_SIGNING_KEY;
  if (!encoded) die('RELEASE_SIGNING_KEY is not set');
  const sha256 = sha256File(tarball);
  checkArgs(version, sha256);
  const privateKey = crypto.createPrivateKey(
    Buffer.from(encoded.trim(), 'base64').toString('utf8')
  );
  const sig = crypto.sign(null, releaseMessage(version, sha256), privateKey).toString('base64');
  // Catch a secret that doesn't match the committed public key before mirrors do
  const pubFile =
    process.env.RELEASE_PUBLIC_KEY_FILE || path.join(ROOT, 'config/release-public-key.pem');
  if (!verify(fs.readFileSync(pubFile, 'utf8'), sha256, version, sig)) {
    die(`RELEASE_SIGNING_KEY does not match ${path.relative(ROOT, pubFile)}; not signing`);
  }
  fs.writeFileSync(`${tarball}.sig`, `${sig}\n`);
  process.stdout.write(`${tarball}.sig\n`);
} else if (cmd === 'verify') {
  const [pubFile, sha256, version, sigFile] = args;
  if (!sigFile)
    die('Usage: release-signature.mjs verify <public-key.pem> <sha256> <version> <sig-file>');
  checkArgs(version, sha256);
  let ok = false;
  try {
    ok = verify(
      fs.readFileSync(pubFile, 'utf8'),
      sha256,
      version,
      fs.readFileSync(sigFile, 'utf8')
    );
  } catch (error) {
    die(`Could not check the signature: ${error.message}`);
  }
  if (!ok) die(`Bad signature: this file is not the signed v${version} release`);
} else if (cmd === 'releases') {
  const [file] = args;
  if (!file) die('Usage: release-signature.mjs releases <github-releases.json>');
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    die(`Could not read the release list: ${error.message}`);
  }
  if (!Array.isArray(list)) die('The release list is not a JSON array');
  const parts = (v) => v.split('.').map(Number);
  const newerFirst = (a, b) => {
    const [x, y] = [parts(a.version), parts(b.version)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
    return 0;
  };
  list
    .filter((r) => r && !r.draft && !r.prerelease && typeof r.tag_name === 'string')
    .map((r) => ({
      version: r.tag_name.replace(/^v/, ''),
      url: (r.assets || [])
        .map((a) => a && a.browser_download_url)
        .find((u) => typeof u === 'string' && /^https:\/\/[^\s]+\.tar\.gz$/.test(u)),
    }))
    .filter((r) => /^[0-9]+\.[0-9]+\.[0-9]+$/.test(r.version) && r.url)
    .sort(newerFirst)
    .forEach((r) => process.stdout.write(`${r.version}\t${r.url}\n`));
} else if (cmd) {
  die(`Unknown command: ${cmd} (keygen | sign | verify | releases)`);
}
