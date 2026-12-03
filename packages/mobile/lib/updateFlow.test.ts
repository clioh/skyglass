import { describe, it, expect } from 'vitest';
import type { UpdateStatus } from './api';
import {
  INSTALL_SLOW_MS,
  INSTALL_STUCK_MS,
  followInstall,
  formatBytes,
  formatEta,
  friendlyUpdateError,
  isBusyPhase,
  isInstallFailure,
  parseReleaseNotes,
  plainInline,
  type TrackedInstall,
} from './updateFlow';

const T0 = 1_000_000;
const tracked = (over: Partial<TrackedInstall> = {}): TrackedInstall => ({
  from: '0.1.3',
  to: '0.1.4',
  startedAt: T0,
  wentDown: false,
  ...over,
});
const status = (
  currentVersion: string,
  phase: UpdateStatus['downloadProgress']['phase'],
  error?: string
) => ({
  currentVersion,
  downloadProgress: { phase, percent: 0, speed: 0, eta: 0, error },
});

describe('followInstall', () => {
  it('keeps waiting while the mirror reports installing', () => {
    const r = followInstall(tracked(), status('0.1.3', 'installing'), T0 + 5000);
    expect(r.outcome).toEqual({ kind: 'waiting', slow: false, stuck: false, down: false });
    expect(r.tracked.wentDown).toBe(false);
  });

  it('records that the mirror went down and keeps waiting', () => {
    const r = followInstall(tracked(), null, T0 + 10_000);
    expect(r.outcome).toMatchObject({ kind: 'waiting', down: true });
    expect(r.tracked.wentDown).toBe(true);
  });

  it('reports success when the mirror comes back on another version', () => {
    const r = followInstall(tracked({ wentDown: true }), status('0.1.4', 'idle'), T0 + 90_000);
    expect(r.outcome).toEqual({ kind: 'updated', version: '0.1.4' });
  });

  it('reports a rollback when it comes back on the same version', () => {
    const r = followInstall(tracked({ wentDown: true }), status('0.1.3', 'idle'), T0 + 90_000);
    expect(r.outcome).toEqual({ kind: 'rolledBack', version: '0.1.3' });
  });

  it('reports a rollback when the restart happened between two polls', () => {
    const back =
      'Update to v0.1.4 was not installed: Health check failed; SkyGlass went back to v0.1.3';
    const r = followInstall(tracked(), { ...status('0.1.3', 'idle'), error: back }, T0 + 90_000);
    expect(r.outcome.kind).toBe('rolledBack');
  });

  it('only the end of an install seen (no restart, no error): finished, not a rollback', () => {
    // e.g. tracking started on the new version while update.sh ran its last health checks
    const r = followInstall(tracked({ from: '0.1.4' }), status('0.1.4', 'idle'), T0 + 30_000);
    expect(r.outcome).toEqual({ kind: 'finished' });
  });

  it('reports a refusal when update.sh gave up without restarting anything', () => {
    const reason = 'Update to v0.1.4 was not installed: Not enough free disk space';
    const r = followInstall(tracked(), status('0.1.3', 'error', reason), T0 + 6000);
    expect(r.outcome).toEqual({ kind: 'refused', reason });
  });

  it('flags slow and stuck installs but never gives up', () => {
    const slow = followInstall(tracked({ wentDown: true }), null, T0 + INSTALL_SLOW_MS);
    expect(slow.outcome).toMatchObject({ kind: 'waiting', slow: true, stuck: false });
    const stuck = followInstall(tracked({ wentDown: true }), null, T0 + INSTALL_STUCK_MS + 1);
    expect(stuck.outcome).toMatchObject({ kind: 'waiting', slow: true, stuck: true });
  });
});

