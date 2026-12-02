import { spawn } from 'node:child_process';
import open from 'open';

/** Opens a file with whatever this machine associates with it. Injectable so tests never do. */
export type DefaultOpener = (file: string) => Promise<unknown>;

/** Starts a command and resolves once the OS has spawned it. Injectable for the same reason. */
export type ProcessStarter = (cmd: string, args: string[]) => Promise<void>;

/** What `launchEditor` opens the file with. */
export type EditorLauncher = (
  file: string,
  editor: string | undefined,
  args?: string[],
) => Promise<void>;

export interface LaunchDeps {
  openDefault?: DefaultOpener;
  start?: ProcessStarter;
}

/**
 * Detached, with stdio discarded: `code`'s shell wrapper must be free to return without holding
 * the server open, and a GUI editor has nothing to print to a terminal that is not there. Resolving
 * on `spawn` means the OS started it — an editor that starts and then rejects its arguments is past
 * the point this can observe. The configured-command path still reports a missing binary, because
 * that arrives as an `error` event instead of a spawn.
 */
function startDetached(cmd: string, args: string[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    // Left unheard, an ENOENT would be an uncaught exception that takes the server down with it.
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Opens `file` in an editor.
 *
 * With nothing configured the OS decides (`open` package: LaunchServices on macOS, xdg-open on
 * Linux), which is the same app a double-click in the file manager would use. A configured
 * `editor` is one command — `code`, `cursor`, `zed` — and the document's path is its last
 * argument, after any `editorArgs` (`["-n"]` for a new VS Code window). It has to be a real
 * executable: without a shell, a Windows `.cmd` shim cannot be started, which is another reason
 * the OS-default path is the one to leave in place there.
 * Arguments are refused rather than split: shell-style quoting (`open -a "Visual Studio Code"`)
 * has enough corner cases across platforms that a config key which silently mangles the user's
 * intent is worse than one that only accepts a command name.
 */
export async function launchEditor(
  file: string,
  editor: string | undefined,
  args: string[] = [],
  deps: LaunchDeps = {},
): Promise<void> {
  if (editor === undefined || editor.trim() === '') {
    await (deps.openDefault ?? open)(file);
    return;
  }
  if (/\s/.test(editor)) {
    throw new Error(`editor must name a single command, without arguments: ${editor}`);
  }
  // No shell: every argument and the path are their own argv entries, however many spaces or
  // quotes they contain. `editorArgs` is where a flag such as `-n` belongs.
  await (deps.start ?? startDetached)(editor, [...args, file]);
}
