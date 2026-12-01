#!/usr/bin/env node
// Publishes an over-the-air update (EAS Update) to the builds of one eas.json profile:
//   npm run update:preview --workspace=packages/mobile -- "What changed"
//
// `eas update` bundles the JavaScript on this Mac and doesn't read the build profile's `env`,
// so this runs it with exactly the profile's EXPO_PUBLIC_* values (preview keeps the dev-only
// tools, production doesn't) and .env files off (EXPO_NO_DOTENV).
//
// Updates only reach builds with the same native code (runtimeVersion policy "fingerprint" in
// app.json): after adding a native module, changing app.json plugins or anything under ios/,
// make a new build (npm run build:preview).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const [profile, ...messageParts] = process.argv.slice(2);
const message = messageParts.join(' ').trim();
const eas = JSON.parse(readFileSync(path.join(mobileDir, 'eas.json'), 'utf8'));
const build = profile ? eas.build[profile] : undefined;
if (!build || !build.channel || !build.env) {
  console.error('Usage: publish-update.mjs <preview|production> "What changed"');
  process.exit(1);
}
if (!message) {
  console.error("Say what changed, for the update's history on expo.dev.");
  process.exit(1);
}

// Only the profile's values: none of this shell's EXPO_PUBLIC_* leak in.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith('EXPO_PUBLIC_'))
);
// One update per native platform: `--platform all` makes `expo export` bundle web too, which
// fails without react-native-web (the app has no web build).
// --environment is required without a prompt; it names EAS's hosted variables for the profile
// (none are set: the values from eas.json are the ones used).
for (const platform of ['ios', 'android']) {
  console.log(`\nPublishing the ${platform} update to channel "${build.channel}"...`);
  const result = spawnSync(
    'npx',
    [
      'eas-cli',
      'update',
      '--channel',
      build.channel,
      '--platform',
      platform,
      '--environment',
      profile,
      '--message',
      message,
      '--non-interactive',
    ],
    {
      cwd: mobileDir,
      stdio: 'inherit',
      env: { ...env, ...build.env, EXPO_NO_DOTENV: '1' },
    }
  );
  if (result.status !== 0) process.exit(result.status ?? 1);
}
