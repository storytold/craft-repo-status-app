// Entry point. Inside Tauri the UI talks to the Rust side; in a plain browser it
// loads ./dev-snapshot.json (`make snapshot`) and ./dev-data.json (`make dump`), so
// the UI can be iterated on without the app.

import { start } from './app.ts';
import { createBrowserApi } from './browser-api.ts';
import type { Api } from './app.ts';
import type { Route } from './pr-app.ts';

const TAURI = window.__TAURI__;
const api: Api = TAURI
  ? {
      invoke: (cmd, args) => TAURI.core.invoke(cmd, args),
      listen: (ev, fn) => { void TAURI.event.listen(ev, (e) => fn(e.payload as never)); },
      startResize: () => { void TAURI.window.getCurrentWindow().startResizeDragging('SouthEast'); },
    }
  : createBrowserApi();

/** In a browser, `?repo=o/r&pr=1`, `?repo=o/r`, `?pr-view=queue` or `?pr-view=issues` opens the PR tab there. */
function prRouteFromUrl(): Route | undefined {
  const q = new URLSearchParams(location.search);
  const repo = q.get('repo');
  const pr = Number(q.get('pr'));
  if (repo && pr) return { view: 'pr', repo, number: pr, from: 'repo' };
  if (repo) return { view: 'repo', repo };
  const view = q.get('pr-view');
  return view === 'queue' || view === 'issues' ? { view } : undefined;
}

start(api, TAURI ? undefined : prRouteFromUrl());
