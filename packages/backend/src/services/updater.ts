/**
 * Update Service
 * Handles checking for and applying software updates via GitHub Releases
 *
 * Download integrity contract (scripts/update.sh relies on it):
 * - the tarball is downloaded to `.update-temp/release-<version>.tar.gz.part`;
 * - only when every byte arrived (Content-Length and the GitHub asset size) AND its
 *   SHA-256 equals the release's published `<asset>.sha256`, the .part is renamed to
 *   `release-<version>.tar.gz` and the digest is written to `release-<version>.tar.gz.sha256`;
 * - "download ready" means both files exist and the tarball still hashes to that digest
 *   (re-checked on every update check and right before launching update.sh, which also
 *   receives the digest via `--sha256` and re-verifies before extracting).
 *
 * Signed releases: when this install has config/release-public-key.pem, the release's
 * `<asset>.sig` must verify (releaseSignature.ts) before the download starts and again
 * before launching update.sh. It is kept as `release-<version>.tar.gz.sig` (written
 * before the .sha256 marker) and passed to update.sh as `--signature`, which checks it
 * a third time. Without the key file (installs older than signed releases) the check
 * is skipped and update.sh decides.
 *
 * Which release: the check lists recent releases and takes the newest one this install
 * can verify (pickRelease). After a signing-key rotation, a mirror that missed the
 * rotation release only has the old key, so the newest release fails; it takes the
 * rotation release (signed with the old key, shipping the new one) and the next check
 * goes the rest of the way. When nothing verifies, the newest is offered and refused
 * as before.
 */

import { execFileSync, spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  downloadToFile,
  fetchText,
  parseChecksum,
  sha256File,
} from './updateDownload.js';
import { readReleasePublicKey, verifyReleaseSignature } from './releaseSignature.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '../../../../');

// GitHub repository for releases
const GITHUB_REPO = process.env.GITHUB_REPO || 'clioh/skyglass';
const REPO_PLACEHOLDER = /YOUR_USERNAME|^\s*$/;
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
// Versions become file names; never let a tag name escape .update-temp.
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

export const NO_CHECKSUM_MESSAGE = 'Release has no checksum; refusing to install';
export const BAD_CHECKSUM_FILE_MESSAGE = 'Could not read the release checksum; refusing to install';
export const CHECKSUM_MISMATCH_MESSAGE =
  'Downloaded update failed checksum verification; try downloading again';
export const VERIFY_FAILED_MESSAGE =
  'Downloaded update is damaged or incomplete; please download it again';
export const NO_SIGNATURE_MESSAGE = 'Release is not signed; refusing to install';
export const BAD_SIGNATURE_MESSAGE =
  'Release signature is not valid for this version; refusing to install';
export const VERIFY_NETWORK_MESSAGE =
  'Could not reach the update server to verify the release; try again later';
export const RELEASE_INFO_MESSAGE =
  "Could not reach the update server; check the mirror's internet connection and try again";
export const UPDATE_BUSY_MESSAGE = 'Another update is being installed; try again in a few minutes';
/** Reason shown when update.sh exited without saying why. */
const NO_REASON_REFUSED = 'the installer stopped before changing anything';

/**
 * Automatic installs of a version that did not install (rolled back, or refused by
 * update.sh): at most this many attempts, this far apart. Each rollback restarts the
 * backend, whose start-up check would otherwise install the same release again at
 * once, forever. Installing by hand is always allowed.
 */
export const MAX_AUTO_INSTALL_ATTEMPTS = 3;
export const AUTO_INSTALL_RETRY_MS = 12 * 60 * 60 * 1000;
/** Without a PID from the launcher: how long to wait for update.sh to take its lock. */
const LOCK_APPEAR_MS = 60 * 1000;

/** Releases requested from the listing, and how many of them are pre-verified at most. */
const RELEASE_LIST_SIZE = 20;
const MAX_VERIFY_CANDIDATES = 10;

/**
 * Launches scripts/update.sh detached; injectable for tests. Resolves with the PID of
 * update.sh when it is known, so the service can tell when it gave up without
 * restarting us (see watchLaunchedUpdate).
 */
export type UpdateLauncher = (
  script: string,
  args: string[],
  opts: { cwd: string; outLog: string }
) => Promise<number | void>;

export interface UpdateServiceOptions {
  /** Repo checkout root (VERSION, package.json, scripts/, logs/). */
  projectRoot?: string;
  /** Download dir; default `<projectRoot>/.update-temp` or $SKYGLASS_UPDATE_TEMP_DIR. */
  tempDir?: string;
  /** Default https://api.github.com or $GITHUB_API_BASE. */
  githubApiBase?: string;
  /** Default `<projectRoot>/scripts/update.sh`. */
  updateScript?: string;
  /** Release signing public key; default `<projectRoot>/config/release-public-key.pem`. */
  releasePublicKeyFile?: string;
  /**
   * Where the phone's update settings are kept across restarts.
   * Default $SKYGLASS_UPDATE_CONFIG_FILE or `<projectRoot>/data/update-config.json`.
   */
  configFile?: string;
  /** Abort a download when no bytes arrive for this long. Default 60 s. */
  stallTimeoutMs?: number;
  /** Abort when the server does not answer with headers within this long. Default 30 s. */
  connectTimeoutMs?: number;
  launcher?: UpdateLauncher;
  /** How often to check whether a launched update.sh is still running. Default 3 s. */
  launchWatchMs?: number;
  /** Install attempts (see InstallAttempt); default next to `configFile`. */
  attemptFile?: string;
  /** Delay of the first check after init. Default 30 s. */
  startupCheckDelayMs?: number;
}

