import type { Hono } from 'hono';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { FileStore } from './fileStore.js';
import { lockPath, statePath } from './liveState.js';

let dir: string;
let file: string;
let app: Hono;
const LOCAL = { headers: { host: 'localhost:4747' } };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'inkmark-'));
  file = join(dir, 'doc.md');
  await writeFile(file, 'Hello\n');
  app = createApp(new FileStore(file));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('GET /api/file', () => {
  it('returns content, a version, and the served file path', async () => {
    const res = await app.request('/api/file', LOCAL);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: string; path: string; version: string };
    expect(body.content).toBe('Hello\n');
    expect(body.version).toMatch(/^[0-9a-f]{16}$/);
    expect(body.path).toBe(file);
  });

  it('rejects a non-localhost Host header', async () => {
    const res = await app.request('/api/file', { headers: { host: 'evil.com' } });
    expect(res.status).toBe(403);
  });

  it('rejects a request with no Host header', async () => {
    const res = await app.request('/api/file');
    expect(res.status).toBe(403);
  });

  it('rejects a subdomain-suffix bypass attempt (localhost.evil.com)', async () => {
    const res = await app.request('/api/file', { headers: { host: 'localhost.evil.com' } });
    expect(res.status).toBe(403);
  });

  it('allows IPv6 loopback host ([::1]:4747)', async () => {
    const res = await app.request('/api/file', { headers: { host: '[::1]:4747' } });
    expect(res.status).toBe(200);
  });

  it('cannot be framed: another page must not be able to press these buttons', async () => {
    // The page itself matters most: a framed API response that nobody can read is useless to
    // the attacker, a framed page is the clickjacking surface.
    for (const path of ['/api/file', '/']) {
      const res = await app.request(path, LOCAL);
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    }
  });
});

describe('PUT /api/file', () => {
  it('writes when baseVersion matches and returns a new version', async () => {
    const store = new FileStore(file);
    const putApp = createApp(store);
    const { version } = await store.read();
    const res = await putApp.request('/api/file', {
      method: 'PUT',
      headers: { host: 'localhost:4747', 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'Changed\n', baseVersion: version }),
    });
    expect(res.status).toBe(200);
    expect((await store.read()).content).toBe('Changed\n');
  });

  it('rejects with 409 on version mismatch and returns the current version', async () => {
    const store = new FileStore(file);
    const putApp = createApp(store);
    const { version: currentVersion } = await store.read();
    const res = await putApp.request('/api/file', {
      method: 'PUT',
      headers: { host: 'localhost:4747', 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'x', baseVersion: 'stale' }),
    });
    expect(res.status).toBe(409);
    const data = (await res.json()) as { error: string; version: string };
    expect(data.version).toBe(currentVersion);
  });
});

describe('GET /api/asset', () => {
  it('serves an image the document references, byte for byte', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(join(dir, 'shot.png'), bytes);
    const res = await app.request('/api/asset?path=.%2Fshot.png', LOCAL);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    // An edit to the image on disk has to win over the browser's copy, same as an edit to the document.
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  });

  // The literal URL `assetUrlTransform` produces for `./my shot.png` (asserted in
  // src/web/assetUrl.test.ts). The two files cannot import each other — separate tsconfig
  // projects — so the seam is pinned by using the same string on both sides of it.
  it('serves an image whose name had to be escaped', async () => {
    await writeFile(join(dir, 'my shot.png'), 'PNG');
    const res = await app.request('/api/asset?path=.%2Fmy%20shot.png', LOCAL);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
  });

  it('rejects a request with no path', async () => {
    const res = await app.request('/api/asset', LOCAL);
    expect(res.status).toBe(400);
  });

  it('returns 404 for a path that climbs out of the root to a file that exists', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'inkmark-out-'));
    await writeFile(join(outside, 'real.png'), 'PNG');
    const escape = join('..', basename(outside), 'real.png');
    const res = await app.request(`/api/asset?path=${encodeURIComponent(escape)}`, LOCAL);
    expect(res.status).toBe(404);
    await rm(outside, { recursive: true, force: true });
  });

  it('rejects a non-localhost Host header', async () => {
    const res = await app.request('/api/asset?path=.%2Fshot.png', {
      headers: { host: 'evil.com' },
    });
    expect(res.status).toBe(403);
  });
});

