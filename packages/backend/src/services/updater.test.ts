/**
 * In-app updater download hardening: real local HTTP server (fake GitHub API + assets),
 * temp project root, injected launcher. Simulates truncated, corrupted, stalled and
 * redirected downloads and checks nothing unverified is ever marked ready or installed.
 */

import http from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from 'crypto';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UpdateService,
  NO_CHECKSUM_MESSAGE,
  BAD_CHECKSUM_FILE_MESSAGE,
  CHECKSUM_MISMATCH_MESSAGE,
  VERIFY_FAILED_MESSAGE,
  NO_SIGNATURE_MESSAGE,
  BAD_SIGNATURE_MESSAGE,
  VERIFY_NETWORK_MESSAGE,
  RELEASE_INFO_MESSAGE,
  UPDATE_BUSY_MESSAGE,
  MAX_AUTO_INSTALL_ATTEMPTS,
  AUTO_INSTALL_RETRY_MS,
} from './updater.js';
import { releaseMessage } from './releaseSignature.js';
import {
  STALL_MESSAGE,
  TRUNCATED_MESSAGE,
  parseChecksum,
  assertAllowedUrl,
} from './updateDownload.js';

const VERSION = '2.0.0';
const ASSET = `skyglass-v${VERSION}.tar.gz`;
const PAYLOAD = randomBytes(256 * 1024);
const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let base: string;
let routes: Record<string, Handler>;
/** URLs the fake server was asked for, since the test began. */
let requests: string[];
let releaseAssets: () => Array<{ name: string; browser_download_url: string; size: number }>;

const serveTarball: Handler = (_req, res) => {
  res.writeHead(200, { 'Content-Length': PAYLOAD.length, 'Content-Type': 'application/gzip' });
  res.end(PAYLOAD);
};
const serveChecksum: Handler = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`${SHA}  ${ASSET}\n`);
};
const notFound: Handler = (_req, res) => {
  res.writeHead(404);
  res.end('not found');
};

const LIST_URL = '/repos/o/r/releases?per_page=20';
const LATEST_URL = '/repos/o/r/releases/latest';

const latestRelease = () => ({
  tag_name: `v${VERSION}`,
  name: `SkyGlass v${VERSION}`,
  body: 'notes',
  published_at: '2026-10-01T00:00:00Z',
  draft: false,
  prerelease: false,
  assets: releaseAssets(),
});

const json =
  (body: () => unknown): Handler =>
  (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body()));
  };

function healthyRoutes(): Record<string, Handler> {
  return {
    [LIST_URL]: json(() => [latestRelease()]),
    [LATEST_URL]: json(latestRelease),
    [`/dl/${ASSET}`]: serveTarball,
    [`/dl/${ASSET}.sha256`]: serveChecksum,
  };
}

function defaultAssets() {
  return [
    { name: ASSET, browser_download_url: `${base}/dl/${ASSET}`, size: PAYLOAD.length },
    { name: `${ASSET}.sha256`, browser_download_url: `${base}/dl/${ASSET}.sha256`, size: 100 },
  ];
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    (routes[req.url ?? ''] ?? notFound)(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let root: string;
let tempDir: string;
let launches: string[][];
let svc: UpdateService;

const finalPath = () => path.join(tempDir, `release-${VERSION}.tar.gz`);
const shaPath = () => `${finalPath()}.sha256`;
const partPath = () => `${finalPath()}.part`;
const tempFiles = () => (fs.existsSync(tempDir) ? fs.readdirSync(tempDir).sort() : []);

async function makeService() {
  const s = new UpdateService({
    projectRoot: root,
    tempDir,
    githubApiBase: base,
    updateScript: path.join(root, 'update.sh'),
    stallTimeoutMs: 300,
    connectTimeoutMs: 1000,
    launcher: async (_script, args) => {
      launches.push(args);
    },
  });
  await s.init({ checkInterval: 0, autoDownload: false, autoUpdate: false, githubRepo: 'o/r' });
  return s;
}

/** Check then download; returns the download result. */
async function checkAndDownload() {
  const status = await svc.checkForUpdates();
  expect(status.updateAvailable).toBe(true);
  return svc.downloadUpdate();
}

function expectNothingReady() {
  expect(svc.getStatus().downloadReady).toBe(false);
  expect(fs.existsSync(finalPath())).toBe(false);
  expect(fs.existsSync(shaPath())).toBe(false);
  expect(fs.existsSync(partPath())).toBe(false);
}

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  releaseAssets = defaultAssets;
  routes = healthyRoutes();
  requests = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-updater-'));
  tempDir = path.join(root, '.update-temp');
  fs.writeFileSync(path.join(root, 'VERSION'), '1.0.0\n');
  fs.writeFileSync(path.join(root, 'update.sh'), '#!/bin/sh\nexit 0\n');
  launches = [];
  svc = await makeService();
});

