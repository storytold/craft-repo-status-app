// Craft Status UI: the window's chrome and tabs. Downloads renders the snapshot pushed
// by the Rust status poller; the PR tab, with its issue lists, is pr-app.ts. main.ts picks
// the Tauri API, or a browser stand-in, and calls `start`.

import {
  downloadRows, ALL_TIME, COLUMNS, RECENT, WINDOWS, MANUAL, windowById, value, orderedEntries, nextSort, dropIndex,
  freshness, ago, formatRate, formatRatio, totals, tokenStatus, isRefreshing, isThirdParty,
  REPO_KINDS, isRepoHidden, toggleKind, manualOrder, reorderVisible,
} from './model.ts';
import type { BuildLag, BuildMode, Column, DownloadRow, Meta, RepoEntry, RepoStats, Snapshot, Sort, Value } from './model.ts';
import { startPrs } from './pr-app.ts';
import type { Route } from './pr-app.ts';
import { $, DAY, classes, el, headingLabel, load, localTime, save } from './dom.ts';
import type { Api } from './dom.ts';

export type { Api } from './dom.ts';

type View = 'repos' | 'prs';

const asView = (v: string | null): View => (v === 'prs' ? v : 'repos');

interface State {
  snap: Snapshot | null;
  meta: Meta;
  view: View;
  buildMode: BuildMode;
  sort: Sort;
  order: string[];
  window: string;
  /** The ids of the REPO_KINDS toggled off. */
  hiddenKinds: string[];
}

// ───────────────────────────── formatting ─────────────────────────────

const clock = (t: number): string => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const num = (n: number | string | null | undefined): string => Number(n ?? 0).toLocaleString('en-US');
const gh = (repo: string, path = ''): string => `https://github.com/${repo}${path}`;
const shortName = (repo: string): string => repo.split('/').pop() ?? repo;

function groupStart(i: number): string {
  return i > 0 && COLUMNS[i - 1]!.group !== COLUMNS[i]!.group ? 'group-start' : '';
}

function repoTooltip(entry: RepoEntry): string {
  if (entry.error) return `Last attempt failed: ${entry.error}`;
  if (entry.inaccessible) return 'Not accessible (private, or not found)';
  if (entry.fetched_at) return `Fetched ${localTime(entry.fetched_at)}`;
  return 'Not fetched yet';
}

function commitsSinceBuildTip(lag: BuildLag, latestBuild: string | null, v: Value): string {
  const short = (sha: string | null) => sha?.slice(0, 7);
  if (lag.basis === 'exact') {
    return `${num(v)} commits on main since ${latestBuild} (${short(lag.from_sha)})`;
  }
  if (lag.basis === 'branched') {
    return `${latestBuild}’s commit isn’t on main: ~${num(v)} commits on main since the two split`;
  }
  const fromShaText = lag.from_sha ? `, counted from ${short(lag.from_sha)}` : '';
  return `${latestBuild}’s commit shares no history with main: ~${num(v)} commits on main are newer than it${fromShaText}`;
}

function urgencyCell(v: Value): HTMLElement {
  const a = Math.min(1, Number(v) / 350) * 0.45;
  return el('span', { class: 'urgency', style: `background: rgb(var(--hot-rgb) / ${a.toFixed(2)})` }, String(Math.round(Number(v))));
}

function downloadsTotalCell(v: Value): Node {
  if (v === null) return el('span', { class: 'muted', title: 'Only known for All time: choose it in the dropdown above' }, '—');
  return document.createTextNode(num(v));
}

function recentCell(s: RepoStats, v: Value, window: string): HTMLElement {
  if (v === null) {
    const why = window === 'release' && !s.latest_build ? 'No release yet' : 'Not fetched yet for this window';
    return el('span', { class: 'muted', title: why }, '—');
  }
  const title = window === 'release' && s.latest_build
    ? `Since ${s.latest_build}, published ${localTime(s.latest_build_at)} (${ago(s.latest_build_at)} ago)`
    : null;
  return el('span', { class: v ? 'active' : 'zero', title }, num(v));
}

