import type { Api } from './dom.ts';

interface DevData {
  overview: unknown[];
  queue: unknown[];
  issues: unknown[];
  icons: Record<string, string>;
  repos: Record<string, unknown>;
  prs: Record<string, unknown>;
}

export function createBrowserApi(): Api {
  const events = new EventTarget();
  let dev: Promise<DevData> | null = null;
  const devData = (): Promise<DevData> => (dev ??= fetch('dev-data.json', { cache: 'no-cache' })
    .then((r) => r.json() as Promise<DevData>)
    .catch(() => ({ overview: [], queue: [], issues: [], icons: {}, repos: {}, prs: {} })));
  async function readSnapshot(): Promise<unknown> {
    const response = await fetch('dev-snapshot.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error(`Snapshot request failed: ${response.status}`);
    return response.json();
  }

  return {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const answer = (v: unknown): T => v as T;
      if (cmd === 'get_snapshot') return answer(await readSnapshot());
      if (cmd === 'get_meta') return answer({ opacity: 0.96, always_on_top: false, shortcut: 'CmdOrCtrl+Shift+G', high_quality: 75 });
      if (cmd === 'open_url') {
        const url = typeof args?.url === 'string' ? new URL(args.url) : null;
        if (!url || url.origin !== 'https://github.com' || url.protocol !== 'https:' || url.username || url.password) {
          throw new Error('Only HTTPS links to github.com are allowed.');
        }
        const target = new URL('https://github.com/');
        target.pathname = url.pathname;
        target.search = url.search;
        target.hash = url.hash;
        window.open(target.href, '_blank', 'noopener,noreferrer');
        return answer(null);
      }
      if (cmd === 'refresh_now') {
        dev = null;
        events.dispatchEvent(new Event('pr:changed'));
        try {
          const snapshot = await readSnapshot();
          events.dispatchEvent(new CustomEvent('craft:snapshot', { detail: snapshot }));
        } catch {
          console.warn('Could not refresh the browser snapshot.');
        }
        return answer(null);
      }
      if (!['get_pr_overview', 'get_pr_queue', 'get_pr_repo', 'get_pr'].includes(cmd)) return answer(null);
      const d = await devData();
      if (cmd === 'get_pr_overview') {
        return answer({
          repos: d.overview,
          issues: d.issues,
          icons: d.icons,
          status: {
            points_last_hour: 0, max_points_per_hour: 2500, backlog: 0, histories_pending: 0, poll_secs: 1800,
            stale_after_secs: 0, token_rejected: false,
            claude: { enabled: true, available: true, model: 'preview', spent_today: 0, max_usd_per_day: 5, runs_last_hour: 0, max_runs_per_hour: 12 },
          },
        });
      }
      if (cmd === 'get_pr_queue') return answer(d.queue);
      if (cmd === 'get_pr_repo') return answer(d.repos[String(args?.repo)] ?? null);
      return answer(d.prs[`${String(args?.repo)}#${String(args?.number)}`] ?? null);
    },
    listen<T>(event: string, fn: (payload: T) => void) {
      events.addEventListener(event, (e) => fn((e as CustomEvent<T>).detail));
    },
    startResize() {},
  };
}