afterEach(() => {
  svc.stop();
  server.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('updater download: happy path', () => {
  it('downloads, verifies, renames atomically and records the digest', async () => {
    const result = await checkAndDownload();
    expect(result.success).toBe(true);
    const status = svc.getStatus();
    expect(status.downloadReady).toBe(true);
    expect(status.downloadProgress.phase).toBe('complete');
    expect(status.downloadProgress.percent).toBe(100);
    expect(fs.readFileSync(finalPath()).equals(PAYLOAD)).toBe(true);
    expect(fs.readFileSync(shaPath(), 'utf-8')).toBe(`${SHA}\n`);
    expect(tempFiles()).toEqual([`release-${VERSION}.tar.gz`, `release-${VERSION}.tar.gz.sha256`]);

    // A later check (and a fresh service, i.e. a restart) still sees it as ready.
    expect((await svc.checkForUpdates()).downloadReady).toBe(true);
    const restarted = await makeService();
    expect((await restarted.checkForUpdates()).downloadReady).toBe(true);
  });
});

describe('updater download: truncation', () => {
  it('rejects a connection dropped mid-body, then a retry succeeds', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length });
      res.write(PAYLOAD.subarray(0, PAYLOAD.length / 2), () => {
        setTimeout(() => res.socket?.destroy(), 20);
      });
    };
    const result = await checkAndDownload();
    expect(result).toEqual({ success: false, message: TRUNCATED_MESSAGE });
    expect(svc.getStatus().downloadProgress.phase).toBe('error');
    expectNothingReady();

    routes = healthyRoutes();
    const retry = await svc.downloadUpdate();
    expect(retry.success).toBe(true);
    expect(svc.getStatus().downloadReady).toBe(true);
  });

  it('rejects fewer bytes than Content-Length followed by a clean close', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length, Connection: 'close' });
      res.write(PAYLOAD.subarray(0, 1000), () => res.socket?.end());
    };
    const result = await checkAndDownload();
    expect(result).toEqual({ success: false, message: TRUNCATED_MESSAGE });
    expectNothingReady();
  });

  it('rejects a body without Content-Length that is shorter than the asset size', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200); // chunked, no Content-Length
      res.end(PAYLOAD.subarray(0, PAYLOAD.length - 10));
    };
    const result = await checkAndDownload();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/bytes but the release lists/);
    expectNothingReady();
  });

  it('rejects a Content-Length that disagrees with the asset size', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': 5000 });
      res.end(PAYLOAD.subarray(0, 5000));
    };
    const result = await checkAndDownload();
    expect(result.success).toBe(false);
    expectNothingReady();
  });
});

describe('updater download: integrity', () => {
  it('rejects corrupted bytes of the right length and removes them', async () => {
    const corrupted = Buffer.from(PAYLOAD);
    corrupted[1234] ^= 0xff;
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': corrupted.length });
      res.end(corrupted);
    };
    const result = await checkAndDownload();
    expect(result).toEqual({ success: false, message: CHECKSUM_MISMATCH_MESSAGE });
    expect(svc.getStatus().error).toBe(CHECKSUM_MISMATCH_MESSAGE);
    expectNothingReady();
  });

  it('refuses a release without a checksum asset', async () => {
    releaseAssets = () => defaultAssets().slice(0, 1);
    const result = await checkAndDownload();
    expect(result).toEqual({ success: false, message: NO_CHECKSUM_MESSAGE });
    expect(svc.getStatus().downloadProgress.error).toBe(NO_CHECKSUM_MESSAGE);
    expectNothingReady();
  });

  it('refuses a malformed checksum file', async () => {
    routes[`/dl/${ASSET}.sha256`] = (_req, res) => res.end('not-a-digest  file\n');
    const result = await checkAndDownload();
    expect(result).toEqual({ success: false, message: BAD_CHECKSUM_FILE_MESSAGE });
    expectNothingReady();
  });

  it('refuses a checksum file naming a different asset', async () => {
    routes[`/dl/${ASSET}.sha256`] = (_req, res) => res.end(`${SHA}  other.tar.gz\n`);
    const result = await checkAndDownload();
    expect(result.message).toBe(BAD_CHECKSUM_FILE_MESSAGE);
    expectNothingReady();
  });

  it('refuses when the checksum download 404s', async () => {
    delete routes[`/dl/${ASSET}.sha256`];
    const result = await checkAndDownload();
    expect(result.message).toBe(BAD_CHECKSUM_FILE_MESSAGE);
    expectNothingReady();
  });
});

describe('updater download: stalls', () => {
  it('aborts a stalled download with a clear message and can retry', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length });
      res.write(PAYLOAD.subarray(0, 4096)); // then nothing, connection left open
    };
    const started = Date.now();
    const result = await checkAndDownload();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result).toEqual({ success: false, message: STALL_MESSAGE });
    const status = svc.getStatus();
    expect(status.downloadProgress.phase).toBe('error');
    expect(status.downloadProgress.error).toBe(STALL_MESSAGE);
    expectNothingReady();

    routes = healthyRoutes();
    expect((await svc.downloadUpdate()).success).toBe(true);
  });

  it('times out when the server never sends headers', async () => {
    svc.setTimeouts({ connectTimeoutMs: 200 });
    routes[`/dl/${ASSET}`] = () => {
      /* never respond */
    };
    const result = await checkAndDownload();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Could not reach the update server/);
    expectNothingReady();
  });

  it('refuses a second concurrent download', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length });
      res.write(PAYLOAD.subarray(0, 10));
    };
    await svc.checkForUpdates();
    const first = svc.downloadUpdate();
    const second = await svc.downloadUpdate();
    expect(second).toEqual({ success: false, message: 'Download already in progress' });
    expect((await first).success).toBe(false);
  });
});