function prBacklogCell(s: RepoStats, v: Value): HTMLElement {
  if (v === null) return el('span', { class: 'muted' }, '—');
  return el('span', {
    class: v ? '' : 'zero',
    title: `${num(s.open_prs)} open PRs, ${num(s.since_build?.commits ?? 0)} unreleased commits`,
  }, formatRatio(Number(v)));
}

function latestBuildRateCell(entry: DownloadRow, s: RepoStats, v: Value): HTMLElement {
  if (v === null) return el('span', { class: 'muted' }, '—');
  return el('span', {
    class: v ? '' : 'zero',
    title: `${num(entry.build?.downloads ?? s.latest_build_downloads)} downloads of ${entry.build?.tag ?? s.latest_build}, out ${ago(entry.build ? entry.build.published_at : s.latest_build_at, Date.parse(String(entry.fetched_at)))} when counted`,
  }, formatRate(Number(v)));
}

function dateCell(col: Column, v: Value): HTMLElement {
  if (!v) return el('span', { class: 'muted' }, '—');
  const old = col.key === 'oldest_open_pr_at' && Date.now() - Date.parse(String(v)) > 14 * DAY;
  return el('span', { title: localTime(String(v)), class: old ? 'old' : '' }, ago(String(v)));
}

function footCellText(c: Column, i: number, repoCount: number, t: Record<string, number>, window: string): string {
  if (i === 0) return `${repoCount} repos`;
  if (c.allTimeOnly === true && window !== ALL_TIME) return '';
  if (c.kind === 'ratio') return formatRatio(t[c.key] ?? 0);
  if (c.kind === 'num') return num(Math.round(t[c.key] ?? 0));
  return '';
}

function failedSummary(failing: RepoEntry[]): string | null {
  if (!failing.length) return null;
  const noun = failing.length > 1 ? 'repos' : 'repo';
  const failures = failing.map((r) => `${shortName(r.repo)} (${r.error})`).join('; ');
  return `${failing.length} ${noun} failed last poll: ${failures}`;
}

function nextFetchText(snap: Snapshot): string {
  if (snap.refreshing) return 'Fetching from GitHub…';
  if (snap.next_refresh_at) {
    const mins = Math.round(snap.poll_secs / 60);
    return `Next fetch ${clock(Date.parse(snap.next_refresh_at))} · each repo every ${mins} min`;
  }
  return '';
}

function updateFreshPill(snap: Snapshot, stale: boolean): void {
  const pill = $('fresh-pill');
  if (snap.refreshing) {
    pill.className = 'pill refreshing';
    pill.textContent = 'REFRESHING';
  } else if (stale) {
    pill.className = 'pill stale';
    pill.textContent = 'STALE';
  } else {
    pill.className = 'pill fresh';
    pill.textContent = 'FRESH';
  }
}

function formatRefreshedText(oldest: number | null, last: number | null): string {
  if (oldest === null) {
    return last ? `Partial data · last full refresh ${clock(last)}` : 'No data yet';
  }
  let text = `Data as of ${clock(oldest)} (${ago(new Date(oldest).toISOString())} ago)`;
  if (last && Math.abs(last - oldest) > 60e3) {
    text += ` · last full refresh ${clock(last)}`;
  }
  return text;
}

/** The toolbar's refresh arrow, as an element (SVG needs its namespace). */
function refreshIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3');
  svg.append(path);
  return svg;
}

/**
 * Starts the UI in the current document. Call once; returns a function that stops
 * its clocks. `prRoute` opens the PR tab at that view.
 */