const defaultLauncher: UpdateLauncher = async (script, args, { cwd, outLog }) => {
  // It must run outside this process: it stops and restarts skyglass-backend,
  // i.e. us. `bash -c '... &'` double-forks so the script is reparented
  // away from this process and is not killed by PM2's tree-kill when the
  // backend is stopped. --delay gives us time to send the HTTP response.
  const child = spawn(
    '/bin/bash',
    ['-c', 'nohup "$0" "$@" >> "$UPDATE_OUT_LOG" 2>&1 < /dev/null & echo $!', script, ...args],
    {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, UPDATE_OUT_LOG: outLog },
    }
  );
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    // 'close', not 'exit': stdout (the PID) is only complete once it has closed
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`Failed to launch updater (exit ${code})`))
    );
  });
  child.unref();
  const pid = parseInt(out.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

/** Is a process with this PID still running? */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Is this PID a running update.sh? A PID left in the lock from before a reboot may
 * since belong to something else (update.sh's lock_holder_alive checks the same).
 */
function isUpdateScript(pid: number): boolean {
  if (!processAlive(pid)) return false;
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('update.sh');
  } catch {
    // no /proc (macOS dev machines)
  }
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).includes('update.sh');
  } catch {
    return false;
  }
}

/** Size of a file, 0 when it does not exist. */
function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Why update.sh gave up, from what it wrote to its output log after byte `offset`
 * (where this attempt's output starts): the reason of a rollback, else the last
 * [ERROR] line, without colour codes.
 */
function updateErrorReason(outLog: string, offset = 0): string | null {
  try {
    const buf = fs.readFileSync(outLog);
    const lines = buf
      .subarray(Math.min(Math.max(0, offset), buf.length))
      .toString('utf8')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, '')
      .split('\n')
      .filter((l) => l.includes('[ERROR]'))
      .map((l) => l.replace(/^.*\[ERROR\]\s*/, '').trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const rollback = lines[i].match(/^Rolling back \((.+)\): restoring/);
      if (rollback) return rollback[1];
    }
    return lines[lines.length - 1] ?? null;
  } catch {
    return null;
  }
}

/**
 * The last install launched from this backend (data/update-attempt.json). It outlives
 * the restart that a successful install or a rollback brings, so the new process can
 * tell which one happened and not install a failing release over and over.
 */
interface InstallAttempt {
  version: string;
  /** Installs of `version` launched so far. */
  attempts: number;
  /** When the last one was launched (ms). */
  lastAttempt: number;
  /** Size of logs/update-output.log at launch: this attempt's output starts there. */
  logOffset: number;
  /** Set once it is known that the last attempt did not install `version`. */
  lastError?: string;
}

function readAttempt(file: string): InstallAttempt | null {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    if (
      typeof r.version !== 'string' ||
      !SAFE_VERSION.test(r.version) ||
      typeof r.attempts !== 'number' ||
      typeof r.lastAttempt !== 'number'
    ) {
      return null;
    }
    return {
      version: r.version,
      attempts: r.attempts,
      lastAttempt: r.lastAttempt,
      logOffset: typeof r.logOffset === 'number' ? r.logOffset : 0,
      lastError: typeof r.lastError === 'string' ? r.lastError : undefined,
    };
  } catch {
    return null;
  }
}

export interface ReleaseInfo {
  version: string;
  tag: string;
  name: string;
  body: string;
  publishedAt: string;
  downloadUrl: string;
  size: number;
  /** File name of the tarball asset (the .sha256 file names it). */
  assetName: string;
  /** browser_download_url of `<assetName>.sha256`, or null if the release has none. */
  checksumUrl: string | null;
  /** browser_download_url of `<assetName>.sig`, or null if the release has none. */
  signatureUrl: string | null;
}

export interface DownloadProgress {
  phase: 'idle' | 'downloading' | 'extracting' | 'installing' | 'complete' | 'error';
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  speed: number; // bytes per second
  eta: number; // seconds remaining
  error?: string;
}

export interface UpdateStatus {
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseNotes: string;
  releaseName: string;
  publishedAt: string;
  downloadSize: number;
  lastChecked: number;
  autoUpdateEnabled: boolean;
  autoDownloadEnabled: boolean;
  downloadReady: boolean; // Update has been downloaded and is ready to install
  downloadProgress: DownloadProgress;
  /**
   * Set when latestVersion is not the newest release: this install can only verify
   * latestVersion (e.g. it brings a new signing key), and newerVersion follows after it.
   */
  newerVersion?: string;
  error?: string;
}

/** GitHub's release JSON, the fields we read. */
interface GitHubRelease {
  tag_name: string;
  name: string;
  body: string;
  published_at: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: Array<{
    name: string;
    browser_download_url: string;
    size: number;
  }>;
}

export interface UpdateConfig {
  autoUpdate: boolean;
  autoDownload: boolean; // Download updates automatically but don't install
  checkInterval: number;
  githubRepo: string;
}

/** The settings a paired phone may change; the only ones persisted. */
type PersistedUpdateConfig = Pick<UpdateConfig, 'autoUpdate' | 'autoDownload' | 'checkInterval'>;

/** Reads data/update-config.json, keeping only well-formed values. */
function readPersistedConfig(file: string): Partial<PersistedUpdateConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<PersistedUpdateConfig> = {};
  if (typeof r.autoUpdate === 'boolean') out.autoUpdate = r.autoUpdate;
  if (typeof r.autoDownload === 'boolean') out.autoDownload = r.autoDownload;
  if (
    typeof r.checkInterval === 'number' &&
    Number.isInteger(r.checkInterval) &&
    r.checkInterval >= 1 &&
    r.checkInterval <= 168
  ) {
    out.checkInterval = r.checkInterval;
  }
  return out;
}

/**
 * Compare semantic versions
 * Returns: -1 if a < b, 0 if a === b, 1 if a > b
 */
function compareVersions(a: string, b: string): number {
  const cleanA = a.replace(/^v/, '');
  const cleanB = b.replace(/^v/, '');

  const partsA = cleanA.split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = cleanB.split('.').map((n) => parseInt(n, 10) || 0);

  const maxLen = Math.max(partsA.length, partsB.length);
  while (partsA.length < maxLen) partsA.push(0);
  while (partsB.length < maxLen) partsB.push(0);

  for (let i = 0; i < maxLen; i++) {
    if (partsA[i] < partsB[i]) return -1;
    if (partsA[i] > partsB[i]) return 1;
  }

  return 0;
}

