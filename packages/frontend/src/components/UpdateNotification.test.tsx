import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  INSTALL_SLOW_MS,
  INSTALL_STUCK_MS,
  UpdateNotificationView,
  followInstall,
  friendlyUpdateError,
  pollDelay,
  releaseNoteLines,
  type InstallState,
  type TrackedInstall,
  type UpdateNotificationViewProps,
  type UpdateStatus,
} from './UpdateNotification';

function status(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    updateAvailable: true,
    currentVersion: '0.1.3',
    latestVersion: '0.1.4',
    releaseNotes: '',
    releaseName: 'v0.1.4',
    publishedAt: '2026-11-30T12:00:00Z',
    downloadSize: 50 * 1024 * 1024,
    lastChecked: 1,
    downloadReady: false,
    downloadProgress: {
      phase: 'idle',
      bytesDownloaded: 0,
      totalBytes: 0,
      percent: 0,
      speed: 0,
      eta: 0,
    },
    ...over,
  };
}

const noop = () => {};
function render(over: Partial<UpdateNotificationViewProps> = {}) {
  return renderToStaticMarkup(
    <UpdateNotificationView
      status={status()}
      install={null}
      justUpdated={null}
      dismissedVersion={null}
      showDetails={false}
      busy={null}
      actionError={null}
      onDismiss={noop}
      onToggleDetails={noop}
      onDownload={noop}
      onInstall={noop}
      onCloseResult={noop}
      {...over}
    />
  );
}

const T0 = 1_000_000;
const tracked = (over: Partial<TrackedInstall> = {}): TrackedInstall => ({
  from: '0.1.3',
  to: '0.1.4',
  startedAt: T0,
  wentDown: false,
  ...over,
});
const polled = (
  version: string,
  phase: UpdateStatus['downloadProgress']['phase'],
  error?: string
) =>
  status({
    currentVersion: version,
    downloadProgress: { ...status().downloadProgress, phase, error },
  });

describe('followInstall', () => {
  it('only the end of an install seen (no restart, no error): finished, not a rollback', () => {
    expect(followInstall(tracked({ from: '0.1.4' }), polled('0.1.4', 'idle'), T0)).toEqual({
      phase: 'finished',
    });
  });

  it("same version with the backend's rollback message: rolled back", () => {
    const s = {
      ...polled('0.1.3', 'idle'),
      error: 'Update to v0.1.4 was not installed: x; SkyGlass went back to v0.1.3',
    };
    expect(followInstall(tracked(), s, T0)).toEqual({ phase: 'rolledBack', version: '0.1.3' });
  });

  it('waits while installing and remembers that SkyGlass went down', () => {
    expect(followInstall(tracked(), polled('0.1.3', 'installing'), T0 + 1000)).toMatchObject({
      phase: 'waiting',
      wentDown: false,
    });
    expect(followInstall(tracked(), null, T0 + 1000)).toMatchObject({
      phase: 'waiting',
      wentDown: true,
    });
  });

  it('tells success, rollback and refusal apart', () => {
    expect(followInstall(tracked({ wentDown: true }), polled('0.1.4', 'idle'), T0)).toEqual({
      phase: 'updated',
      version: '0.1.4',
    });
    expect(followInstall(tracked({ wentDown: true }), polled('0.1.3', 'idle'), T0)).toEqual({
      phase: 'rolledBack',
      version: '0.1.3',
    });
    const reason = 'Update to v0.1.4 was not installed: Another update is already running (pid 4)';
    expect(followInstall(tracked(), polled('0.1.3', 'error', reason), T0)).toEqual({
      phase: 'refused',
      reason,
    });
  });

  it('never gives up, but says when it is slow or stuck', () => {
    expect(followInstall(tracked(), null, T0 + INSTALL_SLOW_MS)).toMatchObject({
      phase: 'waiting',
      slow: true,
      stuck: false,
    });
    expect(followInstall(tracked(), null, T0 + INSTALL_STUCK_MS)).toMatchObject({
      phase: 'waiting',
      stuck: true,
    });
  });
});

describe('pollDelay', () => {
  it('polls fast while downloading or restarting, slowly otherwise', () => {
    expect(pollDelay(status(), false, false)).toBe(60_000);
    expect(pollDelay(null, false, false)).toBe(60_000);
    expect(pollDelay(status(), false, true)).toBe(1000);
    expect(pollDelay(polled('0.1.3', 'downloading'), false, false)).toBe(1000);
    expect(pollDelay(status(), true, false)).toBe(3000);
  });
});