describe('updater download: HTTP status and redirects', () => {
  it.each([404, 500])('fails cleanly on tarball status %i', async (code) => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(code);
      res.end('nope');
    };
    const result = await checkAndDownload();
    expect(result.message).toBe(`Download failed with status ${code}`);
    expectNothingReady();
  });

  it('follows a 302 -> 302 -> 200 chain', async () => {
    releaseAssets = () => [
      { ...defaultAssets()[0], browser_download_url: `${base}/r1` },
      defaultAssets()[1],
    ];
    routes['/r1'] = (_req, res) => {
      res.writeHead(302, { Location: '/r2' });
      res.end();
    };
    routes['/r2'] = (_req, res) => {
      res.writeHead(302, { Location: `${base}/dl/${ASSET}` });
      res.end();
    };
    expect((await checkAndDownload()).success).toBe(true);
    expect(svc.getStatus().downloadReady).toBe(true);
  });

  it('rejects more than 5 redirects', async () => {
    releaseAssets = () => [
      { ...defaultAssets()[0], browser_download_url: `${base}/loop/0` },
      defaultAssets()[1],
    ];
    for (let i = 0; i < 10; i++) {
      routes[`/loop/${i}`] = (_req, res) => {
        res.writeHead(302, { Location: `/loop/${i + 1}` });
        res.end();
      };
    }
    const result = await checkAndDownload();
    expect(result.message).toBe('Too many redirects');
    expectNothingReady();
  });

  it('rejects a redirect to a non-loopback http URL without crashing', async () => {
    routes[`/dl/${ASSET}`] = (_req, res) => {
      res.writeHead(302, { Location: 'http://example.com/evil.tar.gz' });
      res.end();
    };
    const result = await checkAndDownload();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Refusing non-https/);
    expectNothingReady();
  });
});

describe('updater download: leftovers from a crash', () => {
  it('does not report a partial final tarball without .sha256 as ready, and re-downloads', async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(finalPath(), PAYLOAD.subarray(0, 5000));
    const status = await svc.checkForUpdates();
    expect(status.downloadReady).toBe(false);
    expect(fs.existsSync(finalPath())).toBe(false);
    expect((await svc.downloadUpdate()).success).toBe(true);
    expect(fs.readFileSync(finalPath()).equals(PAYLOAD)).toBe(true);
  });

  it('removes a leftover .part on init and never treats it as ready', async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(partPath(), PAYLOAD);
    svc = await makeService();
    expect(fs.existsSync(partPath())).toBe(false);
    expect((await svc.checkForUpdates()).downloadReady).toBe(false);
  });

  it('does not trust a .sha256 that does not match the tarball', async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(finalPath(), PAYLOAD);
    fs.writeFileSync(shaPath(), `${'0'.repeat(64)}\n`);
    expect((await svc.checkForUpdates()).downloadReady).toBe(false);
    expect(fs.existsSync(finalPath())).toBe(false);
    expect(fs.existsSync(shaPath())).toBe(false);
  });
});

describe('updater apply', () => {
  it('passes the verified digest to update.sh', async () => {
    expect((await checkAndDownload()).success).toBe(true);
    const result = await svc.applyUpdates();
    expect(result.success).toBe(true);
    expect(launches).toEqual([
      ['--apply-tarball', finalPath(), '--delay', '3', '--version', VERSION, '--sha256', SHA],
    ]);
  });

  it('refuses to launch when the tarball was corrupted on disk after download', async () => {
    expect((await checkAndDownload()).success).toBe(true);
    const fd = fs.openSync(finalPath(), 'r+');
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, 100);
    b[0] ^= 0x01;
    fs.writeSync(fd, b, 0, 1, 100);
    fs.closeSync(fd);

    const result = await svc.applyUpdates();
    expect(result).toEqual({ success: false, message: VERIFY_FAILED_MESSAGE });
    expect(launches).toEqual([]);
    expect(svc.getStatus().downloadReady).toBe(false);
    expect(fs.existsSync(finalPath())).toBe(false);
    expect(fs.existsSync(shaPath())).toBe(false);

    // Not stuck: applying again downloads afresh and launches with the digest.
    const again = await svc.applyUpdates();
    expect(again.success).toBe(true);
    expect(launches[0]).toContain(SHA);
  });
});

