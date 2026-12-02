import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

// A file of its own rather than a case in App.integration.test.tsx: this needs only the header
// button and the api call behind it, and the shared mock there carries a lot of unrelated state.
const h = vi.hoisted(() => ({
  openInEditor: vi.fn<() => Promise<void>>(),
}));

vi.mock('./api.js', () => ({
  getFile: (): Promise<{ content: string; path: string; version: string }> =>
    Promise.resolve({ content: '# Doc\n\nBody.\n', path: '/tmp/fake/doc.md', version: 'v0' }),
  putFile: (): Promise<{ ok: true; version: string }> =>
    Promise.resolve({ ok: true as const, version: 'v1' }),
  subscribe: (): (() => void) => (): void => undefined,
  getConfig: (): Promise<Record<string, unknown>> => Promise.resolve({}),
  putConfig: (): Promise<void> => Promise.resolve(),
  getLive: (): Promise<{ armed: boolean; enabled: boolean; watcher: null }> =>
    Promise.resolve({ armed: true, enabled: true, watcher: null }),
  putLive: (): Promise<{ armed: boolean; enabled: boolean; watcher: null }> =>
    Promise.resolve({ armed: true, enabled: true, watcher: null }),
  openInEditor: h.openInEditor,
}));

const { App } = await import('./App.js');

beforeEach(() => {
  h.openInEditor.mockReset();
  h.openInEditor.mockImplementation((): Promise<void> => Promise.resolve());
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  Range.prototype.getBoundingClientRect = (): DOMRect => new DOMRect(0, 0, 0, 0);
  Element.prototype.scrollIntoView = function (): void {
    return undefined;
  };
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe(): void {
        return undefined;
      }
      unobserve(): void {
        return undefined;
      }
      disconnect(): void {
        return undefined;
      }
      takeRecords(): [] {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pencil(container: HTMLElement): Promise<HTMLElement> {
  return waitFor(() => within(container).getByRole('button', { name: 'Open in editor' }));
}

test('the header pencil asks the server to open the file once', async () => {
  const { container } = render(<App />);
  fireEvent.click(await pencil(container));
  await waitFor(() => {
    expect(h.openInEditor).toHaveBeenCalledTimes(1);
  });
});

test('a second press while the first launch is in flight opens nothing else', async () => {
  const pending: { release?: () => void } = {};
  h.openInEditor.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        pending.release = resolve;
      }),
  );
  const { container } = render(<App />);
  const button = await pencil(container);
  fireEvent.click(button);
  fireEvent.click(button);
  expect(h.openInEditor).toHaveBeenCalledTimes(1);
  pending.release?.();
});

test('the guard clears after a launch, so the next press opens the editor again', async () => {
  const { container } = render(<App />);
  const button = await pencil(container);
  fireEvent.click(button);
  await waitFor(() => {
    expect(h.openInEditor).toHaveBeenCalledTimes(1);
  });
  fireEvent.click(button);
  await waitFor(() => {
    expect(h.openInEditor).toHaveBeenCalledTimes(2);
  });
});

test('a launch the server refuses is said out loud', async () => {
  h.openInEditor.mockRejectedValueOnce(new Error('spawn cursor ENOENT'));
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  const { container } = render(<App />);
  fireEvent.click(await pencil(container));
  await waitFor(() => {
    expect(alert).toHaveBeenCalledWith('Could not open the editor: spawn cursor ENOENT');
  });
});