export class UpdateService {
  private status: UpdateStatus = {
    updateAvailable: false,
    currentVersion: '',
    latestVersion: '',
    releaseNotes: '',
    releaseName: '',
    publishedAt: '',
    downloadSize: 0,
    lastChecked: 0,
    autoUpdateEnabled: false,
    autoDownloadEnabled: false,
    downloadReady: false,
    downloadProgress: {
      phase: 'idle',
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      speed: 0,
      eta: 0,
    },
  };

  private config: UpdateConfig = {
    autoUpdate: false,
    autoDownload: true, // Download automatically by default
    checkInterval: 24,
    githubRepo: GITHUB_REPO,
  };

  private latestRelease: ReleaseInfo | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private updateInProgress = false;
  private warnedNoRepo = false;
  private downloadedTarball: string | null = null;
  private downloading = false;
  /** The check in flight; concurrent callers share it. */
  private checking: Promise<UpdateStatus> | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private attempt: InstallAttempt | null = null;

  private readonly projectRoot: string;
  private readonly tempDir: string;
  private readonly githubApiBase: string;
  private readonly updateScript: string;
  private readonly releasePublicKeyFile: string;
  private readonly launcher: UpdateLauncher;
  private readonly launchWatchMs: number;
  private launchWatch: NodeJS.Timeout | null = null;
  private readonly configFile: string;
  private readonly attemptFile: string;
  private readonly startupCheckDelayMs: number;
  private stallTimeoutMs: number;
  private connectTimeoutMs: number;

  constructor(options: UpdateServiceOptions = {}) {
    this.projectRoot = options.projectRoot ?? DEFAULT_PROJECT_ROOT;
    this.tempDir =
      options.tempDir ??
      process.env.SKYGLASS_UPDATE_TEMP_DIR ??
      path.join(this.projectRoot, '.update-temp');
    this.githubApiBase = (
      options.githubApiBase ??
      process.env.GITHUB_API_BASE ??
      DEFAULT_GITHUB_API_BASE
    ).replace(/\/+$/, '');
    this.updateScript = options.updateScript ?? path.join(this.projectRoot, 'scripts', 'update.sh');
    this.releasePublicKeyFile =
      options.releasePublicKeyFile ??
      path.join(this.projectRoot, 'config', 'release-public-key.pem');
    this.launcher = options.launcher ?? defaultLauncher;
    this.launchWatchMs = options.launchWatchMs ?? 3000;
    this.configFile =
      options.configFile ??
      process.env.SKYGLASS_UPDATE_CONFIG_FILE ??
      path.join(this.projectRoot, 'data', 'update-config.json');
    this.attemptFile =
      options.attemptFile ?? path.join(path.dirname(this.configFile), 'update-attempt.json');
    this.startupCheckDelayMs = options.startupCheckDelayMs ?? 30000;
    this.stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  /** Test hook: shorten the network timeouts. */
  setTimeouts(t: { stallTimeoutMs?: number; connectTimeoutMs?: number }): void {
    if (t.stallTimeoutMs !== undefined) this.stallTimeoutMs = t.stallTimeoutMs;
    if (t.connectTimeoutMs !== undefined) this.connectTimeoutMs = t.connectTimeoutMs;
  }

  /**
   * Initialize the update service: built-in defaults, then the settings saved
   * from the phone (data/update-config.json), then `config` (tests).
   */
  async init(config?: Partial<UpdateConfig>): Promise<void> {
    this.config = { ...this.config, ...readPersistedConfig(this.configFile), ...config };
    this.status.autoUpdateEnabled = this.config.autoUpdate;
    this.status.autoDownloadEnabled = this.config.autoDownload;

    await this.getCurrentVersion();
    // A crash or power cut mid-download leaves a .part behind; it is never usable.
    this.removePartFiles();
    this.resumeAfterRestart();

    if (this.config.checkInterval > 0) {
      this.scheduleCheck();
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        void this.checkForUpdates();
      }, this.startupCheckDelayMs);
      this.startupTimer.unref();
    }

