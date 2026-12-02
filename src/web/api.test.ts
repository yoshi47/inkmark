import { afterEach, expect, test, vi } from 'vitest';
import { getLive, openInEditor, putLive } from './api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(body: unknown, status = 200): void {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(JSON.stringify(body), { status })));
}

// A server started before the upgrade serves this bundle but answers in the old shape.
test('a live answer without a watcher reads as nobody waiting', async () => {
  answer({ armed: true, enabled: true });
  expect(await getLive()).toEqual({ armed: true, enabled: true, watcher: null });
  answer({ armed: false, enabled: true });
  expect(await putLive(false)).toEqual({ armed: false, enabled: true, watcher: null });
});

test('a live answer with a watcher passes it through', async () => {
  const watcher = { agent: 'claude', session: 's', project: '/p', since: 'T' };
  answer({ armed: true, enabled: true, watcher });
  expect(await getLive()).toEqual({ armed: true, enabled: true, watcher });
});

test('openInEditor resolves when the server launched the editor', async () => {
  answer({ ok: true });
  await expect(openInEditor()).resolves.toBeUndefined();
});

test('openInEditor throws the server’s detail, which is what the alert shows', async () => {
  answer({ error: 'launch failed', detail: 'spawn cursor ENOENT' }, 500);
  await expect(openInEditor()).rejects.toThrow('spawn cursor ENOENT');
});

test('openInEditor falls back to the status when the failure body is not JSON', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('nope', { status: 500 })));
  await expect(openInEditor()).rejects.toThrow('openInEditor 500');
});
