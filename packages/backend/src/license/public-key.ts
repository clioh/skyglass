/**
 * Ed25519 public key the mirror uses to verify activation tokens
 * (docs/LICENSING.md "Activation token").
 *
 * This is the public half of LICENSE_SIGNING_KEY on Vercel (generated
 * 2026-11-14 with `node scripts/license-keygen.mjs`). Replacing the signing
 * key means replacing this and shipping an update: mirrors still on the old
 * key stop verifying new tokens.
 *
 * SKYGLASS_LICENSE_PUBLIC_KEY overrides it (local testing against
 * `vercel dev`): either the PEM itself or the PEM base64-encoded onto one line.
 */

export const LICENSE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVP3/z7+4xgG50yXUk5SpL+Qle2RQF7KDMQhJ5bhwhLg=
-----END PUBLIC KEY-----
`;

/** True while LICENSE_PUBLIC_KEY_PEM is a placeholder nobody holds the private half of. */
export const LICENSE_PUBLIC_KEY_IS_PLACEHOLDER = false;

/** The PEM to verify with: the env override when set, else the embedded key. */
export function getLicensePublicKeyPem(): string {
  const override = process.env.SKYGLASS_LICENSE_PUBLIC_KEY?.trim();
  if (!override) return LICENSE_PUBLIC_KEY_PEM;
  if (override.includes('-----BEGIN')) return override.replace(/\\n/g, '\n');
  return Buffer.from(override, 'base64').toString('utf8');
}

/** True when tokens are verified against the placeholder key (no override set). */
export function usingPlaceholderPublicKey(): boolean {
  return LICENSE_PUBLIC_KEY_IS_PLACEHOLDER && !process.env.SKYGLASS_LICENSE_PUBLIC_KEY?.trim();
}
