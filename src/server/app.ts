import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FileStore } from './fileStore.js';
import type { FileWatcher } from './watch.js';
import { resolveAsset } from './assets.js';
import { ConfigUnreadableError, readConfig, updateConfig } from './config.js';
import { type EditorLauncher, launchEditor } from './editor.js';
import { readLiveState, readWatcher, setArmed, type Watcher } from './liveState.js';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/** Hooks a test can replace; the server passes nothing and gets the real editor launch. */
export interface CreateAppOptions {
  launchEditor?: EditorLauncher;
}

export function createApp(
  store: FileStore,
  watcher?: FileWatcher,
  opts: CreateAppOptions = {},
): Hono {
  const app = new Hono();
  // Tabs holding `/api/events` open. `inkmark open` on a file that is already being viewed asks
  // this before launching a browser, because launching one always means another tab.
  let viewers = 0;

  // DNS-rebinding guard: only accept requests addressed to localhost.
  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? '';
    if (!LOCAL_HOST.test(host)) return c.text('forbidden', 403);
    // Same-origin is not only about routing. A page can put this viewer in a frame and let the
    // reader click its buttons for it — including the pencil, whose request then really is
    // same-origin. Refusing to be framed costs the app nothing it uses.
    c.header('x-frame-options', 'DENY');
    c.header('content-security-policy', "frame-ancestors 'none'");
    return next();
  });

  // Identity, not content. `stop` has to know whether the process on this port is the
  // inkmark its registry record claims before it signals a pid, and asking `/api/file`
  // conflates "who are you" with "can you read the file right now" — a chmod, a rename or
  // a git checkout in flight would make a healthy server disown itself.
  app.get('/api/whoami', (c) => c.json({ path: store.absPath, viewers }));

  // One config for every document (see config.ts). Read on each request rather than cached, so a
  // hand edit of config.yml reaches an already-open tab on its next load without a restart.
  app.get('/api/config', async (c) => c.json(await readConfig()));

  app.put('/api/config', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    // Arrays pass a `typeof` test; they are not a patch of settings.
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'config required' }, 400);
    }
    try {
      return c.json(await updateConfig(body));
    } catch (err) {
      // The file is there but unreadable or malformed. Overwriting it with the defaults plus this
      // patch would silently drop the keys it held; conflict says so instead.
      if (err instanceof ConfigUnreadableError) {
        return c.json(
          { error: 'config.yml could not be read; fix it before saving settings' },
          409,
        );
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return c.json({ error: 'permission denied' }, 403);
      console.error('config write failed:', err);
      return c.json({ error: 'write failed' }, 500);
    }
  });

  // Live mode is per document, unlike the layout config: it is a switch on *this* review, not a
  // viewer preference. `enabled` carries the master switch from config.yml so the header can
  // explain why a document that is armed still wakes nobody. `watcher` is the other half of that
  // explanation: armed only means a comment *may* wake an agent, and without a waiter holding the
  // lock nothing is listening at all.
  async function liveBody(armed: boolean): Promise<{
    armed: boolean;
    enabled: boolean;
    watcher: Omit<Watcher, 'pid' | 'until'> | null;
  }> {
    const [config, watcher] = await Promise.all([readConfig(), readWatcher(store.absPath)]);
    return {
      armed,
      enabled: config.live !== false,
      watcher:
        watcher === null
          ? null
          : {
              agent: watcher.agent,
              session: watcher.session,
              project: watcher.project,
              since: watcher.since,
            },
    };
  }

  app.get('/api/live', async (c) => {
    const state = await readLiveState(store.absPath);
    return c.json(await liveBody(state?.armed !== false));
  });

  app.put('/api/live', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const on =
      typeof body === 'object' && body !== null ? (body as { on?: unknown }).on : undefined;
    if (typeof on !== 'boolean') return c.json({ error: 'on required' }, 400);
    try {
      const state = await setArmed(store.absPath, on);
      return c.json(await liveBody(state.armed !== false));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return c.json({ error: 'permission denied' }, 403);
      console.error('live state write failed:', err);
      return c.json({ error: 'write failed' }, 500);
    }
  });

  app.get('/api/file', async (c) => {
    try {
      const { content, version } = await store.read();
      return c.json({ content, version, path: store.absPath });
    } catch (err) {
      console.error('read failed:', err);
      return c.json({ error: 'read failed' }, 500);
    }
  });

  app.put('/api/file', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      content?: string;
      baseVersion?: string;
    } | null;
    if (body === null || typeof body.content !== 'string' || typeof body.baseVersion !== 'string') {
      return c.json({ error: 'content and baseVersion required' }, 400);
    }
    let current: Awaited<ReturnType<typeof store.read>>;
    try {
      current = await store.read();
    } catch (err) {
      console.error('read failed:', err);
      return c.json({ error: 'read failed' }, 500);
    }
    // TOCTOU window between version check and write is acceptable for a single-process local server.
    if (current.version !== body.baseVersion) {
      return c.json({ error: 'version conflict', version: current.version }, 409);
    }
    try {
      const version = await store.write(body.content);
      return c.json({ version });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return c.json({ error: 'permission denied' }, 403);
      console.error('write failed:', err);
      return c.json({ error: 'write failed' }, 500);
    }
  });

  // The header's pencil, for the edits a viewer cannot make. A process sits on the other end, so
  // the request carries no instructions at all: the path is the one being served, and the command
  // is the one hand-written into config.yml. Two locks keep a browser page other than this one
  // from pulling that trigger. `application/json` is one: a form can only POST urlencoded,
  // multipart or plain text, while a cross-origin JSON fetch needs a preflight this server never
  // answers (there is no CORS middleware and no OPTIONS route). `Origin` is the other: a tunnel
  // that rewrites Host passes the guard above, but its page's Origin cannot be made to match.
  app.post('/api/editor', async (c) => {
    const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return c.json({ error: 'content type must be application/json' }, 400);
    }
    // A browser that reports its request context must be talking to its own origin. `Origin` is
    // the older of the two; `Sec-Fetch-Site` is the one a form cannot forge either, and it still
    // names the request cross-site when an Origin would be absent.
    const site = c.req.header('sec-fetch-site');
    const origin = c.req.header('origin');
    const host = c.req.header('host') ?? '';
    if (site !== undefined && site !== 'same-origin') {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (origin !== undefined && origin !== `http://${host}`) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // Asked again here rather than left to the editor: the file may have been renamed or removed
    // since the page loaded, and an editor that creates an empty file at the old path would look
    // like a save — the watcher would then replace the document on screen with nothing. This
    // narrows that window rather than closing it; the launch follows a moment later.
    try {
      if (!(await stat(store.absPath)).isFile()) return c.json({ error: 'file not found' }, 404);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        return c.json({ error: 'permission denied' }, 403);
      }
      return c.json({ error: 'file not found' }, 404);
    }
    const config = await readConfig();
    try {
      await (opts.launchEditor ?? launchEditor)(store.absPath, config.editor, config.editorArgs);
      return c.json({ ok: true });
    } catch (err) {
      console.error('editor launch failed:', err);
      // `detail` is the spawn error, which names the configured command and is the only way the
      // reader learns that `editor:` points at something that is not installed.
      return c.json(
        { error: 'launch failed', detail: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // Images the document references by path. Registered before the SPA fallthrough, which would
  // otherwise answer an asset request with index.html.
  app.get('/api/asset', async (c) => {
    const requested = c.req.query('path');
    if (requested === undefined || requested === '') {
      return c.json({ error: 'path required' }, 400);
    }
    const asset = await resolveAsset(store.absPath, requested);
    if (asset === null) return c.json({ error: 'not found' }, 404);
    try {
      const bytes = await readFile(asset.path);
      return c.body(new Uint8Array(bytes), 200, {
        'cache-control': 'no-cache',
        'content-type': asset.mime,
        'x-content-type-options': 'nosniff',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') return c.json({ error: 'permission denied' }, 403);
      console.error('asset read failed:', err);
      return c.json({ error: 'read failed' }, 500);
    }
  });

  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      if (watcher === undefined) return;
      const off = watcher.onChange((version) => {
        if (!stream.aborted) void stream.writeSSE({ data: JSON.stringify({ version }) });
      });
      viewers += 1;
      // Counted down here and not after the loop: `stream.sleep` does not wake on abort, so a
      // closed tab would otherwise still count for up to 30 seconds.
      stream.onAbort(() => {
        viewers -= 1;
        off();
      });
      while (!stream.aborted) await stream.sleep(30_000);
    });
  });

  // Absolute path to the bundled SPA: dist/web sits next to dist/server at runtime.
  const webRoot = fileURLToPath(new URL('../web/', import.meta.url));
  app.use('/*', serveStatic({ root: webRoot }));
  app.get('/*', serveStatic({ path: `${webRoot}index.html` }));

  return app;
}