describe('updater: while update.sh runs', () => {
  it('refuses a download, which would clear the files update.sh is using', async () => {
    expect((await checkAndDownload()).success).toBe(true);
    expect((await svc.applyUpdates()).success).toBe(true);
    expect(await svc.downloadUpdate()).toEqual({
      success: false,
      message: 'Update already in progress',
    });
    expect(tempFiles()).toContain(`release-${VERSION}.tar.gz`);
  });

  it('reports a refusal and allows a retry when update.sh exits without restarting us', async () => {
    svc.stop();
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    svc = new UpdateService({
      projectRoot: root,
      tempDir,
      githubApiBase: base,
      updateScript: path.join(root, 'update.sh'),
      stallTimeoutMs: 300,
      connectTimeoutMs: 1000,
      launchWatchMs: 20,
      launcher: async (_script, args, { outLog }) => {
        launches.push(args);
        fs.appendFileSync(
          outLog,
          '[2026-12-01] \x1b[0;31m[ERROR]\x1b[0m Release v2.0.0 is not signed\n'
        );
        return 2 ** 22 + 12345; // no such process: it has already exited
      },
    });
    await svc.init({ checkInterval: 0, autoDownload: false, autoUpdate: false, githubRepo: 'o/r' });
    expect((await checkAndDownload()).success).toBe(true);
    expect((await svc.applyUpdates()).success).toBe(true);
    await vi.waitFor(() => expect(svc.getStatus().downloadProgress.phase).toBe('error'));
    expect(svc.getStatus().error).toBe(
      `Update to v${VERSION} was not installed: Release v2.0.0 is not signed`
    );
    // Not stuck "in progress": installing again downloads and launches afresh
    expect((await svc.applyUpdates()).success).toBe(true);
    expect(launches).toHaveLength(2);
  });
});

describe('updater: signed releases', () => {
  const keys = generateKeyPairSync('ed25519');
  const sigFor = (version: string, sha: string, key = keys.privateKey) =>
    edSign(null, releaseMessage(version, sha), key).toString('base64');
  let sigBody: string;

  beforeEach(() => {
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'config', 'release-public-key.pem'),
      keys.publicKey.export({ type: 'spki', format: 'pem' })
    );
    sigBody = `${sigFor(VERSION, SHA)}\n`;
    routes[`/dl/${ASSET}.sig`] = (_req, res) => res.end(sigBody);
    releaseAssets = () => [
      ...defaultAssets(),
      { name: `${ASSET}.sig`, browser_download_url: `${base}/dl/${ASSET}.sig`, size: 89 },
    ];
  });

  it('keeps the signature and passes it to update.sh', async () => {
    expect((await checkAndDownload()).success).toBe(true);
    expect(tempFiles()).toContain(`release-${VERSION}.tar.gz.sig`);
    expect((await svc.applyUpdates()).success).toBe(true);
    expect(launches[0].slice(-2)).toEqual(['--signature', `${finalPath()}.sig`]);
  });

  it('refuses a release without a signature before downloading it', async () => {
    releaseAssets = defaultAssets;
    expect(await checkAndDownload()).toEqual({ success: false, message: NO_SIGNATURE_MESSAGE });
    expectNothingReady();
  });

  it('refuses a signature by another key', async () => {
    sigBody = sigFor(VERSION, SHA, generateKeyPairSync('ed25519').privateKey);
    expect(await checkAndDownload()).toEqual({ success: false, message: BAD_SIGNATURE_MESSAGE });
    expectNothingReady();
  });

  it('refuses a signature made for another version', async () => {
    sigBody = sigFor('1.9.0', SHA);
    expect(await checkAndDownload()).toEqual({ success: false, message: BAD_SIGNATURE_MESSAGE });
    expectNothingReady();
  });

  it('does not launch when the saved signature was removed after download', async () => {
    expect((await checkAndDownload()).success).toBe(true);
    fs.rmSync(`${finalPath()}.sig`);
    expect(await svc.applyUpdates()).toEqual({ success: false, message: VERIFY_FAILED_MESSAGE });
    expect(launches).toEqual([]);
  });
});

