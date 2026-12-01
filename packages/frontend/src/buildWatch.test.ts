import { describe, expect, it, vi } from 'vitest';
import { checkForNewBuild, entryScript, type BuildWatchDeps } from './buildWatch';

const html = (src: string) => `<!DOCTYPE html>
<html><head>
  <script type="module" crossorigin src="${src}"></script>
  <link rel="stylesheet" crossorigin href="/assets/index-C6aZInj4.css">
</head><body><div id="root"></div></body></html>`;

describe('entryScript', () => {
  it('finds the module script in a Vite index.html', () => {
    expect(entryScript(html('/assets/index-DK1FWDNS.js'))).toBe('/assets/index-DK1FWDNS.js');
  });

  it('skips classic scripts and scripts without src', () => {
    const page = `<script>var x = 1;</script><script src="/legacy.js"></script>
      <script type="module">import "/x.js";</script>
      <script type="module" src='/assets/main.js'></script>`;
    expect(entryScript(page)).toBe('/assets/main.js');
  });

  it('is null when there is no module script', () => {
    expect(entryScript('<html><body>Bad gateway</body></html>')).toBeNull();
  });
});

function deps(
  served: { index?: string | Error; indexStatus?: number; scriptStatus?: number },
  current = '/assets/index-OLD.js'
) {
  const reload = vi.fn();
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'HEAD') {
      return new Response(null, { status: served.scriptStatus ?? 200 });
    }
    if (served.index instanceof Error) throw served.index;
    return new Response(served.index ?? html(current), { status: served.indexStatus ?? 200 });
  });
  const d: BuildWatchDeps = {
    current,
    base: 'http://localhost:3001',
    fetch: fetchMock as unknown as typeof fetch,
    reload,
  };
  return { d, reload, fetchMock };
}

describe('checkForNewBuild', () => {
  it('reloads when index.html points at a new build that is served', async () => {
    const { d, reload, fetchMock } = deps({ index: html('/assets/index-NEW.js') });
    expect(await checkForNewBuild(d)).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      '/assets/index-NEW.js',
      expect.objectContaining({ method: 'HEAD' })
    );
  });

  it('does nothing when the build is the same', async () => {
    const { d, reload } = deps({});
    expect(await checkForNewBuild(d)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('treats an absolute URL to the same script as the same build', async () => {
    const { d, reload } = deps({ index: html('http://localhost:3001/assets/index-OLD.js') });
    expect(await checkForNewBuild(d)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('waits while the new script is not there yet (build in progress)', async () => {
    const { d, reload } = deps({ index: html('/assets/index-NEW.js'), scriptStatus: 404 });
    expect(await checkForNewBuild(d)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('ignores a failed or unreadable index.html', async () => {
    for (const served of [
      { index: new Error('offline') },
      { index: html('/assets/index-NEW.js'), indexStatus: 503 },
      { index: '<html>restarting</html>' },
    ]) {
      const { d, reload } = deps(served);
      expect(await checkForNewBuild(d)).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    }
  });
});