    console.log(
      `Update service initialized. Version: ${this.status.currentVersion}, Auto-download: ${this.config.autoDownload}, Auto-update: ${this.config.autoUpdate}`
    );
  }

  private scheduleCheck(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    if (this.config.checkInterval <= 0) return;

    const intervalMs = this.config.checkInterval * 60 * 60 * 1000;
    this.checkTimer = setInterval(() => {
      void this.checkForUpdates();
    }, intervalMs);
    this.checkTimer.unref();
  }

  private get outLog(): string {
    return path.join(this.projectRoot, 'logs', 'update-output.log');
  }

  /** PID in update.sh's lock (.update-lock/pid) when that update.sh is running. */
  private lockHolder(): number | null {
    try {
      const pid = parseInt(
        fs.readFileSync(path.join(this.projectRoot, '.update-lock', 'pid'), 'utf-8').trim(),
        10
      );
      return Number.isInteger(pid) && pid > 0 && pid !== process.pid && isUpdateScript(pid)
        ? pid
        : null;
    } catch {
      return null;
    }
  }

  private saveAttempt(): void {
    if (!this.attempt) return;
    try {
      fs.mkdirSync(path.dirname(this.attemptFile), { recursive: true });
      const tmp = `${this.attemptFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.attempt, null, 2));
      fs.renameSync(tmp, this.attemptFile);
    } catch (error) {
      console.error('Failed to save the update attempt:', error);
    }
  }

  /** The recorded failed install of `version` while this install is still older. */
  private failedAttemptFor(version: string): InstallAttempt | null {
    const a = this.attempt;
    if (!a || a.version !== version || !a.lastError) return null;
    return compareVersions(this.status.currentVersion, a.version) < 0 ? a : null;
  }

  /** May a check install `version` by itself? Not a release that keeps failing. */
  private mayAutoInstall(version: string): boolean {
    const failed = this.failedAttemptFor(version);
    if (!failed) return true;
    return (
      failed.attempts < MAX_AUTO_INSTALL_ATTEMPTS &&
      Date.now() - failed.lastAttempt >= AUTO_INSTALL_RETRY_MS
    );
  }

  /**
   * Start-up after an install this backend launched: update.sh restarts us when it
   * succeeds (during its health check, so it may still be running) and when it rolls
   * back. Still running: report "installing" until it exits. Finished on an older
   * version than the one launched: it was rolled back, so say so (in `error`, kept
   * by later checks) instead of looking as if nothing happened.
   */
  private resumeAfterRestart(): void {
    this.attempt = readAttempt(this.attemptFile);
    const holder = this.lockHolder();
    if (holder !== null) {
      const version = this.attempt?.version ?? null;
      this.updateInProgress = true;
      if (version !== null && compareVersions(this.status.currentVersion, version) >= 0) {
        // We are the new version and update.sh is only health-checking us: the
        // install worked. Not "installing", or the mirror and phone would start
        // following a second install from this version and call its end a rollback.
        console.log(`Update to v${version} is finishing (update.sh pid ${holder})`);
      } else {
        console.log(`An update (update.sh pid ${holder}) is still running`);
        this.setProgress({ ...this.idleProgress(), phase: 'installing' });
      }
      this.watchInstall(version, holder, true);
      return;
    }
    this.recordOutcome();
  }

  /** After update.sh is gone: note in the attempt whether its version got installed. */
  private recordOutcome(): void {
    const a = this.attempt;
    if (!a || a.lastError || compareVersions(this.status.currentVersion, a.version) >= 0) return;
    const reason = updateErrorReason(this.outLog, a.logOffset);
    a.lastError =
      `Update to v${a.version} was not installed: ${reason ?? 'it did not finish'}; ` +
      `SkyGlass went back to v${this.status.currentVersion}`;
    console.error(a.lastError);
    this.status.error = a.lastError;
    this.saveAttempt();
  }

  private idleProgress(): DownloadProgress {
    return { phase: 'idle', bytesDownloaded: 0, totalBytes: 0, percent: 0, speed: 0, eta: 0 };
  }

  private async getCurrentVersion(): Promise<string> {
    try {
      const versionFile = path.join(this.projectRoot, 'VERSION');
      if (fs.existsSync(versionFile)) {
        const version = fs.readFileSync(versionFile, 'utf-8').trim();
        this.status.currentVersion = version;
        return version;
      }

      const packageJson = path.join(this.projectRoot, 'package.json');
      if (fs.existsSync(packageJson)) {
        const pkg = JSON.parse(fs.readFileSync(packageJson, 'utf-8'));
        this.status.currentVersion = pkg.version || '0.0.0';
        return this.status.currentVersion;
      }

      this.status.currentVersion = '0.0.0';
      return '0.0.0';
    } catch {
      this.status.currentVersion = '0.0.0';
      return '0.0.0';
    }
  }

  private tarballPathFor(version: string): string {
    return path.join(this.tempDir, `release-${version}.tar.gz`);
  }

  private removePartFiles(): void {
    try {
      for (const file of fs.readdirSync(this.tempDir)) {
        if (file.endsWith('.part')) {
          fs.rmSync(path.join(this.tempDir, file), { force: true });
        }
      }
    } catch {
      // temp dir does not exist yet
    }
  }

  private removeDownloaded(tarballPath: string): void {
    fs.rmSync(tarballPath, { force: true });
    fs.rmSync(`${tarballPath}.sha256`, { force: true });
    fs.rmSync(`${tarballPath}.sig`, { force: true });
  }

  /**
   * Is release-<version>.tar.gz a complete, verified download? Requires the tarball and
   * its .sha256 file, and recomputes the tarball's hash. Anything else (a leftover
   * partial file from an old crash, a missing/garbled .sha256, a mismatch) is deleted.
   */
  private async verifyDownloaded(version: string): Promise<string | null> {
    const tarballPath = this.tarballPathFor(version);
    const shaPath = `${tarballPath}.sha256`;
    const hasTarball = fs.existsSync(tarballPath);
    const hasSha = fs.existsSync(shaPath);
    if (!hasTarball && !hasSha) return null;
    if (!hasTarball || !hasSha) {
      console.warn(`Discarding incomplete update download for v${version}`);
      this.removeDownloaded(tarballPath);
      return null;
    }
    try {
      const expected = fs.readFileSync(shaPath, 'utf-8').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('bad .sha256 file');
      const actual = await sha256File(tarballPath);
      if (actual !== expected) throw new Error('checksum mismatch');
      const publicKey = readReleasePublicKey(this.releasePublicKeyFile);
      if (publicKey !== null) {
        let sig: string;
        try {
          sig = fs.readFileSync(`${tarballPath}.sig`, 'utf-8');
        } catch {
          throw new Error('signature file missing');
        }
        if (!verifyReleaseSignature(publicKey, version, expected, sig)) {
          throw new Error('bad signature');
        }
      }
      return expected;
    } catch (error) {
      console.warn(
        `Discarding update download for v${version}: ${error instanceof Error ? error.message : String(error)}`
      );
      this.removeDownloaded(tarballPath);
      return null;
    }
  }

  /** ReleaseInfo for a GitHub release, or null without a tarball or a usable tag. */
  private toReleaseInfo(release: GitHubRelease): ReleaseInfo | null {
    if (!release || typeof release !== 'object') return null;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const tarball = assets.find((a) => typeof a?.name === 'string' && a.name.endsWith('.tar.gz'));
    if (!tarball) {
      console.warn(`No tarball found in release ${release.tag_name}`);
      return null;
    }

    const version = String(release.tag_name ?? '').replace(/^v/, '');
    if (!SAFE_VERSION.test(version)) {
      console.warn(`Ignoring release with unusable tag name: ${release.tag_name}`);
      return null;
    }

    const checksum = assets.find((a) => a.name === `${tarball.name}.sha256`);
    const signature = assets.find((a) => a.name === `${tarball.name}.sig`);

    return {
      version,
      tag: release.tag_name,
      name: release.name,
      body: release.body,
      publishedAt: release.published_at,
      downloadUrl: tarball.browser_download_url,
      size: typeof tarball.size === 'number' ? tarball.size : 0,
      assetName: tarball.name,
      checksumUrl: checksum?.browser_download_url ?? null,
      signatureUrl: signature?.browser_download_url ?? null,
    };
  }

  private async fetchGitHubJson(pathAndQuery: string): Promise<unknown> {
    const url = `${this.githubApiBase}/repos/${this.config.githubRepo}/${pathAndQuery}`;
    const text = await fetchText(url, {
      headers: { Accept: 'application/vnd.github.v3+json' },
      connectTimeoutMs: this.connectTimeoutMs,
      stallTimeoutMs: this.stallTimeoutMs,
    });
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Failed to parse GitHub API response');
    }
  }

  private async fetchLatestRelease(): Promise<ReleaseInfo | null> {
    try {
      return this.toReleaseInfo((await this.fetchGitHubJson('releases/latest')) as GitHubRelease);
    } catch (error) {
      console.warn(
        `Failed to fetch latest release from ${this.config.githubRepo}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  /**
   * Published releases (no drafts or prereleases, each with a tarball), newest first.
   * Null when the listing could not be fetched or parsed.
   */
  private async fetchReleaseList(): Promise<ReleaseInfo[] | null> {
    try {
      const list = await this.fetchGitHubJson(`releases?per_page=${RELEASE_LIST_SIZE}`);
      if (!Array.isArray(list)) throw new Error('GitHub release listing is not an array');
      return (list as GitHubRelease[])
        .filter((r) => r && typeof r === 'object' && !r.draft && !r.prerelease)
        .map((r) => this.toReleaseInfo(r))
        .filter((r): r is ReleaseInfo => r !== null)
        .sort((a, b) => compareVersions(b.version, a.version));
    } catch (error) {
      console.warn(
        `Failed to list releases from ${this.config.githubRepo}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  /**
   * Can this install verify `release` with `publicKey`? Fetches only the small
   * `.sha256` and `.sig` files: the signature covers version and digest, so this works
   * before the download (which then checks the tarball against that digest again).
   */
  private async preVerify(
    release: ReleaseInfo,
    publicKey: string
  ): Promise<'ok' | 'bad' | 'network'> {
    if (!release.checksumUrl || !release.signatureUrl) return 'bad';
    let shaText: string;
    let sigText: string;
    try {
      const opts = { connectTimeoutMs: this.connectTimeoutMs, stallTimeoutMs: this.stallTimeoutMs };
      shaText = await fetchText(release.checksumUrl, { ...opts, maxBytes: 4096 });
      sigText = await fetchText(release.signatureUrl, { ...opts, maxBytes: 1024 });
    } catch (error) {
      console.warn(
        `Could not fetch the checksum or signature of v${release.version}: ${error instanceof Error ? error.message : String(error)}`
      );
      return 'network';
    }
    const digest = parseChecksum(shaText, release.assetName);
    if (!digest) return 'bad';
    return verifyReleaseSignature(publicKey, release.version, digest, sigText) ? 'ok' : 'bad';
  }

  /**
   * The release to offer: the newest one newer than this install that it can verify.
   * `newest` is the newest release overall. `networkError` is set when no candidate
   * verified and every one of them failed to fetch, so the check can say so instead of
   * offering a release the download would refuse.
   */
  private async pickRelease(): Promise<{
    release: ReleaseInfo;
    newest: ReleaseInfo;
    networkError: boolean;
  } | null> {
    const list = await this.fetchReleaseList();
    if (list === null) {
      const latest = await this.fetchLatestRelease();
      return latest ? { release: latest, newest: latest, networkError: false } : null;
    }
    if (list.length === 0) {
      console.warn(`No published release with a tarball in ${this.config.githubRepo}`);
      return null;
    }

    const newest = list[0];
    const current = this.status.currentVersion;
    const candidates = list.filter((r) => compareVersions(current, r.version) < 0);
    const publicKey = readReleasePublicKey(this.releasePublicKeyFile);
    if (candidates.length === 0 || publicKey === null) {
      return { release: newest, newest, networkError: false };
    }

    let allNetwork = true;
    for (const candidate of candidates.slice(0, MAX_VERIFY_CANDIDATES)) {
      const result = await this.preVerify(candidate, publicKey);
      if (result === 'ok') return { release: candidate, newest, networkError: false };
      if (result === 'bad') {
        allNetwork = false;
        console.warn(`Release v${candidate.version} does not verify with the installed key`);
      }
    }
    // Nothing verifies: offer the newest, whose download is refused with the reason.
    return { release: newest, newest, networkError: allNetwork };
  }

  /** Fetch and parse `<asset>.sha256`; throws with a user-facing message. */
  private async fetchExpectedChecksum(release: ReleaseInfo): Promise<string> {
    if (!release.checksumUrl) {
      throw new Error(NO_CHECKSUM_MESSAGE);
    }
    let text: string;
    try {
      text = await fetchText(release.checksumUrl, {
        maxBytes: 4096,
        connectTimeoutMs: this.connectTimeoutMs,
        stallTimeoutMs: this.stallTimeoutMs,
      });
    } catch (error) {
      console.warn(
        `Checksum download failed: ${error instanceof Error ? error.message : String(error)}`
      );
      throw new Error(BAD_CHECKSUM_FILE_MESSAGE);
    }
    const digest = parseChecksum(text, release.assetName);
    if (!digest) {
      throw new Error(BAD_CHECKSUM_FILE_MESSAGE);
    }
    return digest;
  }

  /**
   * Fetch `<asset>.sig` and check it against the installed public key; throws with a
   * user-facing message. Returns null when this install has no public key (nothing to
   * check against) and the release has no signature either.
   */
  private async fetchSignature(release: ReleaseInfo, sha256: string): Promise<string | null> {
    const publicKey = readReleasePublicKey(this.releasePublicKeyFile);
    if (!release.signatureUrl) {
      if (publicKey !== null) throw new Error(NO_SIGNATURE_MESSAGE);
      return null;
    }
    let text: string;
    try {
      text = await fetchText(release.signatureUrl, {
        maxBytes: 1024,
        connectTimeoutMs: this.connectTimeoutMs,
        stallTimeoutMs: this.stallTimeoutMs,
      });
    } catch (error) {
      console.warn(
        `Signature download failed: ${error instanceof Error ? error.message : String(error)}`
      );
      if (publicKey !== null) throw new Error(NO_SIGNATURE_MESSAGE);
      return null;
    }
    if (publicKey !== null && !verifyReleaseSignature(publicKey, release.version, sha256, text)) {
      throw new Error(BAD_SIGNATURE_MESSAGE);
    }
    return text.trim();
  }

  private setProgress(progress: DownloadProgress): void {
    this.status.downloadProgress = progress;
  }

  /**
   * Check for available updates
   */
  async checkForUpdates(): Promise<UpdateStatus> {
    if (this.updateInProgress) {
      return this.getStatus();
    }
    // A scheduled check and a tap on "Check" at the same time: run one.
    if (!this.checking) {
      this.checking = this.runCheck().finally(() => {
        this.checking = null;
      });
    }
    return this.checking;
  }

  private async runCheck(): Promise<UpdateStatus> {
    if (REPO_PLACEHOLDER.test(this.config.githubRepo)) {
      if (!this.warnedNoRepo) {
        console.warn(
          'Update checks skipped: set GITHUB_REPO (owner/repo) to enable GitHub Releases updates'
        );
        this.warnedNoRepo = true;
      }
      this.status.error = 'Update source not configured';
      this.status.lastChecked = Date.now();
      return this.getStatus();
    }

    console.log('Checking for updates via GitHub Releases...');

    try {
      const picked = await this.pickRelease();

      if (!picked) {
        this.status.error = RELEASE_INFO_MESSAGE;
        this.status.lastChecked = Date.now();
        return this.getStatus();
      }
      const { release, newest, networkError } = picked;
      const newerVersion = newest.version !== release.version ? newest.version : undefined;

      this.latestRelease = release;

      const currentVersion = this.status.currentVersion;
      const latestVersion = release.version;
      const comparison = compareVersions(currentVersion, latestVersion);

      const updateAvailable = comparison < 0;

      // Ready only if a previous download of an update completed AND still verifies.
      // While a download is running its .part is not looked at. Not for the version
      // already installed: there is nothing to install.
      // While another update.sh runs (e.g. `npm run update` over SSH) the temp dir is
      // its, and nothing here may touch it.
      const busy = this.lockHolder() !== null;
      const downloadReady =
        this.downloading || !updateAvailable || busy
          ? false
          : (await this.verifyDownloaded(release.version)) !== null;
      if (!this.downloading && !busy) {
        this.downloadedTarball = downloadReady ? this.tarballPathFor(release.version) : null;
      }
      // An earlier failure is over once nothing is running; a download that is no
      // longer there is no longer "complete".
      const phase = this.status.downloadProgress.phase;
      if (
        !this.downloading &&
        !this.updateInProgress &&
        (phase === 'error' || (phase === 'complete' && !downloadReady))
      ) {
        this.setProgress(this.idleProgress());
      }
      // A release that was rolled back (or refused) stays explained until it installs.
      const failed = updateAvailable ? this.failedAttemptFor(latestVersion) : null;

      this.status = {
        ...this.status,
        updateAvailable,
        currentVersion,
        latestVersion,
        releaseNotes: release.body || '',
        releaseName: release.name,
        publishedAt: release.publishedAt,
        downloadSize: release.size,
        lastChecked: Date.now(),
        downloadReady,
        newerVersion,
        error: networkError ? VERIFY_NETWORK_MESSAGE : failed?.lastError,
      };

      if (networkError) {
        console.warn(`Update v${latestVersion} found but could not be verified: network error`);
      } else if (updateAvailable && busy) {
        // e.g. `npm run update` over SSH: a download would clear its files
        console.log(`Update v${latestVersion} available; another update is running, not starting`);
      } else if (updateAvailable) {
        console.log(
          `Update available: ${currentVersion} → ${latestVersion}` +
            (newerVersion ? ` (v${newerVersion} follows after this update)` : '')
        );

        // Auto-download if configured; auto-install needs the download too.
        if ((this.config.autoDownload || this.config.autoUpdate) && !this.status.downloadReady) {
          console.log('Auto-downloading update...');
          await this.downloadUpdate();
        }

        // "Auto-install updates" on the phone. Same path as POST /api/update/apply:
        // re-verifies the download and hands update.sh the digest.
        if (this.config.autoUpdate && this.status.downloadReady) {
          if (this.mayAutoInstall(latestVersion)) {
            console.log('Auto-update enabled. Applying updates...');
            await this.applyUpdates();
          } else {
            console.warn(
              `Not installing v${latestVersion} automatically: it did not install last time`
            );
          }
        }
      } else {
        console.log(`Already up to date (v${currentVersion})`);
      }
    } catch (error) {
      console.error('Failed to check for updates:', error);
      this.status.error = error instanceof Error ? error.message : 'Unknown error';
      this.status.lastChecked = Date.now();
    }

    return this.getStatus();
  }

  /**
   * Download update without installing
   */
  async downloadUpdate(): Promise<{ success: boolean; message: string }> {
    if (!this.status.updateAvailable || !this.latestRelease) {
      return { success: false, message: 'No updates available' };
    }

    if (this.status.downloadReady) {
      return { success: true, message: 'Update already downloaded' };
    }

    if (this.downloading) {
      return { success: false, message: 'Download already in progress' };
    }

    // update.sh is using the files in the temp dir, which a download clears
    if (this.updateInProgress) {
      return { success: false, message: 'Update already in progress' };
    }
    if (this.lockHolder() !== null) {
      return { success: false, message: UPDATE_BUSY_MESSAGE };
    }

    const release = this.latestRelease;
    const tarballPath = this.tarballPathFor(release.version);
    const partPath = `${tarballPath}.part`;
    this.downloading = true;

    try {
      // Start from a clean temp dir: nothing in it is a verified download (or
      // downloadReady would be true), including stray .part files.
      fs.mkdirSync(this.tempDir, { recursive: true });
      for (const file of fs.readdirSync(this.tempDir)) {
        fs.rmSync(path.join(this.tempDir, file), { recursive: true, force: true });
      }

      console.log(`Downloading update v${release.version}...`);

      this.setProgress({
        phase: 'downloading',
        bytesDownloaded: 0,
        totalBytes: release.size,
        percent: 0,
        speed: 0,
        eta: 0,
      });

      // Required: an unverifiable release is never installed.
      const expectedSha = await this.fetchExpectedChecksum(release);
      // Checked against the published digest now; the download must then match it.
      const signature = await this.fetchSignature(release, expectedSha);

      let bytesDownloaded = 0;
      let totalBytes = release.size;
      let lastTime = Date.now();
      let lastBytes = 0;
      const progressInterval = setInterval(() => {
        const now = Date.now();
        const timeDiff = (now - lastTime) / 1000;
        const speed = timeDiff > 0 ? (bytesDownloaded - lastBytes) / timeDiff : 0;
        const eta = speed > 0 ? Math.max(0, totalBytes - bytesDownloaded) / speed : 0;
        this.setProgress({
          phase: 'downloading',
          bytesDownloaded,
          totalBytes,
          percent:
            totalBytes > 0 ? Math.min(100, Math.round((bytesDownloaded / totalBytes) * 100)) : 0,
          speed: Math.round(speed),
          eta: Math.round(eta),
        });
        lastTime = now;
        lastBytes = bytesDownloaded;
      }, 500);

      let result;
      try {
        result = await downloadToFile(release.downloadUrl, partPath, {
          expectedSize: release.size,
          stallTimeoutMs: this.stallTimeoutMs,
          connectTimeoutMs: this.connectTimeoutMs,
          onProgress: (bytes, total) => {
            bytesDownloaded = bytes;
            if (total > 0) totalBytes = total;
          },
        });
      } finally {
        clearInterval(progressInterval);
      }

      if (result.sha256 !== expectedSha) {
        throw new Error(CHECKSUM_MISMATCH_MESSAGE);
      }

      // Atomic publish: the final name only ever holds a complete, verified file,
      // and the .sha256 (written last) marks it as such.
      fs.renameSync(partPath, tarballPath);
      if (signature) fs.writeFileSync(`${tarballPath}.sig`, `${signature}\n`);
      const shaTmp = `${tarballPath}.sha256.part`;
      fs.writeFileSync(shaTmp, `${expectedSha}\n`);
      fs.renameSync(shaTmp, `${tarballPath}.sha256`);

      this.downloadedTarball = tarballPath;
      this.status.downloadReady = true;
      this.status.error = undefined;
      this.setProgress({
        phase: 'complete',
        bytesDownloaded: result.bytes,
        totalBytes: result.bytes,
        percent: 100,
        speed: 0,
        eta: 0,
      });

      console.log('Update downloaded and verified');

      return { success: true, message: 'Update downloaded successfully' };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Download failed';
      console.error('Download failed:', message);

      fs.rmSync(partPath, { force: true });
      fs.rmSync(`${tarballPath}.sha256.part`, { force: true });
      this.removeDownloaded(tarballPath);
      this.downloadedTarball = null;
      this.status.downloadReady = false;
      this.status.error = message;

      this.setProgress({
        phase: 'error',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
        speed: 0,
        eta: 0,
        error: message,
      });

      return { success: false, message };
    } finally {
      this.downloading = false;
    }
  }

  /**
   * Apply downloaded updates
   */
  async applyUpdates(): Promise<{ success: boolean; message: string }> {
    if (this.updateInProgress) {
      return { success: false, message: 'Update already in progress' };
    }
    if (!this.status.updateAvailable || !this.latestRelease) {
      return { success: false, message: 'No updates available' };
    }
    if (this.lockHolder() !== null) {
      return { success: false, message: UPDATE_BUSY_MESSAGE };
    }

    if (!this.status.downloadReady || !this.downloadedTarball) {
      // Try to download first
      if (this.status.updateAvailable && this.latestRelease) {
        const downloadResult = await this.downloadUpdate();
        if (!downloadResult.success) {
          return downloadResult;
        }
      } else {
        return { success: false, message: 'No updates available' };
      }
    }

    const version = this.latestRelease?.version || '';
    const tarballPath = this.downloadedTarball!;

    if (!fs.existsSync(this.updateScript)) {
      return { success: false, message: `Update script not found at ${this.updateScript}` };
    }

    // Re-verify right before installing: the file may have been damaged on disk
    // (SD card) since it was downloaded.
    this.updateInProgress = true;
    const sha256 = version ? await this.verifyDownloaded(version) : null;
    if (!sha256 || tarballPath !== this.tarballPathFor(version)) {
      this.updateInProgress = false;
      this.downloadedTarball = null;
      this.status.downloadReady = false;
      this.status.error = VERIFY_FAILED_MESSAGE;
      this.setProgress({
        phase: 'error',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
        speed: 0,
        eta: 0,
        error: VERIFY_FAILED_MESSAGE,
      });
      return { success: false, message: VERIFY_FAILED_MESSAGE };
    }

    console.log(`Applying update to v${version}...`);

    try {
      this.setProgress({
        phase: 'installing',
        bytesDownloaded: this.status.downloadSize,
        totalBytes: this.status.downloadSize,
        percent: 100,
        speed: 0,
        eta: 0,
      });

      // The install (stop services, copy files, npm install, restart, health
      // check, rollback on failure) is done by scripts/update.sh so that the
      // shell and in-app update paths share one implementation that preserves
      // runtime state (venv, face_data, node_modules, data/, config.yaml).
      // update.sh re-verifies the tarball against --sha256 before extracting.
      const logDir = path.join(this.projectRoot, 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const outLog = path.join(logDir, 'update-output.log');
      const args = [
        '--apply-tarball',
        tarballPath,
        '--delay',
        '3',
        '--version',
        version,
        '--sha256',
        sha256,
      ];
      const sigPath = `${tarballPath}.sig`;
      if (fs.existsSync(sigPath)) args.push('--signature', sigPath);
      const logOffset = fileSize(outLog);
      const pid = await this.launcher(this.updateScript, args, { cwd: this.projectRoot, outLog });

      // Recorded before update.sh stops us, so the next process knows what was tried.
      const previous = this.attempt?.version === version ? this.attempt.attempts : 0;
      this.attempt = { version, attempts: previous + 1, lastAttempt: Date.now(), logOffset };
      this.saveAttempt();
      this.status.error = undefined;
      this.downloadedTarball = null;
      this.status.downloadReady = false;
      this.watchInstall(version, pid || null);

      const message = `Update to v${version} started; SkyGlass will restart shortly`;
      console.log(`${message} (log: ${outLog})`);
      return { success: true, message };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Update failed';
      console.error('Update failed to start:', message);
      this.status.error = message;
      this.setProgress({
        phase: 'error',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
        speed: 0,
        eta: 0,
        error: message,
      });
      // Nothing was stopped or modified yet; the current version keeps running.
      this.updateInProgress = false;
      return { success: false, message };
    }
    // On success updateInProgress stays true: this process is about to be
    // restarted by the update script and must not start a second update.
  }

  /**
   * A successful update (or a rollback) restarts this process, so if update.sh exits
   * while we are still running on the old version it refused before stopping
   * anything: a bad signature, low disk space, another update holding the lock.
   * Report why and allow a retry instead of staying "installing" until the next
   * restart. After a restart during update.sh's health check we are the new version,
   * and its exit means the install finished: check again (a newerVersion may follow).
   *
   * `pid` is update.sh's; without it, its lock file is watched.
   */
  private watchInstall(version: string | null, pid: number | null, resumed = false): void {
    if (this.launchWatch) clearInterval(this.launchWatch);
    const started = Date.now();
    let seen = false;
    this.launchWatch = setInterval(() => {
      if ((pid !== null && processAlive(pid)) || this.lockHolder() !== null) {
        seen = true;
        return;
      }
      if (pid === null && !seen && Date.now() - started < LOCK_APPEAR_MS) return;
      if (this.launchWatch) clearInterval(this.launchWatch);
      this.launchWatch = null;
      this.updateInProgress = false;
      void this.getCurrentVersion().then(() => this.onInstallExited(version, resumed));
    }, this.launchWatchMs);
    this.launchWatch.unref();
  }

  /**
   * `resumed`: we were started while update.sh ran (it restarted us), so an older
   * version than `version` now means it rolled back; otherwise update.sh exited
   * without restarting anything, which means it refused.
   */
  private onInstallExited(version: string | null, resumed = false): void {
    if (version === null || compareVersions(this.status.currentVersion, version) >= 0) {
      console.log(`Update finished; running v${this.status.currentVersion}`);
      this.status.error = undefined;
      this.status.updateAvailable = false;
      this.setProgress(this.idleProgress());
      void this.checkForUpdates();
      return;
    }
    const reason =
      updateErrorReason(this.outLog, this.attempt?.logOffset) ??
      (resumed ? 'it did not finish' : NO_REASON_REFUSED);
    // Same wording as recordOutcome(): the mirror and phone tell a rollback by it
    const message = resumed
      ? `Update to v${version} was not installed: ${reason}; ` +
        `SkyGlass went back to v${this.status.currentVersion}`
      : `Update to v${version} was not installed: ${reason}`;
    console.error(message);
    this.status.error = message;
    if (this.attempt?.version === version) {
      this.attempt.lastError = message;
      this.saveAttempt();
    }
    this.setProgress(
      resumed ? this.idleProgress() : { ...this.idleProgress(), phase: 'error', error: message }
    );
  }

  getStatus(): UpdateStatus {
    return { ...this.status };
  }

  /**
   * Change the phone-editable settings. Keys left undefined keep their value.
   * Saved to data/update-config.json so they survive a restart.
   */
  setConfig(config: Partial<PersistedUpdateConfig>): void {
    const changes: Partial<PersistedUpdateConfig> = {};
    if (config.autoUpdate !== undefined) changes.autoUpdate = config.autoUpdate;
    if (config.autoDownload !== undefined) changes.autoDownload = config.autoDownload;
    if (config.checkInterval !== undefined) changes.checkInterval = config.checkInterval;

    this.config = { ...this.config, ...changes };
    this.status.autoUpdateEnabled = this.config.autoUpdate;
    this.status.autoDownloadEnabled = this.config.autoDownload;
    this.saveConfig();

    if (changes.checkInterval !== undefined) {
      this.scheduleCheck();
    }
  }

  private saveConfig(): void {
    const { autoUpdate, autoDownload, checkInterval } = this.config;
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      const tmp = `${this.configFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ autoUpdate, autoDownload, checkInterval }, null, 2));
      fs.renameSync(tmp, this.configFile);
    } catch (error) {
      console.error('Failed to save update settings:', error);
    }
  }

  getConfig(): UpdateConfig {
    return { ...this.config };
  }

  stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    if (this.launchWatch) {
      clearInterval(this.launchWatch);
      this.launchWatch = null;
    }
  }
}

export const updateService = new UpdateService();