describe('updater: picking the release to offer', () => {
  const installedKey = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519');
  const listRequests = () => requests.filter((u) => u === LIST_URL).length;

  /** Publishes release v<version> (same payload) signed by `key`, or unsigned. */
  function release(
    version: string,
    key: typeof installedKey | null,
    extra: { draft?: boolean; prerelease?: boolean } = {}
  ) {
    const asset = `skyglass-v${version}.tar.gz`;
    routes[`/dl/${asset}`] = serveTarball;
    routes[`/dl/${asset}.sha256`] = (_req, res) => res.end(`${SHA}  ${asset}\n`);
    const assets = [
      { name: asset, browser_download_url: `${base}/dl/${asset}`, size: PAYLOAD.length },
      { name: `${asset}.sha256`, browser_download_url: `${base}/dl/${asset}.sha256`, size: 100 },
    ];
    if (key) {
      const sig = edSign(null, releaseMessage(version, SHA), key.privateKey).toString('base64');
      routes[`/dl/${asset}.sig`] = (_req, res) => res.end(`${sig}\n`);
      assets.push({
        name: `${asset}.sig`,
        browser_download_url: `${base}/dl/${asset}.sig`,
        size: 89,
      });
    }
    return {
      tag_name: `v${version}`,
      name: `SkyGlass v${version}`,
      body: `notes ${version}`,
      published_at: '2026-10-01T00:00:00Z',
      draft: extra.draft ?? false,
      prerelease: extra.prerelease ?? false,
      assets,
    };
  }

  function installKey() {
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'config', 'release-public-key.pem'),
      installedKey.publicKey.export({ type: 'spki', format: 'pem' })
    );
  }

  /** Serves the listing (in this order, to check the updater sorts it). */
  function list(...releases: Array<ReturnType<typeof release>>) {
    routes[LIST_URL] = json(() => releases);
    delete routes[LATEST_URL]; // the listing is used, not /latest
  }

  it('takes the newest release when it verifies', async () => {
    installKey();
    list(
      release('1.5.0', installedKey),
      release('3.0.0', installedKey),
      release('2.0.0', installedKey)
    );
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({
      updateAvailable: true,
      latestVersion: '3.0.0',
      error: undefined,
    });
    expect(status.newerVersion).toBeUndefined();
    // Only the newest was pre-verified; no tarball fetched during the check
    expect(requests.filter((u) => u.endsWith('.sig'))).toEqual(['/dl/skyglass-v3.0.0.tar.gz.sig']);
    expect(requests.some((u) => u.endsWith('.tar.gz'))).toBe(false);
  });

  it('after a key rotation it takes the newest release the installed key verifies', async () => {
    installKey();
    // 3.0.0 is signed with the new key; 2.0.0 is the rotation release, signed with ours
    list(
      release('3.0.0', otherKey),
      release('2.0.0', installedKey),
      release('1.5.0', installedKey),
      release('0.9.0', installedKey)
    );
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({
      updateAvailable: true,
      latestVersion: '2.0.0',
      newerVersion: '3.0.0',
      releaseNotes: 'notes 2.0.0',
      error: undefined,
    });

    // The download still checks the tarball and the signature, and installs 2.0.0
    expect((await svc.downloadUpdate()).success).toBe(true);
    expect(tempFiles()).toEqual([
      'release-2.0.0.tar.gz',
      'release-2.0.0.tar.gz.sha256',
      'release-2.0.0.tar.gz.sig',
    ]);
    expect((await svc.applyUpdates()).success).toBe(true);
    expect(launches[0]).toEqual(expect.arrayContaining(['--version', '2.0.0', '--sha256', SHA]));
  });

  it('refuses when no release verifies, with the bad-signature message for the newest', async () => {
    installKey();
    list(release('3.0.0', otherKey), release('2.0.0', otherKey));
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({
      updateAvailable: true,
      latestVersion: '3.0.0',
      error: undefined,
    });
    expect(status.newerVersion).toBeUndefined();
    expect(await svc.downloadUpdate()).toEqual({ success: false, message: BAD_SIGNATURE_MESSAGE });
    expect(svc.getStatus().downloadReady).toBe(false);
    expect(tempFiles()).toEqual([]);
  });

  it('refuses an unsigned newest release with the not-signed message when none verify', async () => {
    installKey();
    list(release('3.0.0', null), release('2.0.0', otherKey));
    expect((await svc.checkForUpdates()).latestVersion).toBe('3.0.0');
    expect(await svc.downloadUpdate()).toEqual({ success: false, message: NO_SIGNATURE_MESSAGE });
  });

  it('skips a candidate it cannot fetch and takes the next one that verifies', async () => {
    installKey();
    list(release('3.0.0', installedKey), release('2.0.0', installedKey));
    delete routes['/dl/skyglass-v3.0.0.tar.gz.sig'];
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ latestVersion: '2.0.0', newerVersion: '3.0.0' });
  });

  it('reports a network error when every candidate failed to fetch', async () => {
    installKey();
    svc.setConfig({ autoDownload: true });
    list(release('3.0.0', installedKey), release('2.0.0', installedKey));
    delete routes['/dl/skyglass-v3.0.0.tar.gz.sha256'];
    delete routes['/dl/skyglass-v2.0.0.tar.gz.sig'];
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ latestVersion: '3.0.0', error: VERIFY_NETWORK_MESSAGE });
    expect(status.downloadReady).toBe(false);
    // No auto-download of a release that could not be verified
    expect(requests.some((u) => u.endsWith('.tar.gz'))).toBe(false);
  });

  it('takes the newest without checking signatures when no key is installed', async () => {
    list(release('2.0.0', installedKey), release('3.0.0', otherKey));
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ latestVersion: '3.0.0', updateAvailable: true });
    expect(status.newerVersion).toBeUndefined();
    expect(requests.some((u) => u.endsWith('.sig'))).toBe(false);
  });

  it('ignores drafts, prereleases and releases without a tarball', async () => {
    installKey();
    const noTarball = { ...release('5.0.0', installedKey), assets: [] };
    list(
      release('4.0.0', installedKey, { draft: true }),
      release('3.5.0', installedKey, { prerelease: true }),
      noTarball,
      release('2.0.0', installedKey)
    );
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ latestVersion: '2.0.0', updateAvailable: true });
    expect(status.newerVersion).toBeUndefined();
  });

  it('is up to date when no listed release is newer than the installed one', async () => {
    installKey();
    list(release('0.9.0', otherKey), release('1.0.0', installedKey));
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ updateAvailable: false, latestVersion: '1.0.0' });
    expect(requests.some((u) => u.endsWith('.sig'))).toBe(false);
  });

  it('falls back to releases/latest when the listing fails', async () => {
    installKey();
    routes = healthyRoutes();
    delete routes[LIST_URL];
    routes[LATEST_URL] = json(() => release('2.0.0', installedKey));
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({
      updateAvailable: true,
      latestVersion: '2.0.0',
      error: undefined,
    });
    expect(listRequests()).toBe(1);
    expect(requests).toContain(LATEST_URL);
    expect((await svc.downloadUpdate()).success).toBe(true);
  });

  it('falls back to releases/latest when the listing is not JSON', async () => {
    routes[LIST_URL] = (_req, res) => res.end('<html>rate limited</html>');
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ updateAvailable: true, latestVersion: VERSION });
    expect(requests).toContain(LATEST_URL);
  });
});

