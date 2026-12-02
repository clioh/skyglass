/**
 * Release signatures: the same check as `scripts/release-signature.mjs verify`, which
 * scripts/update.sh runs again before installing (docs/UPDATES.md "Signed releases").
 *
 * `<asset>.sig` is one line of base64: an Ed25519 signature over
 * `skyglass-release-v1\nversion=<version>\nsha256=<hex>\n`, checked with the public key
 * this install already has (config/release-public-key.pem), never one from the download.
 */

import crypto from 'crypto';
import fs from 'fs';

export function releaseMessage(version: string, sha256: string): Buffer {
  return Buffer.from(`skyglass-release-v1\nversion=${version}\nsha256=${sha256}\n`, 'utf8');
}

/**
 * The installed public key (PEM), or null when this install predates signed releases
 * (no file). An empty or unreadable file is returned as-is and fails every check,
 * as update.sh does, rather than switching the check off.
 */
export function readReleasePublicKey(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
  }
}

export function verifyReleaseSignature(
  publicKeyPem: string,
  version: string,
  sha256: string,
  signatureB64: string
): boolean {
  try {
    const sig = Buffer.from(signatureB64.trim(), 'base64');
    if (sig.length !== 64) return false;
    const key = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, releaseMessage(version, sha256.toLowerCase()), key, sig);
  } catch {
    return false;
  }
}
