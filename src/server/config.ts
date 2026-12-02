import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { homeDir } from './paths.js';

/**
 * UI values shared by every document, in one file the reader can also edit by hand.
 *
 * Not browser storage: localStorage is keyed by origin, and the origin carries the port, so a
 * document served on 4747 keeps its own copy and the next document to take that port inherits
 * it. One file behind the server is the only place where "one setting for everything" holds —
 * across ports, across documents and across browsers.
 */
export interface AppConfig {
  /** px; the bounds live in the web UI (`App.tsx`), so a hand-written value is clamped there. */
  tocWidth?: number;
  /** px, same. */
  commentWidth?: number;
  lineNumbers?: boolean;
  /** Whether the outline column starts open. A phone width still forces it shut. */
  showToc?: boolean;
  /**
   * The reading column's cap: '760' centres the body at a comfortable measure, 'full' lets it
   * take whatever the track gives it. Stored like the two column widths, so the measure a reader
   * chose survives a reload instead of falling back to a default they did not pick.
   */
  contentWidth?: 'full' | '760';
  /**
   * Master switch for live mode: false and no document wakes an agent, whatever its own
   * switch says. Per-document switches live in `~/.inkmark/live/` (`server/liveState.ts`) and
   * are what the viewer's header toggle writes; this key is the `inkmark live off` escape.
   */
  live?: boolean;
  /**
   * The command the viewer's pencil runs, with the document's path appended: `code`, `cursor`.
   * Read from this file only — the browser's PUT (see `pickPatch`) cannot set it. A command that
   * came over HTTP would turn a compromised viewer into something that runs on the next click.
   * Unset, the OS's own association for `.md` decides.
   */
  editor?: string;
  /**
   * Arguments for `editor`, placed before the document's path: `["-n"]` makes VS Code open a new
   * window instead of reusing the one it has. Part of the command, so it is read from this file
   * only for the same reason `editor` is.
   */
  editorArgs?: string[];
}

function configPath(): string {
  return join(homeDir(), 'config.yml');
}

/**
 * The file exists but could not be turned into settings. Reads treat that as "defaults"; a write
 * must not, or the first drag of a column would rewrite the file with defaults and drop every key
 * it carried — a hand-written `editor:` or `live:` among them.
 */
export class ConfigUnreadableError extends Error {
  constructor() {
    super('config.yml could not be read; refusing to overwrite it');
    this.name = 'ConfigUnreadableError';
  }
}

/** Known keys with the right primitive type; anything else in the file is not a setting. */
function pick(raw: unknown): AppConfig {
  if (typeof raw !== 'object' || raw === null) return {};
  const src = raw as Record<string, unknown>;
  const out: AppConfig = {};
  const tocWidth = src['tocWidth'];
  if (typeof tocWidth === 'number' && Number.isFinite(tocWidth)) out.tocWidth = tocWidth;
  const commentWidth = src['commentWidth'];
  if (typeof commentWidth === 'number' && Number.isFinite(commentWidth)) {
    out.commentWidth = commentWidth;
  }
  const lineNumbers = src['lineNumbers'];
  if (typeof lineNumbers === 'boolean') out.lineNumbers = lineNumbers;
  const showToc = src['showToc'];
  if (typeof showToc === 'boolean') out.showToc = showToc;
  const contentWidth = src['contentWidth'];
  if (contentWidth === 'full' || contentWidth === '760') out.contentWidth = contentWidth;
  const live = src['live'];
  if (typeof live === 'boolean') out.live = live;
  const editor = src['editor'];
  if (typeof editor === 'string' && editor.trim() !== '') out.editor = editor.trim();
  const editorArgs = src['editorArgs'];
  if (
    Array.isArray(editorArgs) &&
    editorArgs.every((arg): arg is string => typeof arg === 'string')
  ) {
    out.editorArgs = editorArgs;
  }
  return out;
}

/**
 * The settings a browser may write. Everything `pick` knows except `editor`: a command reachable
 * over HTTP is a command an XSS in the viewer can plant for the next pencil click, so it has to
 * come from the file the user owns. The merge in `updateConfig` keeps the file's value intact.
 */
function pickPatch(raw: unknown): AppConfig {
  const patch = pick(raw);
  delete patch.editor;
  delete patch.editorArgs;
  return patch;
}

interface ConfigRead {
  config: AppConfig;
  /** The file is there, but its contents could not be used. */
  broken: boolean;
}

/**
 * A missing file is "nothing configured yet". An unreadable or malformed one is the same to a
 * *reader* — a hand-edited typo must not take the viewer down — but it is logged, because a
 * config that is silently ignored is a worse puzzle than one that says so. `broken` separates
 * that case from the missing file for `updateConfig`, which must not overwrite what it could
 * not read.
 */
async function readConfigFile(): Promise<ConfigRead> {
  let raw: string;
  try {
    raw = await readFile(configPath(), 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config: {}, broken: false };
    console.error('inkmark: could not read config.yml:', err);
    return { config: {}, broken: true };
  }
  try {
    return { config: pick(parseYaml(raw)), broken: false };
  } catch (err: unknown) {
    console.error('inkmark: could not parse config.yml; using defaults:', err);
    return { config: {}, broken: true };
  }
}

export async function readConfig(): Promise<AppConfig> {
  return (await readConfigFile()).config;
}

/**
 * Merge and rewrite the file, so a key the caller did not touch survives. Two servers writing at
 * once can still lose one of the writes — accepted: the file is UI state, and the reader would
 * have to drag two columns in two windows within the same read-modify-write window.
 */
export async function updateConfig(patch: unknown): Promise<AppConfig> {
  const current = await readConfigFile();
  // A malformed file reads as defaults; writing `{...defaults, ...patch}` back over it is how a
  // typo erases every key the file carried. Refuse and let the reader fix the YAML first.
  if (current.broken) throw new ConfigUnreadableError();
  const next: AppConfig = { ...current.config, ...pickPatch(patch) };
  const file = configPath();
  await mkdir(dirname(file), { recursive: true });
  // Rename, not an in-place write: a reader (or another server) must never see half a file.
  const tmp = `${file}.${String(process.pid)}.tmp`;
  await writeFile(tmp, stringifyYaml(next), 'utf8');
  await rename(tmp, file);
  return next;
}