describe('releaseNoteLines', () => {
  it('strips Markdown syntax', () => {
    const md = [
      "## What's Changed",
      '* **Weather**: faster METAR by @x in [#12](https://github.com/a/b/pull/12)',
      '- Fixed `TAF` parsing',
      '```',
      'not shown',
      '```',
      '**Full Changelog**: https://github.com/a/b/compare/v1...v2',
    ].join('\n');
    expect(releaseNoteLines(md)).toEqual([
      'Weather: faster METAR by @x in #12',
      'Fixed TAF parsing',
    ]);
  });
});

describe('friendlyUpdateError', () => {
  it('rewrites log-style messages', () => {
    expect(friendlyUpdateError('Could not fetch release info')).toMatch(/WiFi/);
    expect(
      friendlyUpdateError('Update to v0.1.4 was not installed: see logs/update-output.log')
    ).toBe('Not installed; SkyGlass is unchanged.');
    expect(friendlyUpdateError(undefined)).toBeNull();
    expect(
      friendlyUpdateError(
        'Update to v0.1.4 was not installed: npm install failed; SkyGlass went back to v0.1.3'
      )
    ).toBe('v0.1.4 didn\u2019t install; SkyGlass went back to v0.1.3.');
    expect(
      friendlyUpdateError(
        'Update to v0.1.4 was not installed: the installer stopped before changing anything'
      )
    ).toBe('Not installed; SkyGlass is unchanged.');
  });
});

describe('UpdateNotificationView', () => {
  it('renders nothing without an update', () => {
    expect(render({ status: null })).toBe('');
    expect(render({ status: status({ updateAvailable: false }) })).toBe('');
  });

  it('stays dismissed for that version only', () => {
    expect(render({ dismissedVersion: '0.1.4' })).toBe('');
    expect(render({ dismissedVersion: '0.1.3' })).toContain('Update available');
  });

  it('shows a download started elsewhere even when dismissed', () => {
    const html = render({
      dismissedVersion: '0.1.4',
      status: status({
        downloadProgress: {
          phase: 'downloading',
          bytesDownloaded: 1024 * 1024,
          totalBytes: 2 * 1024 * 1024,
          percent: 50,
          speed: 0,
          eta: 0,
        },
      }),
    });
    expect(html).toContain('Downloading update');
    expect(html).toContain('50%');
  });

  it('shows the reason a download failed in plain words', () => {
    const html = render({
      status: status({
        error: 'Could not reach the update server to verify the release; try again later',
        downloadProgress: {
          ...status().downloadProgress,
          phase: 'error',
          error: 'Could not reach the update server to verify the release; try again later',
        },
      }),
    });
    expect(html).toContain('Check the WiFi connection');
    expect(html).toContain('Try again');
  });

  it('hides the Details button when there are no release notes', () => {
    expect(render()).not.toContain('Details');
    expect(render({ status: status({ releaseNotes: '- Faster TAF' }) })).toContain('Details');
  });

  it('hides the buttons while an install is starting', () => {
    const html = render({ busy: 'install', status: status({ downloadReady: true }) });
    expect(html).toContain('Starting the update');
    expect(html).not.toContain('Install now');
  });

  it('follows an install through restart, rollback and refusal', () => {
    const waiting: InstallState = {
      phase: 'waiting',
      ...tracked({ wentDown: true }),
      slow: false,
      stuck: false,
    };
    expect(render({ install: waiting })).toContain('SkyGlass is restarting');
    expect(render({ install: { ...waiting, slow: true, stuck: true } })).toContain('Unplug');

    const rolled = render({ install: { phase: 'rolledBack', version: '0.1.3' } });
    expect(rolled).toContain('went back to v0.1.3');
    expect(rolled).toContain('aria-label="Close"');

    expect(
      render({
        install: {
          phase: 'refused',
          reason: 'Update to v0.1.4 was not installed: Not enough free disk space: need 1 MB',
        },
      })
    ).toContain('Not enough free space on the mirror');
  });

  it('says Updated after the reload', () => {
    expect(render({ justUpdated: '0.1.4', status: null })).toContain('Updated to v0.1.4');
  });
});