// Per document, unlike /api/config: this is a switch on one review, and the master switch in
// config.yml only decides whether any document can be armed at all.
describe('/api/live', () => {
  beforeEach(() => {
    process.env['INKMARK_HOME'] = join(dir, 'home');
  });
  afterEach(() => {
    delete process.env['INKMARK_HOME'];
  });

  async function put(body: unknown): Promise<Response> {
    return app.request('/api/live', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('is armed by default, with no state file yet', async () => {
    const res = await app.request('/api/live', LOCAL);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ armed: true, enabled: true, watcher: null });
  });

  it('names the waiter holding this document, and nobody once it is gone', async () => {
    await mkdir(join(dir, 'home', 'live'), { recursive: true });
    const lock = lockPath(file);
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        agent: 'claude',
        session: 's1',
        project: dir,
        since: 'T',
      }),
    );
    expect(
      ((await (await app.request('/api/live', LOCAL)).json()) as { watcher: unknown }).watcher,
    ).toEqual({
      agent: 'claude',
      session: 's1',
      project: dir,
      since: 'T',
    });
    // A lock whose pid is dead is a waiter that crashed or was killed: nobody is listening.
    await writeFile(lock, JSON.stringify({ pid: 2 ** 22 + 1, agent: 'claude' }));
    expect(
      ((await (await app.request('/api/live', LOCAL)).json()) as { watcher: unknown }).watcher,
    ).toBeNull();
  });

  it('remembers the switch for this one document', async () => {
    expect(await (await put({ on: false })).json()).toEqual({
      armed: false,
      enabled: true,
      watcher: null,
    });
    // Read back through a fresh request, which is what another page load would do.
    expect(await (await app.request('/api/live', LOCAL)).json()).toEqual({
      armed: false,
      enabled: true,
      watcher: null,
    });
    // Kept beside the file, not in the shared config.
    const state = JSON.parse(await readFile(statePath(file), 'utf8')) as {
      armed: boolean;
      file: string;
    };
    expect(state).toMatchObject({ file, armed: false });
  });

  it('says so when the master switch is off, and still records the document', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'live: false\n');
    expect(await (await app.request('/api/live', LOCAL)).json()).toEqual({
      armed: true,
      enabled: false,
      watcher: null,
    });
    expect(await (await put({ on: false })).json()).toEqual({
      armed: false,
      enabled: false,
      watcher: null,
    });
  });

  it('rejects a body without a boolean', async () => {
    expect((await put({ on: 'yes' })).status).toBe(400);
    expect((await put(null)).status).toBe(400);
  });
});

// One config for every document, not one per port: the file is read on each request, so a hand
// edit reaches an open tab on its next load without a restart.
describe('/api/config', () => {
  beforeEach(() => {
    process.env['INKMARK_HOME'] = join(dir, 'home');
  });
  afterEach(() => {
    delete process.env['INKMARK_HOME'];
  });

  it('answers with nothing configured before the file exists', async () => {
    const res = await app.request('/api/config', LOCAL);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('merges a patch into the file and keeps the keys it did not send', async () => {
    const first = await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tocWidth: 300 }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ tocWidth: 300 });

    await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ showToc: false }),
    });

    const res = await app.request('/api/config', LOCAL);
    expect(await res.json()).toEqual({ tocWidth: 300, showToc: false });
    // Written as YAML so the reader can edit it, not as an opaque blob.
    expect(await readFile(join(dir, 'home', 'config.yml'), 'utf8')).toContain('tocWidth: 300');
  });

  it('ignores keys and values it does not know', async () => {
    const res = await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ tocWidth: 'wide', colour: 'red', lineNumbers: true }),
    });
    expect(await res.json()).toEqual({ lineNumbers: true });
  });

  it('falls back to the defaults when the file is not valid YAML', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'tocWidth: [unclosed\n');
    const res = await app.request('/api/config', LOCAL);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  it('refuses to overwrite a file it could not read', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    const broken = 'tocWidth: [unclosed\n';
    await writeFile(join(dir, 'home', 'config.yml'), broken);
    const res = await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ showToc: false }),
    });
    expect(res.status).toBe(409);
    // Byte for byte: the typo is the reader's to fix, and the keys around it are still there.
    expect(await readFile(join(dir, 'home', 'config.yml'), 'utf8')).toBe(broken);
  });

  it('rejects a body that is not an object', async () => {
    const res = await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify([1, 2]),
    });
    expect(res.status).toBe(400);
  });

  it('keeps a hand-written editor out of a browser patch’s reach', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(
      join(dir, 'home', 'config.yml'),
      'editor: code\neditorArgs: ["-n"]\ntocWidth: 280\n',
    );
    const res = await app.request('/api/config', {
      ...LOCAL,
      method: 'PUT',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        editor: 'anything-else',
        editorArgs: ['--anything'],
        showToc: false,
      }),
    });
    expect(res.status).toBe(200);
    // Both name a command, so they are read from the file, not from the patch; the rest lands.
    expect(await res.json()).toEqual({
      editor: 'code',
      editorArgs: ['-n'],
      tocWidth: 280,
      showToc: false,
    });
    expect(await readFile(join(dir, 'home', 'config.yml'), 'utf8')).toContain('editor: code');
    expect(await (await app.request('/api/config', LOCAL)).json()).toEqual({
      editor: 'code',
      editorArgs: ['-n'],
      tocWidth: 280,
      showToc: false,
    });
  });
});