export function start(api: Api, prRoute?: Route): () => void {
  const hasPrData = !document.querySelector('[data-view="prs"]:disabled');
  const state: State = {
    snap: null,
    meta: {},
    view: !hasPrData ? 'repos' : prRoute ? 'prs' : asView(new URLSearchParams(location.search).get('view') ?? load<string>('view', 'repos')),
    buildMode: load<BuildMode>('buildMode', 'all'),
    sort: load<Sort>('sort', { key: 'urgency', dir: 'desc' }),
    order: load<string[]>('order', []),
    window: windowById(load('window', '')).id,
    hiddenKinds: load<string[]>('hiddenKinds', []),
  };

  function openUrl(url: string, ev?: Event): void {
    ev?.stopPropagation();
    api.invoke('open_url', { url }).catch((e: unknown) => console.warn(e));
  }

  const link = (text: string, url: string, cls = ''): HTMLElement =>
    el('span', { class: `link ${cls}`, onclick: (e: Event) => openUrl(url, e) }, text);

  /** The repo's app icon; repos without one (libraries) get a lettered tile, unfetched ones a blank. */
  function appIcon(entry: Pick<RepoEntry, 'repo'> & Partial<RepoEntry>): HTMLElement {
    if (entry.icon) return el('img', { class: 'app-icon', src: entry.icon, alt: '' });
    if (!entry.stats) return el('span', { class: 'app-icon pending', 'aria-hidden': 'true' });
    return el('span', { class: 'app-icon none', 'aria-hidden': 'true' }, shortName(entry.repo).charAt(0).toUpperCase());
  }

  /** A "3P" tag for repos outside our own GitHub org; null for ours. */
  const thirdPartyTag = (repo: string): HTMLElement | null =>
    isThirdParty(repo) ? el('span', { class: 'third-party', title: `Third-party app (${repo.split('/')[0]})` }, '3P') : null;

  const nameCell = (entry: RepoEntry, v: Value): HTMLElement =>
    el('span', { class: 'repo', title: repoTooltip(entry) }, el('span', { class: 'dot' }), appIcon(entry), link(String(v), gh(entry.repo)), thirdPartyTag(entry.repo));

  const fetchedCell = (entry: RepoEntry, v: Value): HTMLElement => {
    const age = v ? el('span', { title: `Fetched ${localTime(String(v))}` }, ago(String(v))) : el('span', { class: 'muted', title: 'Not fetched yet' }, '—');
    return el('span', { class: 'fetched' }, age, rowRefresh(entry));
  };

  const commitsSinceBuildCell = (entry: RepoEntry, s: RepoStats, v: Value): HTMLElement => {
    const lag = s.since_build;
    if (!lag) return el('span', { class: 'muted' }, '—');
    const tip = commitsSinceBuildTip(lag, s.latest_build, v);
    const from = lag.basis === 'by_date' ? lag.from_sha : s.latest_build;
    const text = `${lag.basis === 'exact' ? '' : '~'}${num(v)}`;
    const cls = v ? '' : 'zero';
    const content = from ? link(text, gh(entry.repo, `/compare/${encodeURIComponent(from)}...HEAD`), cls) : text;
    return el('span', { title: tip }, content);
  };

  const latestBuildCell = (entry: DownloadRow, v: Value): HTMLElement => {
    if (!v) return el('span', { class: 'muted' }, '—');
    const channel = entry.build ? el('span', { class: 'build-channel', 'data-channel': entry.build.channel },
      { stable: 'Stable', nightly: 'Nightly', prerelease: 'Pre' }[entry.build.channel]) : null;
    return el('span', {}, link(String(v), gh(entry.repo, `/releases/tag/${encodeURIComponent(String(v))}`)), channel);
  };

  function statsCell(entry: DownloadRow, s: RepoStats, col: Column, v: Value): Node {
    switch (col.key) {
      case 'urgency': return urgencyCell(v);
      case 'downloads_total': return downloadsTotalCell(v);
      case 'critical_issues': return el('span', { class: v ? 'crit' : 'zero' }, num(v));
      case 'open_prs': return link(num(v), gh(entry.repo, '/pulls'));
      case 'open_issues': return link(num(v), gh(entry.repo, '/issues'));
      case 'recent_commits':
      case 'recent_prs':
      case 'recent_merged':
      case 'recent_issues':
      case 'recent_people':
        return recentCell(s, v, state.window);
      case 'commits_since_build': return commitsSinceBuildCell(entry, s, v);
      case 'pr_backlog': return prBacklogCell(s, v);
      case 'latest_build_rate': return latestBuildRateCell(entry, s, v);
      case 'latest_build': return latestBuildCell(entry, v);
    }
    if (col.kind === 'date') return dateCell(col, v);
    return document.createTextNode(num(v));
  }

  /** Cell content for a column. */
  function cell(entry: DownloadRow, col: Column): Node {
    const v = value(entry, col.key, state.window);
    if (col.key === 'name') return nameCell(entry, v);
    if (col.key === 'fetched') return fetchedCell(entry, v);
    if (col.key === 'category') return v ? el('span', { class: 'category' }, String(v)) : el('span', { class: 'muted' }, '—');
    const s = entry.stats;
    if (!s) return entry.inaccessible ? document.createTextNode('') : el('span', { class: 'muted' }, '—');
    return statsCell(entry, s, col, v);
  }

  /** The tiny button that refetches just this row. */
  function rowRefresh(entry: RepoEntry): HTMLButtonElement {
    const busy = state.snap ? isRefreshing(state.snap, entry.repo) : false;
    return el('button', {
      class: classes('row-refresh', busy && 'spinning'),
      title: busy ? 'Refreshing this repo…' : `Refresh only ${shortName(entry.repo)}`,
      'aria-label': `Refresh ${shortName(entry.repo)}`,
      onclick: (e: Event) => {
        e.stopPropagation();
        (e.currentTarget as HTMLElement).classList.add('spinning');
        api.invoke('refresh_repo', { repo: entry.repo }).catch((err: unknown) => console.warn(err));
      },
    }, refreshIcon());
  }

  // ───────────────────────────── rendering ─────────────────────────────

  /** The group row, built once: rebuilding it would destroy the window
   * dropdown, closing it mid-choice whenever a poll or the clock re-renders. */
  let groupRow: HTMLTableRowElement | null = null;

  function renderHead(): void {
    if (!groupRow) {
      const row = el('tr', { class: 'groups' });
      let prev: string | null = null;
      for (const c of COLUMNS) {
        if (c.group === prev) { (row.lastChild as HTMLTableCellElement).colSpan += 1; continue; }
        prev = c.group;
        row.append(el('th', { class: c.group ? 'group-start' : '' }, c.group === RECENT ? windowPicker() : c.group));
      }
      $('thead').replaceChildren(row);
      groupRow = row;
    }
    const picker = groupRow.querySelector<HTMLSelectElement>('.window-picker')!;
    if (picker.value !== state.window) picker.value = state.window;
    const verticalHeadings = state.meta.table_headings?.downloads === 'vertical';
    $('table').classList.toggle('vertical-headings', verticalHeadings);
    const cols = el('tr', { class: 'cols' });
    COLUMNS.forEach((c, i) => {
      const sorted = state.sort.key === c.key;
      const vertical = verticalHeadings && c.kind !== 'text';
      cols.append(el('th', {
        title: c.title?.replace('{span}', windowById(state.window).span) ?? `Sort by ${c.label}`,
        class: classes(sorted && 'sorted', sorted && state.sort.dir === 'asc' && 'asc', groupStart(i), vertical && 'vertical'),
        onclick: () => {
          state.sort = nextSort(state.sort, c.key);
          save('sort', state.sort);
          render();
        },
      }, headingLabel(c.label, vertical)));
    });
    groupRow.nextSibling?.remove();
    $('thead').append(cols);
  }

  /** The dropdown that heads the recent-activity columns. */
  function windowPicker(): HTMLSelectElement {
    return el('select', {
      class: 'window-picker',
      'aria-label': 'Time window for recent activity',
      title: 'Time window for the activity columns',
      onchange: (e: Event) => { state.window = (e.target as HTMLSelectElement).value; save('window', state.window); render(); },
    }, WINDOWS.map((w) => el('option', { value: w.id }, w.label)));
  }

  /** The repos the toggles beside the tabs leave showing. */
  const shownRepos = (snap: Snapshot): RepoEntry[] =>
    snap.repos.filter((r) => !isRepoHidden(r.repo, r.category, state.hiddenKinds));

  function renderTable(snap: Snapshot): void {
    renderHead();
    const shown = shownRepos(snap);
    const builds = shown.flatMap(e => downloadRows(e, state.buildMode));
    const repos = [...new Map(builds.map(e => [e.repo, e])).values()];
    const rows = orderedEntries(builds, state.sort, state.order, state.window);
    const now = Date.now();
    $('tbody').replaceChildren(...rows.map((e) => {
      const stale = !e.fetched_at || now - Date.parse(e.fetched_at) > snap.stale_after_secs * 1000;
      return el('tr', {
        class: classes(stale && 'stale', e.error && 'error'),
        dataset: { repo: e.repo },
        title: hasPrData ? 'Click for this repo’s PRs and issues · drag to reorder' : 'Drag to reorder',
        onpointerdown: startRowDrag,
        onclick: () => {
          if (!prs || justDragged) return;
          prs.openRepo(e.repo);
          setView('prs');
        },
      }, COLUMNS.map((c, i) => el('td', { class: groupStart(i) }, cell(e, c))));
    }));
    if (!rows.length) {
      const why = shown.length ? 'No builds match the selected channel.' : snap.repos.length ? 'Every repo is hidden by the toggles beside the tabs.' : 'No repositories configured — Edit config.';
      $('tbody').replaceChildren(el('tr', {}, el('td', { colspan: COLUMNS.length, class: 'empty' }, why)));
    }
    const t = totals(repos, state.window);
    t.latest_build_downloads = builds.reduce((sum, row) => sum + Number(value(row, 'latest_build_downloads') ?? 0), 0);
    $('repo-count').textContent = String(repos.length);
    $('tfoot').replaceChildren(el('tr', {}, COLUMNS.map((c, i) =>
      el('td', { class: groupStart(i) }, footCellText(c, i, repos.length, t, state.window)))));
  }

  // ───────────────────────────── row dragging ─────────────────────────────
  // Pointer events rather than HTML5 drag and drop, which the webview's own
  // file-drop handling can swallow. A press turns into a drag once it moves a
  // few pixels; until then it is an ordinary click. Dropping saves the order on
  // screen and switches the table to it; clicking a column sorts again.

  let drag: { row: HTMLTableRowElement; startY: number; moved: boolean } | null = null;
  let justDragged = false;

  function startRowDrag(e: PointerEvent): void {
    if (e.button !== 0 || (e.target as Element).closest('.link, .row-refresh')) return;
    drag = { row: e.currentTarget as HTMLTableRowElement, startY: e.clientY, moved: false };
    window.addEventListener('pointermove', moveRowDrag);
    window.addEventListener('pointerup', endRowDrag);
    window.addEventListener('pointercancel', cancelRowDrag);
  }

  function moveRowDrag(e: PointerEvent): void {
    if (!drag) return;
    if (!drag.moved) {
      if (Math.abs(e.clientY - drag.startY) < 5) return;
      drag.moved = true;
      drag.row.classList.add('dragging');
      document.body.classList.add('reordering');
      window.getSelection()?.removeAllRanges();
    }
    const main = $('repos-view');
    const box = main.getBoundingClientRect();
    if (e.clientY < box.top + 50) main.scrollTop -= 12;
    else if (e.clientY > box.bottom - 40) main.scrollTop += 12;

    const tbody = $('tbody');
    const group = [...tbody.querySelectorAll('tr')].filter(r => r.dataset.repo === drag!.row.dataset.repo);
    const others = [...tbody.querySelectorAll('tr')].filter(r => r.dataset.repo !== drag!.row.dataset.repo);
    const mids = others.map((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; });
    const next = others[dropIndex(mids, e.clientY)] ?? null;
    for (const row of group) tbody.insertBefore(row, next);
  }

  /** Ends a press; true if it had become a drag. */
  function finishRowDrag(): boolean {
    window.removeEventListener('pointermove', moveRowDrag);
    window.removeEventListener('pointerup', endRowDrag);
    window.removeEventListener('pointercancel', cancelRowDrag);
    document.body.classList.remove('reordering');
    const moved = drag?.moved ?? false;
    drag = null;
    return moved;
  }

  function endRowDrag(): void {
    if (!finishRowDrag()) return;
    // The click that follows this pointerup must not open the repo's page.
    justDragged = true;
    setTimeout(() => { justDragged = false; });
    const dragged = [...new Set([...$('tbody').querySelectorAll('tr')].map(r => r.dataset.repo!))];
    state.order = reorderVisible(manualOrder(state.snap?.repos ?? [], state.order).map((r) => r.repo), dragged);
    state.sort = { key: MANUAL };
    save('order', state.order);
    save('sort', state.sort);
    render();
  }

  function cancelRowDrag(): void {
    if (finishRowDrag()) render();
  }

  function renderStatus(snap: Snapshot): void {
    const { oldest, stale } = freshness(snap);
    updateFreshPill(snap, stale);
    const last = snap.last_full_refresh_at ? Date.parse(snap.last_full_refresh_at) : null;
    $('refreshed').textContent = formatRefreshedText(oldest, last);
    $('refreshed').title = [
      `Oldest data on screen: ${oldest ? localTime(new Date(oldest).toISOString()) : '—'}`,
      `Last full refresh: ${localTime(snap.last_full_refresh_at) || '—'}`,
      `Stale after ${Math.round(snap.stale_after_secs / 60)} min without new data`,
    ].join('\n');
    $('refresh').classList.toggle('spinning', !!snap.refreshing && state.view !== 'prs');

    // A snapshot-wide problem (a broken config, a rate limit) matters on every tab.
    const repoFailures = state.view === 'prs' ? null : failedSummary(snap.repos.filter((r) => r.error));
    const msgs = [snap.error, repoFailures].filter(Boolean);
    $('banner').hidden = !msgs.length;
    $('banner').textContent = msgs.join(' — ');

    $('next').textContent = nextFetchText(snap);
    $('budget').textContent = snap.rate_limit_remaining != null ? `GitHub budget ${num(snap.rate_limit_remaining)}` : '';
    const token = tokenStatus(snap.token);
    $('token').textContent = token.text;
    $('token').title = token.title;
    $('token').classList.toggle('bad', token.bad);
    if (state.view === 'prs') $('repo-count').textContent = String(shownRepos(snap).filter(e => downloadRows(e, state.buildMode).length).length);
  }

  function render(): void {
    // Rebuilding the table mid-drag would drop the row out of the user's hand;
    // the drop renders anyway.
    const snap = state.snap;
    if (!snap || drag?.moved) return;
    renderStatus(snap);
    if (state.view === 'repos') renderTable(snap);
  }

  /** What's on screen for the current tab, whether or not there's data yet. */
  function renderTabs(): void {
    const onPrs = state.view === 'prs';
    document.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === state.view)));
    $('repos-view').hidden = state.view !== 'repos';
    $('prs-view').hidden = !onPrs;
    for (const id of ['pr-nav', 'crumbs', 'pr-pill', 'pr-foot']) $(id).hidden = !onPrs;
    for (const id of ['fresh-pill', 'refreshed', 'status-foot', 'build-filter']) $(id).hidden = onPrs;
    prs?.setActive(onPrs);
  }

  function setView(v: View): void {
    if (!prs && v === 'prs') return;
    // Choosing the PR tab again goes back to its top, as a second Esc would.
    if (v === 'prs' && state.view === 'prs') prs?.home();
    state.view = v;
    save('view', v);
    renderTabs();
    render();
  }

  function applyMeta(m: Meta | null): void {
    state.meta = m ?? {};
    document.documentElement.style.setProperty('--opacity', String(state.meta.opacity ?? 0.96));
    $('pin').setAttribute('aria-pressed', String(!!state.meta.always_on_top));
    const mac = navigator.platform.toLowerCase().includes('mac');
    $('shortcut').textContent = (state.meta.shortcut ?? '').replace('CmdOrCtrl', mac ? '⌘' : 'Ctrl').replace('Shift', '⇧').replaceAll('+', '');
    prs?.setHighQuality(state.meta.high_quality);
    prs?.setVerticalHeadings(state.meta.table_headings?.prs !== 'horizontal');
    render();
  }

  // ───────────────────────────── wiring ─────────────────────────────

  const prs = hasPrData ? startPrs(api, prRoute) : null;
  prs?.setHiddenKinds(state.hiddenKinds);

  const buildPicker = $<HTMLSelectElement>('build-mode');
  buildPicker.value = state.buildMode;
  if (!buildPicker.value) buildPicker.value = state.buildMode = 'all';
  buildPicker.addEventListener('change', () => {
    state.buildMode = buildPicker.value as BuildMode;
    save('buildMode', state.buildMode);
    render();
  });

  const kindToggles = REPO_KINDS.map((k) => el('button', {
    class: 'kind',
    'data-kind': k.id,
    onclick: () => {
      state.hiddenKinds = toggleKind(state.hiddenKinds, k.id);
      save('hiddenKinds', state.hiddenKinds);
      renderKinds();
      prs?.setHiddenKinds(state.hiddenKinds);
      render();
    },
  }, k.label));
  $('repo-kinds').replaceChildren(...kindToggles);

  function renderKinds(): void {
    REPO_KINDS.forEach((k, i) => {
      const on = !state.hiddenKinds.includes(k.id);
      kindToggles[i]!.setAttribute('aria-pressed', String(on));
      kindToggles[i]!.title = `${on ? 'Hide' : 'Show'} ${k.label.toLowerCase()} on every tab`;
    });
  }
  renderKinds();

  document.querySelectorAll<HTMLElement>('[data-view]').forEach((b) => b.addEventListener('click', () => {
    setView(asView(b.dataset.view ?? null));
  }));
  const refresh = (): void => {
    if (state.view === 'prs') prs?.refresh();
    else void api.invoke('refresh_now');
  };
  $('refresh').addEventListener('click', refresh);
  $('pin').addEventListener('click', () => api.invoke('set_always_on_top', { on: !state.meta.always_on_top }));
  $('hide').addEventListener('click', () => api.invoke('hide_window'));
  $('edit-config').addEventListener('click', () => api.invoke('open_config'));
  $('resize').addEventListener('mousedown', (e) => { e.preventDefault(); api.startResize(); });
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (state.view === 'prs' && prs?.key(e)) e.preventDefault();
    else if (e.key === 'Escape') void api.invoke('hide_window');
    else if (mod && e.key.toLowerCase() === 'r') { e.preventDefault(); refresh(); }
    else if (mod && e.key === '1') { e.preventDefault(); setView('repos'); }
    else if (mod && e.key === '2') { e.preventDefault(); setView('prs'); }
  });

  api.listen<Snapshot>('craft:snapshot', (s) => { state.snap = s; render(); });
  api.listen<Meta>('craft:meta', applyMeta);
  // Relative times and staleness change with the clock alone.
  const clockTimer = setInterval(render, 15_000);

  renderTabs();
  void (async () => {
    try {
      applyMeta(await api.invoke<Meta>('get_meta'));
      state.snap = await api.invoke<Snapshot>('get_snapshot');
      render();
    } catch (e) {
      console.error(e);
    } finally {
      // Not requestAnimationFrame: WebKit never fires it while the window is hidden.
      void api.invoke('window_ready');
    }
  })();

  return () => {
    clearInterval(clockTimer);
    prs?.stop();
  };
}