describe('updater settings', () => {
  const configFile = () => path.join(root, 'data', 'update-config.json');

  it('auto-installs through the verified apply path when autoUpdate is on', async () => {
    svc.setConfig({ autoUpdate: true }); // autoDownload stays off
    await svc.checkForUpdates();
    expect(launches).toEqual([
      ['--apply-tarball', finalPath(), '--delay', '3', '--version', VERSION, '--sha256', SHA],
    ]);
  });

  it('only downloads when autoUpdate is off', async () => {
    svc.setConfig({ autoUpdate: false, autoDownload: true });
    await svc.checkForUpdates();
    expect(svc.getStatus().downloadReady).toBe(true);
    expect(launches).toEqual([]);
  });

  it('persists phone settings and loads them on the next start', async () => {
    svc.setConfig({ autoUpdate: true, checkInterval: 12 });
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8'))).toEqual({
      autoUpdate: true,
      autoDownload: false,
      checkInterval: 12,
    });
    svc.stop();

    const restarted = new UpdateService({ projectRoot: root, tempDir });
    await restarted.init({ checkInterval: 0 });
    restarted.stop();
    expect(restarted.getConfig()).toMatchObject({ autoUpdate: true, autoDownload: false });
    expect(restarted.getStatus().autoUpdateEnabled).toBe(true);
  });

  it('keeps settings the request left out', () => {
    svc.setConfig({ autoUpdate: true });
    svc.setConfig({ autoDownload: true });
    expect(svc.getConfig()).toMatchObject({ autoUpdate: true, autoDownload: true });
  });

  it('ignores a damaged settings file', async () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), '{"autoUpdate": "yes", "checkInterval": 9999');
    const s = new UpdateService({ projectRoot: root, tempDir });
    await s.init({ checkInterval: 0 });
    s.stop();
    expect(s.getConfig()).toMatchObject({ autoUpdate: false, autoDownload: true });
  });
});