// The header's pencil. The launcher is replaced in every test here: the real one would put an
// editor window on the machine running the tests.
describe('POST /api/editor', () => {
  let launches: { file: string; editor: string | undefined; args: string[] }[];
  let launch: (file: string, editor: string | undefined, args: string[]) => Promise<void>;

  beforeEach(() => {
    process.env['INKMARK_HOME'] = join(dir, 'home');
    launches = [];
    launch = (): Promise<void> => Promise.resolve();
  });
  afterEach(() => {
    delete process.env['INKMARK_HOME'];
  });

  function editorApp(): Hono {
    return createApp(new FileStore(file), undefined, {
      launchEditor: (launched, editor, args = []): Promise<void> => {
        launches.push({ file: launched, editor, args });
        return launch(launched, editor, args);
      },
    });
  }

  async function post(body: unknown = {}, headers: Record<string, string> = {}): Promise<Response> {
    return editorApp().request('/api/editor', {
      method: 'POST',
      headers: {
        ...LOCAL.headers,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        origin: 'http://localhost:4747',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  it('launches the editor named in config.yml with the served file', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'editor: code\n');
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(launches).toEqual([{ file, editor: 'code', args: [] }]);
  });

  it('passes editorArgs before the file, so `-n` can ask VS Code for a new window', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'editor: code\neditorArgs: ["-n"]\n');
    const res = await post();
    expect(res.status).toBe(200);
    expect(launches).toEqual([{ file, editor: 'code', args: ['-n'] }]);
  });

  it('leaves the OS default app to decide when nothing is configured', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(launches).toEqual([{ file, editor: undefined, args: [] }]);
  });

  it('ignores instructions in the body: the path and command are not the request’s', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'editor: code\n');
    const res = await post({
      path: '/etc/passwd',
      command: 'sh',
      editor: 'rm -rf /',
      editorArgs: ['--anything'],
    });
    expect(res.status).toBe(200);
    expect(launches).toEqual([{ file, editor: 'code', args: [] }]);
  });

  it('rejects a request that is not JSON, before launching anything', async () => {
    const res = await editorApp().request('/api/editor', {
      method: 'POST',
      headers: { ...LOCAL.headers, 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect(launches).toEqual([]);
  });

  it('accepts a JSON content type with a charset', async () => {
    const res = await post({}, { 'content-type': 'application/json; charset=utf-8' });
    expect(res.status).toBe(200);
    expect(launches).toEqual([{ file, editor: undefined, args: [] }]);
  });

  it('still answers a request with no browser context headers', async () => {
    // Older Safari sends no Origin on a same-origin POST, and a local client sends neither header.
    const res = await editorApp().request('/api/editor', {
      method: 'POST',
      headers: { ...LOCAL.headers, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(launches).toEqual([{ file, editor: undefined, args: [] }]);
  });

  it('rejects a page from another origin', async () => {
    const res = await post({}, { origin: 'http://evil.example' });
    expect(res.status).toBe(403);
    expect(launches).toEqual([]);
  });

  it('rejects a request the browser marks as cross-site', async () => {
    const res = await post({}, { 'sec-fetch-site': 'cross-site' });
    expect(res.status).toBe(403);
    expect(launches).toEqual([]);
  });

  it('reports a launch that failed, and why', async () => {
    await mkdir(join(dir, 'home'), { recursive: true });
    await writeFile(join(dir, 'home', 'config.yml'), 'editor: cursor\n');
    launch = (): Promise<void> => Promise.reject(new Error('spawn cursor ENOENT'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'launch failed',
      detail: 'spawn cursor ENOENT',
    });
  });

  it('refuses a file that is no longer there', async () => {
    await rm(file);
    const res = await post();
    expect(res.status).toBe(404);
    expect(launches).toEqual([]);
  });
});
