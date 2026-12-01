/**
 * Build watch: reloads the mirror page when a different UI build is installed.
 *
 * The kiosk browser (scripts/kiosk.sh) runs for weeks without a reload, so an
 * update that replaces packages/frontend/dist (update.sh, npm run deploy:dev,
 * a rebuild over SSH) would otherwise leave the glass on the old UI while the
 * backend runs the new code. Only the in-app updater reloaded the page.
 *
 * Every CHECK_EVERY_MS the page fetches index.html and compares its entry
 * script with the one this page was loaded from. When they differ and the new
 * script is actually there (a build in progress can leave index.html pointing
 * at a file not yet written), the page reloads. Under the Vite dev server the
 * entry is always /src/main.tsx, so this never fires there.
 */

export const CHECK_EVERY_MS = 60_000;

/** The entry module script's src in an index.html, or null when there is none. */
export function entryScript(html: string): string | null {
  const tags = html.match(/<script\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!/\btype\s*=\s*["']?module["']?/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (src) return src[1];
  }
  return null;
}

/** Path of a script URL as written in index.html ("/assets/index-x.js"). */
function pathOf(src: string, base: string): string {
  try {
    return new URL(src, base).pathname;
  } catch {
    return src;
  }
}

export interface BuildWatchDeps {
  /** Entry script src of the running page (from its own index.html). */
  current: string;
  /** Page origin, to resolve srcs. */
  base: string;
  fetch: typeof fetch;
  reload: () => void;
}

/**
 * One check. Resolves true when it reloaded the page. Network errors, a
 * missing or unreadable index.html and a new script that is not served yet all
 * count as "no change"; the next check tries again.
 */
export async function checkForNewBuild(deps: BuildWatchDeps): Promise<boolean> {
  try {
    const res = await deps.fetch('/', { cache: 'no-store' });
    if (!res.ok) return false;
    const next = entryScript(await res.text());
    if (!next || pathOf(next, deps.base) === pathOf(deps.current, deps.base)) return false;

    const script = await deps.fetch(next, { method: 'HEAD', cache: 'no-store' });
    if (!script.ok) return false;

    deps.reload();
    return true;
  } catch {
    return false;
  }
}

/** Starts the periodic check. Returns a stop function. */
export function startBuildWatch(): () => void {
  const el = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
  const current = el?.getAttribute('src');
  if (!current) return () => {};

  const deps: BuildWatchDeps = {
    current,
    base: window.location.origin,
    fetch: window.fetch.bind(window),
    reload: () => window.location.reload(),
  };
  let busy = false;
  const timer = window.setInterval(() => {
    if (busy) return;
    busy = true;
    void checkForNewBuild(deps).finally(() => {
      busy = false;
    });
  }, CHECK_EVERY_MS);
  return () => window.clearInterval(timer);
}
