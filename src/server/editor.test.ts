import { describe, expect, it } from 'vitest';
import { launchEditor } from './editor.js';

describe('launchEditor', () => {
  it('hands the file to the OS default when nothing is configured', async () => {
    const opened: string[] = [];
    await launchEditor('/tmp/doc.md', undefined, [], {
      openDefault: (file): Promise<void> => {
        opened.push(file);
        return Promise.resolve();
      },
    });
    expect(opened).toEqual(['/tmp/doc.md']);
  });

  it('treats a blank editor as unset, like an unreadable config value', async () => {
    const opened: string[] = [];
    await launchEditor('/tmp/doc.md', '   ', [], {
      openDefault: (file): Promise<void> => {
        opened.push(file);
        return Promise.resolve();
      },
    });
    expect(opened).toEqual(['/tmp/doc.md']);
  });

  it('runs the configured command with the file as its last argument', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    await launchEditor('/tmp/my notes.md', 'code', [], {
      start: (cmd, args): Promise<void> => {
        calls.push({ cmd, args });
        return Promise.resolve();
      },
    });
    // One argv entry, spaces included: nothing quotes or splits the path on the way through.
    expect(calls).toEqual([{ cmd: 'code', args: ['/tmp/my notes.md'] }]);
  });

  it('puts editorArgs before the file, which is how -n asks for a new VS Code window', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    await launchEditor('/tmp/doc.md', 'code', ['-n'], {
      start: (cmd, args): Promise<void> => {
        calls.push({ cmd, args });
        return Promise.resolve();
      },
    });
    expect(calls).toEqual([{ cmd: 'code', args: ['-n', '/tmp/doc.md'] }]);
  });

  it('refuses a command with arguments instead of guessing at quoting', async () => {
    const launched: string[] = [];
    await expect(
      launchEditor('/tmp/doc.md', 'open -a Typora', [], {
        start: (cmd): Promise<void> => {
          launched.push(cmd);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow(/single command/);
    expect(launched).toEqual([]);
  });

  it('passes a failed start to the caller', async () => {
    await expect(
      launchEditor('/tmp/doc.md', 'not-installed', [], {
        start: (): Promise<void> => Promise.reject(new Error('spawn not-installed ENOENT')),
      }),
    ).rejects.toThrow('ENOENT');
  });

  it('turns a missing binary into a rejection, not an unhandled error', async () => {
    // The real spawn, not the injected starter: ENOENT arrives as an event and has to be caught.
    await expect(launchEditor('/tmp/doc.md', 'inkmark-no-such-command-xyz')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