describe('parseReleaseNotes', () => {
  it('turns GitHub Markdown into headings, bullets and plain text', () => {
    const md = [
      "## What's Changed",
      '* **Weather**: faster METAR refresh by @someone in [#12](https://github.com/x/y/pull/12)',
      '- Fixed `TAF` parsing',
      '',
      '```',
      'code that should not show',
      '```',
      '---',
      'Plain paragraph with _emphasis_.',
      '**Full Changelog**: https://github.com/x/y/compare/v1...v2',
    ].join('\n');
    const { lines, more } = parseReleaseNotes(md);
    expect(more).toBe(false);
    expect(lines).toEqual([
      { kind: 'heading', text: "What's Changed" },
      { kind: 'bullet', text: 'Weather: faster METAR refresh by @someone in #12' },
      { kind: 'bullet', text: 'Fixed TAF parsing' },
      { kind: 'text', text: 'Plain paragraph with emphasis.' },
    ]);
  });

  it('caps the line count and drops a dangling heading', () => {
    const md = ['- a', '- b', '## Next', '- c'].join('\n');
    expect(parseReleaseNotes(md, 3)).toEqual({
      lines: [
        { kind: 'bullet', text: 'a' },
        { kind: 'bullet', text: 'b' },
      ],
      more: true,
    });
  });

  it('handles empty notes', () => {
    expect(parseReleaseNotes('')).toEqual({ lines: [], more: false });
    expect(parseReleaseNotes(null)).toEqual({ lines: [], more: false });
  });

  it('leaves snake_case and arithmetic alone', () => {
    expect(plainInline('set presence_timeout to 2 * 30')).toBe('set presence_timeout to 2 * 30');
  });
});

describe('friendlyUpdateError', () => {
  it('hides "download already in progress" (not a failure)', () => {
    expect(friendlyUpdateError('Download already in progress')).toBeNull();
  });

  it('explains network problems on the mirror', () => {
    expect(
      friendlyUpdateError(
        'Could not reach the update server to verify the release; try again later'
      )
    ).toMatch(/WiFi/);
    expect(friendlyUpdateError('Could not fetch release info')).toMatch(/WiFi/);
  });

  it('explains a refused install with its reason', () => {
    expect(
      friendlyUpdateError(
        'Update to v0.1.4 was not installed: Not enough free disk space: need 900 MB, have 200 MB; nothing was changed'
      )
    ).toBe(
      'The update was not installed and your mirror is unchanged. Your mirror doesn’t have enough free space to install this update.'
    );
    expect(
      friendlyUpdateError('Update to v0.1.4 was not installed: see logs/update-output.log')
    ).toBe('The update was not installed and your mirror is unchanged.');
  });

  it('explains a rollback the mirror reports after restarting', () => {
    const msg =
      'Update to v0.1.4 was not installed: Health check failed: backend not healthy within 120s; SkyGlass went back to v0.1.3';
    expect(friendlyUpdateError(msg)).toBe(
      'The update to v0.1.4 didn\u2019t install, so your mirror went back to v0.1.3. It is working normally; you can try again later.'
    );
    expect(isInstallFailure(msg)).toBe(true);
    expect(isInstallFailure('Could not fetch release info')).toBe(false);
  });

  it('explains a busy installer', () => {
    expect(
      friendlyUpdateError('Another update is being installed; try again in a few minutes')
    ).toMatch(/already being installed/);
  });

  it('explains damaged downloads and signature failures', () => {
    expect(
      friendlyUpdateError('Downloaded update is damaged or incomplete; please download it again')
    ).toMatch(/Download the update again/);
    expect(
      friendlyUpdateError('Release signature is not valid for this version; refusing to install')
    ).toMatch(/verified/);
  });

  it('keeps unknown messages and passes empty ones through', () => {
    expect(friendlyUpdateError('Something odd')).toBe('Something odd');
    expect(friendlyUpdateError(undefined)).toBeNull();
  });
});

describe('formatting', () => {
  it('formats sizes and ETAs', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(undefined)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 ** 4)).toBe('5120 GB');
    expect(formatEta(0)).toBe('');
    expect(formatEta(42)).toBe('42 s left');
    expect(formatEta(600)).toBe('about 10 min left');
  });

  it('knows the busy phases', () => {
    expect(isBusyPhase('downloading')).toBe(true);
    expect(isBusyPhase('installing')).toBe(true);
    expect(isBusyPhase('complete')).toBe(false);
    expect(isBusyPhase(undefined)).toBe(false);
  });
});