/** A running process that looks like update.sh, holding the update lock. */
async function fakeUpdateScriptHoldingLock(): Promise<ChildProcess> {
  const script = path.join(root, 'fake', 'update.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, 'sleep 30\n');
  const child = spawn('/bin/sh', [script], { stdio: 'ignore' });
  fs.mkdirSync(path.join(root, '.update-lock'), { recursive: true });
  fs.writeFileSync(path.join(root, '.update-lock', 'pid'), `${child.pid}\n`);
  // until the fork has exec'd the shell, ps still shows node
  await vi.waitFor(() =>
    expect(
      execFileSync('ps', ['-p', String(child.pid), '-o', 'command='], { encoding: 'utf8' })
    ).toContain('update.sh')
  );
  return child;
}

describe('updater: across the restart an install brings', () => {
  const attemptFile = () => path.join(root, 'data', 'update-attempt.json');
  const outLog = () => path.join(root, 'logs', 'update-output.log');
  let sleeper: ChildProcess | null = null;

  afterEach(() => {
    sleeper?.kill();
    sleeper = null;
  });

  /** A new backend process on the same install (what update.sh's restart gives). */
  async function restart(extra: { launchWatchMs?: number } = {}) {
    svc.stop();
    svc = new UpdateService({
      projectRoot: root,
      tempDir,
      githubApiBase: base,
      updateScript: path.join(root, 'update.sh'),
      stallTimeoutMs: 300,
      connectTimeoutMs: 1000,
      launchWatchMs: extra.launchWatchMs ?? 20,
      launcher: async (_script, args, { outLog: log }) => {
        launches.push(args);
        fs.appendFileSync(log, `[INFO] applying ${args[5]}\n`);
      },
    });
    await svc.init({ checkInterval: 0, autoDownload: false, autoUpdate: true, githubRepo: 'o/r' });
  }

  /** Auto-install launches update.sh, which then rolls back and restarts us. */
  async function installThenRollBack() {
    await svc.checkForUpdates();
    fs.appendFileSync(
      outLog(),
      '\x1b[0;31m[ERROR]\x1b[0m Health check failed: backend did not answer\n' +
        '\x1b[0;31m[ERROR]\x1b[0m Rolling back (Health check failed: backend did not answer): restoring previous version v1.0.0...\n' +
        '[WARN] Rolled back to v1.0.0\n'
    );
    await restart(); // VERSION is still 1.0.0
  }

  it('does not reinstall a rolled-back release on every restart, and says why', async () => {
    svc.setConfig({ autoUpdate: true });
    fs.mkdirSync(path.dirname(outLog()), { recursive: true });
    fs.writeFileSync(outLog(), '[ERROR] an old failure from last month\n');
    await installThenRollBack();
    expect(launches).toHaveLength(1);

    const expected =
      'Update to v2.0.0 was not installed: Health check failed: backend did not answer; ' +
      'SkyGlass went back to v1.0.0';
    expect(svc.getStatus().error).toBe(expected);
    // The start-up check finds the download still there but does not install it again
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({ updateAvailable: true, downloadReady: true, error: expected });
    expect(launches).toHaveLength(1);
    // Another restart (e.g. a power cut) still knows
    await restart();
    await svc.checkForUpdates();
    expect(launches).toHaveLength(1);
    expect(svc.getStatus().error).toBe(expected);
  });

  it('retries a failed release automatically only after a wait, and a few times at most', async () => {
    svc.setConfig({ autoUpdate: true });
    /** Time passes (the backend restarts at some point, too). */
    const age = async () => {
      const a = JSON.parse(fs.readFileSync(attemptFile(), 'utf-8'));
      a.lastAttempt -= AUTO_INSTALL_RETRY_MS + 1000;
      fs.writeFileSync(attemptFile(), JSON.stringify(a));
      await restart();
    };
    await installThenRollBack();
    for (let i = 2; i <= MAX_AUTO_INSTALL_ATTEMPTS; i++) {
      await age();
      await installThenRollBack();
      expect(launches).toHaveLength(i);
    }
    await age();
    await svc.checkForUpdates();
    expect(launches).toHaveLength(MAX_AUTO_INSTALL_ATTEMPTS);
    // Installing by hand is still possible, and clears the old error
    expect((await svc.applyUpdates()).success).toBe(true);
    expect(launches).toHaveLength(MAX_AUTO_INSTALL_ATTEMPTS + 1);
    expect(svc.getStatus().error).toBeUndefined();
  });

  it('after a successful install: no error, nothing ready, nothing to install', async () => {
    svc.setConfig({ autoUpdate: true });
    await svc.checkForUpdates();
    expect(launches).toHaveLength(1);
    // update.sh installed 2.0.0 and restarted us before removing .update-temp
    fs.writeFileSync(path.join(root, 'VERSION'), '2.0.0\n');
    await restart();
    const status = await svc.checkForUpdates();
    expect(status).toMatchObject({
      currentVersion: '2.0.0',
      updateAvailable: false,
      downloadReady: false,
      error: undefined,
    });
    expect(status.downloadProgress.phase).toBe('idle');
    expect(await svc.applyUpdates()).toEqual({ success: false, message: 'No updates available' });
    expect(launches).toHaveLength(1);
  });

  it('as the new version during update.sh\'s health check: not "installing", then checks again', async () => {
    svc.setConfig({ autoUpdate: true });
    await svc.checkForUpdates();
    // We are the new version, started by update.sh's health check, which still holds its lock.
    // Reporting "installing" here made the mirror and phone follow a second install from
    // 2.0.0 and call its end a rollback.
    fs.writeFileSync(path.join(root, 'VERSION'), '2.0.0\n');
    sleeper = await fakeUpdateScriptHoldingLock();
    await restart();
    expect(svc.getStatus().downloadProgress.phase).toBe('idle');
    expect(svc.getStatus().error).toBeUndefined();
    expect(await svc.downloadUpdate()).toMatchObject({ success: false });
    const listsBefore = requests.filter((u) => u === LIST_URL).length;

    sleeper.kill();
    await vi.waitFor(() =>
      expect(requests.filter((u) => u === LIST_URL).length).toBeGreaterThan(listsBefore)
    );
    await vi.waitFor(() => expect(svc.getStatus().lastChecked).toBeGreaterThan(0));
    const status = svc.getStatus();
    expect(status).toMatchObject({ currentVersion: '2.0.0', updateAvailable: false });
    expect(status.error).toBeUndefined();
    expect(status.downloadProgress.phase).toBe('idle');
  });

  it('restarted during a rollback: "installing" until update.sh ends, then says it went back', async () => {
    svc.setConfig({ autoUpdate: true });
    await svc.checkForUpdates();
    expect(launches).toHaveLength(1);
    fs.appendFileSync(
      outLog(),
      '[ERROR] Rolling back (Health check failed: backend did not answer): restoring previous version v1.0.0...\n'
    );
    // update.sh restored 1.0.0 and restarted us; it still holds the lock for its health check
    sleeper = await fakeUpdateScriptHoldingLock();
    await restart();
    expect(svc.getStatus().downloadProgress.phase).toBe('installing');

    sleeper.kill();
    const expected =
      'Update to v2.0.0 was not installed: Health check failed: backend did not answer; ' +
      'SkyGlass went back to v1.0.0';
    await vi.waitFor(() => expect(svc.getStatus().error).toBe(expected));
    expect(svc.getStatus().downloadProgress.phase).toBe('idle');
    // and it is not installed again by itself
    await svc.checkForUpdates();
    expect(launches).toHaveLength(1);
  });
});

describe('updater: state and races', () => {
  it('runs one check for concurrent callers', async () => {
    const [a, b] = await Promise.all([svc.checkForUpdates(), svc.checkForUpdates()]);
    expect(a).toEqual(b);
    expect(requests.filter((u) => u === LIST_URL)).toHaveLength(1);
  });

  it('says plainly when the update server cannot be reached', async () => {
    routes = {};
    expect((await svc.checkForUpdates()).error).toBe(RELEASE_INFO_MESSAGE);
  });

  it('clears a failed download from the progress at the next check', async () => {
    delete routes[`/dl/${ASSET}.sha256`];
    expect((await checkAndDownload()).success).toBe(false);
    expect(svc.getStatus().downloadProgress.phase).toBe('error');
    const status = await svc.checkForUpdates();
    expect(status.error).toBeUndefined();
    expect(status.downloadProgress.phase).toBe('idle');
    expect(status.downloadProgress.error).toBeUndefined();
  });

  it('reports a launcher failure in the status error too', async () => {
    svc.stop();
    svc = new UpdateService({
      projectRoot: root,
      tempDir,
      githubApiBase: base,
      updateScript: path.join(root, 'update.sh'),
      launcher: async () => {
        throw new Error('Failed to launch updater (exit 1)');
      },
    });
    await svc.init({ checkInterval: 0, autoDownload: false, autoUpdate: false, githubRepo: 'o/r' });
    expect((await checkAndDownload()).success).toBe(true);
    expect((await svc.applyUpdates()).success).toBe(false);
    expect(svc.getStatus().error).toBe('Failed to launch updater (exit 1)');
    expect(svc.getStatus().downloadReady).toBe(true); // can retry without downloading
  });

  it('leaves the temp dir alone while another update.sh holds the lock', async () => {
    const sleeper = await fakeUpdateScriptHoldingLock();
    try {
      fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(path.join(tempDir, 'release.tar.gz'), 'update.sh --apply is using this');
      svc.setConfig({ autoUpdate: true });
      const status = await svc.checkForUpdates();
      expect(status.updateAvailable).toBe(true);
      expect(launches).toEqual([]);
      expect(await svc.downloadUpdate()).toEqual({ success: false, message: UPDATE_BUSY_MESSAGE });
      expect(await svc.applyUpdates()).toEqual({ success: false, message: UPDATE_BUSY_MESSAGE });
      expect(tempFiles()).toEqual(['release.tar.gz']);
    } finally {
      sleeper.kill();
    }
  });

  it('ignores a stale lock whose PID now belongs to another process', async () => {
    const other = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      fs.mkdirSync(path.join(root, '.update-lock'), { recursive: true });
      fs.writeFileSync(path.join(root, '.update-lock', 'pid'), `${other.pid}\n`);
      svc = await makeService();
      expect(svc.getStatus().downloadProgress.phase).toBe('idle');
      expect((await checkAndDownload()).success).toBe(true);
    } finally {
      other.kill();
    }
  });

  it('stop() cancels the start-up check', async () => {
    svc.stop();
    svc = new UpdateService({
      projectRoot: root,
      tempDir,
      githubApiBase: base,
      startupCheckDelayMs: 30,
    });
    await svc.init({ checkInterval: 24, githubRepo: 'o/r' });
    svc.stop();
    await new Promise((r) => setTimeout(r, 80));
    expect(requests).toEqual([]);
  });
});

describe('updateDownload helpers', () => {
  it('parses sha256sum output', () => {
    expect(parseChecksum(`${SHA.toUpperCase()}  ${ASSET}\n`, ASSET)).toBe(SHA);
    expect(parseChecksum(`${SHA} *${ASSET}`, ASSET)).toBe(SHA);
    expect(parseChecksum(`${SHA}\n`, ASSET)).toBe(SHA);
    expect(parseChecksum('', ASSET)).toBeNull();
    expect(parseChecksum(`${SHA.slice(1)}  ${ASSET}`, ASSET)).toBeNull();
  });

  it('allows https and loopback http only', () => {
    expect(() => assertAllowedUrl('https://github.com/x')).not.toThrow();
    expect(() => assertAllowedUrl('http://127.0.0.1:1/x')).not.toThrow();
    expect(() => assertAllowedUrl('http://localhost/x')).not.toThrow();
    expect(() => assertAllowedUrl('http://github.com/x')).toThrow(/non-https/);
    expect(() => assertAllowedUrl('file:///etc/passwd')).toThrow(/non-https/);
  });
});
