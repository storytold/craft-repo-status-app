import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrowserApi } from './browser-api.ts';

test('refresh updates the active browser UI without navigating', async (t) => {
  let revision = 1;
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(options?.cache, 'no-cache');
    const url = String(input);
    requests.push(url);
    if (url === 'dev-snapshot.json') return Response.json({ revision });
    assert.equal(url, 'dev-data.json');
    return Response.json({ overview: [], queue: [], issues: [revision], icons: {}, repos: {}, prs: {} });
  });
  const api = createBrowserApi();
  const changes: string[] = [];
  api.listen('pr:changed', () => changes.push('prs'));
  api.listen<{ revision: number }>('craft:snapshot', (s) => changes.push(`snapshot ${s.revision}`));
  const issues = async () => (await api.invoke<{ issues: number[] }>('get_pr_overview')).issues;

  assert.deepEqual(await issues(), [1]);
  revision = 2;
  await api.invoke('refresh_now');
  assert.deepEqual(changes, ['prs', 'snapshot 2']);
  assert.deepEqual(await issues(), [2]);
  assert.deepEqual(requests, ['dev-data.json', 'dev-snapshot.json', 'dev-data.json']);
});

test('the browser opens only GitHub links', async (t) => {
  const opened: string[][] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open: (...args: string[]) => opened.push(args) } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  const api = createBrowserApi();
  await assert.rejects(api.invoke('open_url', { url: 'https://example.org/help' }));
  await api.invoke('open_url', { url: 'https://github.com/example/project/issues/1?tab=activity#comment' });
  assert.deepEqual(opened, [['https://github.com/example/project/issues/1?tab=activity#comment', '_blank', 'noopener,noreferrer']]);
});
