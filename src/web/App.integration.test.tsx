import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import type { LiveState, LiveWatcher } from './api.js';
import '@testing-library/jest-dom/vitest';

const h = vi.hoisted(() => ({
  state: {
    content: 'This is **bold** and plain text.\n',
    path: '/tmp/fake/doc.md',
    version: 'v0',
    puts: [] as { baseVersion: string; content: string }[],
    putStatus: 0, // non-zero makes the server refuse the write
    getFileFails: false, // true makes every read reject, as a server that went away does
    listeners: [] as (() => void)[], // whoever the app registered for file-change events
    config: {}, // what /api/config answers; the tests write it like the file
    configPuts: [] as Record<string, unknown>[], // every PUT the app made, in order
    configFails: false, // true makes the config read reject, as a server without the route would
    // what /api/live answers for this document; beforeEach puts a waiter on it
    live: { armed: true, enabled: true, watcher: null as LiveWatcher | null },
    livePuts: [] as boolean[], // every live switch the app wrote
  },
  // A spy so one test can hold a single answer back; the default reads the state above.
  getLive: vi.fn<() => Promise<LiveState>>(),
}));

const WATCHER: LiveWatcher = {
  agent: 'claude',
  session: 'sess-1',
  project: '/tmp/fake',
  since: '2026-01-01T00:00:00.000Z',
};

vi.mock('./api.js', () => ({
  getFile: (): Promise<{ content: string; path: string; version: string }> =>
    h.state.getFileFails
      ? Promise.reject(new Error('fetch failed'))
      : Promise.resolve({ content: h.state.content, path: h.state.path, version: h.state.version }),
  putFile: (
    content: string,
    baseVersion: string,
  ): Promise<{ ok: true; version: string } | { ok: false; status: number }> => {
    if (h.state.putStatus !== 0) return Promise.resolve({ ok: false, status: h.state.putStatus });
    h.state.puts.push({ content, baseVersion });
    return Promise.resolve({ ok: true, version: 'v1' });
  },
  subscribe: (cb: () => void): (() => void) => {
    h.state.listeners.push(cb);
    return (): void => undefined;
  },
  getConfig: (): Promise<Record<string, unknown>> =>
    h.state.configFails
      ? Promise.reject(new Error('fetch failed'))
      : Promise.resolve(h.state.config),
  // The real PUT merges into the file and answers with the whole config; mirroring that keeps the
  // "remembered for the next mount" tests honest — the second mount reads what the first wrote.
  putConfig: (patch: Record<string, unknown>): Promise<void> => {
    h.state.configPuts.push(patch);
    Object.assign(h.state.config, patch);
    return Promise.resolve();
  },
  getLive: (): Promise<LiveState> => h.getLive(),
  putLive: (on: boolean): Promise<LiveState> => {
    h.state.livePuts.push(on);
    h.state.live = { ...h.state.live, armed: on };
    return Promise.resolve({ ...h.state.live });
  },
}));

// Import App AFTER the mock is declared (vi.mock is hoisted, so this is safe).
const { App } = await import('./App.js');

const scrolled: Element[] = [];
const scrollOptions: (boolean | ScrollIntoViewOptions | undefined)[] = [];

interface FakeObserver {
  targets: Element[];
  options: { root?: Element | null; rootMargin?: string };
  disconnected: boolean;
  callback: (records: { target: Element; isIntersecting: boolean }[]) => void;
}
const observers: FakeObserver[] = [];

let alertSpy: MockInstance<typeof window.alert>;

beforeEach(() => {
  h.state.content = 'This is **bold** and plain text.\n';
  h.state.path = '/tmp/fake/doc.md';
  h.state.puts = [];
  h.state.putStatus = 0;
  h.state.getFileFails = false;
  h.state.listeners = [];
  h.state.config = {};
  h.state.configPuts = [];
  h.state.configFails = false;
  h.state.live = { armed: true, enabled: true, watcher: WATCHER };
  h.state.livePuts = [];
  h.getLive.mockReset();
  h.getLive.mockImplementation(() => Promise.resolve({ ...h.state.live }));
  // A wide viewport by default, so the toc and comment panels are columns and start open — the
  // layout the pre-responsive tests were written against. The narrow-width tests set this smaller.
  window.innerWidth = 1200;
  alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  // jsdom does not implement Range.getBoundingClientRect (used by the popover to
  // position itself); stub it so the end-to-end selection path can run.
  Range.prototype.getBoundingClientRect = (): DOMRect => new DOMRect(0, 0, 0, 0);
  // jsdom does not implement Element.scrollIntoView either; record the receiver
  // so tests can assert which element was scrolled to.
  scrolled.length = 0;
  scrollOptions.length = 0;
  Element.prototype.scrollIntoView = function (
    this: Element,
    options?: boolean | ScrollIntoViewOptions,
  ): void {
    scrolled.push(this);
    scrollOptions.push(options);
  };
  // jsdom implements no IntersectionObserver at all. The stub records rather than discarding, so
  // a test can hand the scroll-spy the records a real scroll would have produced — otherwise the
  // rule deciding the active heading is unreachable and could only be tested by not testing it.
  observers.length = 0;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      targets: Element[] = [];
      disconnected = false;
      callback: FakeObserver['callback'];
      options: FakeObserver['options'];
      constructor(callback: FakeObserver['callback'], options: FakeObserver['options']) {
        this.callback = callback;
        this.options = options;
        observers.push(this);
      }
      observe(el: Element): void {
        this.targets.push(el);
      }
      unobserve(): void {
        return undefined;
      }
      disconnect(): void {
        this.disconnected = true;
      }
      takeRecords(): [] {
        return [];
      }
    },
  );
});

// A confirm() stub left standing would silently answer a later test's dialog.
// Unmounting matters for the same reason: this file has no auto-cleanup, so every render left
// its document in the body, and a query reaching past its own `container` would find the
// previous test's headings first.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // restoreAllMocks does not reach stubGlobal, and the stub would otherwise outlive this file.
  vi.unstubAllGlobals();
});

// waitFor runs outside the act environment, and only yields a setTimeout(0) before it returns —
// so whether React has flushed the passive effects of the commit it just saw comes down to which
// macrotask wins. The listeners these tests fire at are registered in effects (the mark click on
// the article, the popover's mouseup), so on the losing side an event reaches nobody and nothing
// fires it again. act() settles that race.
async function waitForSettled<T>(check: () => T): Promise<T> {
  const value = await waitFor(check);
  await flushEffects();
  return value;
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

// The flush is what a preceding waitForSettled has usually already done; it is here so the helper
// holds on its own, for a caller that reaches a selection without waiting first.
async function releaseSelection(): Promise<void> {
  await flushEffects();
  fireEvent.mouseUp(document);
}

// The popover's inline comment editor, the replacement for the native prompt the app used to
// raise on 💬 Comment. It opens in place of the two buttons; a test types into it and sends.
async function openCommentEditor(container: HTMLElement): Promise<HTMLTextAreaElement> {
  const comment = await waitForSettled(() =>
    within(container).getByRole('button', { name: '💬 Comment' }),
  );
  fireEvent.click(comment);
  return waitForSettled(() => {
    const el = container.querySelector<HTMLTextAreaElement>('.selection-popover textarea');
    if (el === null) throw new Error('no comment editor');
    return el;
  });
}

async function writeComment(container: HTMLElement, text: string): Promise<void> {
  const box = await openCommentEditor(container);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
}

test('commenting across bold writes a well-formed highlight', async () => {
  const { container } = render(<App />);

  // 1. wait for content to render (getFile resolves in an effect)
  await waitForSettled(() => {
    if (container.querySelector('strong') === null) throw new Error('not rendered yet');
  });

  // 2. locate the annotated runs: run at source offset 0 ("This is ") and offset 16 (" and plain text.")
  const runs = Array.from(container.querySelectorAll<HTMLElement>('[data-src-start]'));
  const first = runs.find((s) => s.dataset['srcStart'] === '0');
  const third = runs.find((s) => s.dataset['srcStart'] === '16');
  if (first?.firstChild == null || third?.firstChild == null)
    throw new Error('setup: annotated runs missing');

  // 3. select "This is **bold** and" (rendered: "This is bold and"), crossing the <strong>
  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(first.firstChild, 0);
  r.setEnd(third.firstChild, 4); // " and"
  sel.addRange(r);
  await releaseSelection();

  // 4. the popover opens its inline editor; type the note and send it with Enter
  await writeComment(container, 'note');

  // 5. the PUT body wraps the correct SOURCE range (incl. the **bold** markup), with a comment + id
  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(h.state.puts[0]?.content).toContain('{==This is **bold** and==}{>>note<<}{#c1}');
});

test('commenting across two paragraphs writes one mark and renders one per block', async () => {
  h.state.content = 'Alpha one.\n\nBeta two.\n';
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelectorAll('p').length < 2) throw new Error('not rendered yet');
  });

  // "one." in the first paragraph through "Bet" in the second
  const runs = Array.from(container.querySelectorAll<HTMLElement>('[data-src-start]'));
  const first = runs.find((s) => s.dataset['srcStart'] === '0');
  const second = runs.find((s) => s.dataset['srcStart'] === '12');
  if (first?.firstChild == null || second?.firstChild == null)
    throw new Error('setup: annotated runs missing');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(first.firstChild, 6);
  r.setEnd(second.firstChild, 3);
  sel.addRange(r);
  await releaseSelection();

  await writeComment(container, 'note');

  // one contiguous source range, blank line and all
  expect(h.state.puts[0]?.content).toContain('Alpha {==one.\n\nBet==}{>>note<<}{#c1}a two.');

  // and one <mark> per block, either of which selects the thread
  await waitForSettled(() => {
    if (container.querySelector('mark[data-cm-id="c1"]') === null)
      throw new Error('not re-rendered yet');
  });
  const marks = container.querySelectorAll<HTMLElement>('mark[data-cm-id="c1"]');
  expect(marks).toHaveLength(2);
  expect(marks[0]?.textContent).toBe('one.');
  expect(marks[1]?.textContent).toBe('Bet');

  const last = marks[1];
  if (last === undefined) throw new Error('setup');
  fireEvent.click(last);
  await waitForSettled(() => {
    if (container.querySelector('.thread.selected') === null) throw new Error('not selected yet');
  });
});

test('a selection running into a code block offers a hint instead of a button', async () => {
  h.state.content = 'Intro text.\n\n```js\nconst a = 1;\n```\n';
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('pre') === null) throw new Error('not rendered yet');
  });

  const intro = container.querySelector<HTMLElement>('[data-src-start="0"]');
  const code = container.querySelector('pre code')?.firstChild;
  if (intro?.firstChild == null || code == null) throw new Error('setup: nodes missing');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(intro.firstChild, 0);
  r.setEnd(code, 5);
  sel.addRange(r);
  await releaseSelection();

  const hint = await waitForSettled(() => {
    const el = container.querySelector('.selection-hint');
    if (el === null) throw new Error('no hint');
    return el;
  });
  expect(hint.textContent).toBe('You cannot mark a selection that crosses a code block');
  expect(container.querySelector('.selection-popover button')).toBeNull();
});

test('highlighting across bold writes a mark with no comment note', async () => {
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('strong') === null) throw new Error('not rendered yet');
  });

  const runs = Array.from(container.querySelectorAll<HTMLElement>('[data-src-start]'));
  const first = runs.find((s) => s.dataset['srcStart'] === '0');
  const third = runs.find((s) => s.dataset['srcStart'] === '16');
  if (first?.firstChild == null || third?.firstChild == null)
    throw new Error('setup: annotated runs missing');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(first.firstChild, 0);
  r.setEnd(third.firstChild, 4); // " and"
  sel.addRange(r);
  await releaseSelection();

  // no comment editor opens on this path: the highlight must not ask for a comment body
  const btn = await within(container).findByRole('button', { name: '🖍 Highlight' });
  fireEvent.click(btn);

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  const written = h.state.puts[0]?.content ?? '';
  expect(written).toContain('{==This is **bold** and==}{#c1}');
  expect(written).not.toContain('{>>');

  // the write round-trips into a sidebar thread without a reload
  const entry = await within(container).findByRole('button', { name: /🖍/ });
  expect(entry.textContent).toContain('This is **bold** and');
});

test('a highlight-only mark is listed in the sidebar and scrolls to its mark', async () => {
  h.state.content = [
    'Intro paragraph.',
    '',
    'Some {==target text==}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const entry = await waitForSettled(() => {
    const b = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (b === null) throw new Error('sidebar not rendered yet');
    return b;
  });
  expect(entry.textContent).toContain('target text');

  fireEvent.click(entry);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c1');
  // a commented thread scrolls to its note mark; a highlight scrolls to the text
  expect(scrolled[0]).toHaveAttribute('data-cm-kind', 'highlight');
});

test('a highlight an agent wrote without endmatter is still listed', async () => {
  h.state.content = 'Some {==agent mark==}{#c1} here.\n';

  const { container } = render(<App />);
  const entry = await within(container).findByRole('button', { name: /🖍/ });
  expect(entry.textContent).toContain('agent mark');
  // no endmatter entry means nothing to resolve
  expect(within(container).queryByRole('button', { name: 'Resolve' })).toBeNull();
});

test('removing a highlight with replies takes the replies with it', async () => {
  h.state.content = [
    'Some {==target text==}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '    resolved: false',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:01:00.000Z',
    '    re: c1',
    '    body: note added later',
    '',
  ].join('\n');

  const { container } = render(<App />);
  await within(container).findByRole('button', { name: /🖍/ });
  expect(container.querySelector('.reply')?.textContent).toContain('note added later');

  // replies are prose and go for good, so even a highlight has to ask first
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(within(container).getByRole('button', { name: 'Remove' }));

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(confirmSpy).toHaveBeenCalledWith('Delete this highlight and its 1 reply?');
  const written = h.state.puts[0]?.content ?? '';
  expect(written).toContain('Some target text here.');
  expect(written).not.toContain('note added later');
});

test('a thread quotes the text it is anchored to, a bare highlight does not repeat itself', async () => {
  h.state.content = [
    'Some {==target\ntext==}{>>a note<<}{#c1} and {==plain==}{#c2} and a {>>loose note<<}{#c3}.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c2:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c3:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '',
  ].join('\n');
  const { container } = render(<App />);
  await within(container).findByRole('button', { name: /🖍 plain/ });

  function anchorOf(id: string): Element | null {
    return container.querySelector(`[data-thread-id="${id}"] .thread-anchor`);
  }
  expect(anchorOf('c1')?.textContent).toBe('target text');
  expect(anchorOf('c1')?.tagName).toBe('BLOCKQUOTE');
  expect(anchorOf('c1')).toHaveAttribute('title', 'target text');
  expect(anchorOf('c2')).toBeNull();
  expect(anchorOf('c3')).toBeNull();
});

test('a note on a substitution quotes the change, not its markup', async () => {
  h.state.content = 'Use {~~foo~>bar~~}{>>why this<<}{#c1} here.\n';
  const { container } = render(<App />);
  const quote = await waitForSettled(() => {
    const el = container.querySelector('[data-thread-id="c1"] .thread-anchor');
    if (el === null) throw new Error('not listed yet');
    return el;
  });
  expect(quote.textContent).toBe('foo → bar');
});

test("a thread's replies sit together under it, the author set apart from the words", async () => {
  h.state.content = [
    'Some {==target text==}{>>a note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:01:00.000Z',
    '    re: c1',
    '    body: |',
    '      first line',
    '      second line',
    '',
  ].join('\n');
  const { container } = render(<App />);
  await within(container).findByRole('button', { name: 'Resolve' });

  const reply = container.querySelector('[data-thread-id="c1"] .thread-replies .reply');
  expect(reply?.querySelector('.thread-author')?.textContent).toBe('AI');
  // The note's author steps back the same way as the reply's.
  expect(
    container.querySelector('[data-thread-id="c1"] .comment .thread-author')?.textContent,
  ).toBe('user');
  // The block scalar's final newline would draw an empty line under pre-wrap.
  expect(reply?.querySelector('.reply-text')?.textContent).toBe('AI: first line\nsecond line');
  expect(reply?.querySelector('time')).toHaveAttribute('dateTime', '2026-07-23T00:01:00.000Z');
});

test('a thread with no replies draws no reply rule', async () => {
  h.state.content = [
    'Some {==target text==}{>>a note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '',
  ].join('\n');
  const { container } = render(<App />);
  await within(container).findByRole('button', { name: 'Resolve' });
  expect(container.querySelector('.thread-replies')).toBeNull();
});

test('a timestamp drops the year while it is this one, keeping the full value', async () => {
  // Midday UTC in June: the same local date and year in every timezone.
  const year = new Date().getFullYear();
  const thisYear = `${String(year)}-06-15T12:00:00.000Z`;
  const lastYear = `${String(year - 1)}-06-15T12:00:00.000Z`;
  h.state.content = [
    'Some {==target text==}{>>a note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    `    at: ${thisYear}`,
    '  c2:',
    '    by: AI',
    `    at: ${lastYear}`,
    '    re: c1',
    '    body: an answer',
    '',
  ].join('\n');
  const { container } = render(<App />);
  const [root, reply] = await waitForSettled(() => {
    const times = [...container.querySelectorAll('[data-thread-id="c1"] time')];
    if (times.length < 2) throw new Error('not listed yet');
    return times;
  });

  expect(root).toHaveAttribute('dateTime', thisYear);
  expect(root?.textContent).toMatch(/^Jun 15, \d/);
  expect(root?.textContent).not.toContain(String(year));
  expect(root?.getAttribute('title')).toMatch(new RegExp(`^Jun 15, ${String(year)}, \\d`));

  // An older one keeps its year on screen as well: without it, "Jun 15" would read as this June.
  expect(reply).toHaveAttribute('dateTime', lastYear);
  expect(reply?.textContent).toContain(String(year - 1));
  expect(reply?.getAttribute('title')).toBe(reply?.textContent);
});

// Where the action row stands is decided in CSS, which jsdom does not lay out; these check the
// classes that CSS keys on.
describe('where a thread lays its actions', () => {
  const THREAD = [
    'Some {==target text==}{>>a note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:01:00.000Z',
    '    re: c1',
    '    body: an answer',
    '',
  ].join('\n');

  async function renderThread(content: string): Promise<HTMLElement> {
    h.state.content = content;
    const { container } = render(<App />);
    return waitForSettled(() => {
      const el = container.querySelector<HTMLElement>('[data-thread-id="c1"]');
      if (el === null) throw new Error('not listed yet');
      return el;
    });
  }

  test('beside the timestamp that ends the card, and no other', async () => {
    const thread = await renderThread(THREAD);
    expect(thread).toHaveClass('actions-on-time');
    const slots = thread.querySelectorAll('.actions-slot');
    expect(slots).toHaveLength(1);
    expect(slots[0]).toHaveAttribute('dateTime', '2026-07-23T00:01:00.000Z');
  });

  test('Reply is a labelled button, still named Reply', async () => {
    const thread = await renderThread(THREAD);
    const reply = within(thread).getByRole('button', { name: 'Reply' });
    expect(reply).toHaveClass('reply-button');
    expect(reply).toHaveTextContent('Reply');
    expect(reply.querySelector('svg')).not.toBeNull();
  });

  test('in the flow when the card does not end on a timestamp', async () => {
    // An inline note carries no endmatter entry, so no time to stand beside.
    const thread = await renderThread('Some {==target text==}{>>a note<<}{#c1} here.\n');
    expect(thread).not.toHaveClass('actions-on-time');
    expect(thread.querySelector('.actions-slot')).toBeNull();
  });

  test('in the flow while a reply is being written', async () => {
    const thread = await renderThread(THREAD);
    expect(thread).not.toHaveClass('composing');
    fireEvent.click(within(thread).getByRole('button', { name: 'Reply' }));
    expect(thread).toHaveClass('composing');
    expect(thread).not.toHaveClass('actions-on-time');
  });

  test('in the flow while a reply is being edited', async () => {
    const thread = await renderThread(THREAD);
    fireEvent.click(within(thread).getByRole('button', { name: 'Edit reply' }));
    expect(thread).toHaveClass('composing');
    expect(thread).not.toHaveClass('actions-on-time');
  });
});

test('a reply to a reply renders under its root, in file order', async () => {
  h.state.content = [
    'Some {==target text==}{>>a note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '    resolved: false',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:01:00.000Z',
    '    re: c1',
    '    body: first answer',
    '  c3:',
    '    by: user',
    '    at: 2026-07-23T00:02:00.000Z',
    '    re: c2',
    '    body: follow-up',
    '',
  ].join('\n');

  const { container } = render(<App />);
  await within(container).findByRole('button', { name: 'Resolve' });

  // `re:` naming a reply is legal, and the grandchild has no mark of its own: it only
  // exists in the sidebar if the thread is walked to any depth.
  const replies = [...container.querySelectorAll('.comment-sidebar .reply-text')];
  expect(replies.map((r) => r.textContent)).toEqual(['AI: first answer', 'user: follow-up']);

  // The count the reader agrees to has to match what the thread above shows.
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(within(container).getByRole('button', { name: 'Remove' }));
  expect(confirmSpy).toHaveBeenCalledWith('Delete this comment and its 2 replies?');
});

describe('folding a long or resolved thread', () => {
  function threadWith(replies: number, resolved: boolean): string {
    return [
      'Some {==target text==}{>>a note<<}{#c1} here.',
      '',
      '---',
      'comments:',
      '  c1:',
      '    by: user',
      '    at: 2026-07-23T00:00:00.000Z',
      `    resolved: ${String(resolved)}`,
      ...Array.from({ length: replies }, (_, i) => [
        `  r${String(i + 1)}:`,
        '    by: AI',
        '    at: 2026-07-23T00:01:00.000Z',
        '    re: c1',
        `    body: answer ${String(i + 1)}`,
      ]).flat(),
      '',
    ].join('\n');
  }

  async function renderThread(
    content: string,
  ): Promise<{ root: HTMLElement; thread: HTMLElement }> {
    h.state.content = content;
    const { container } = render(<App />);
    const thread = await waitForSettled(() => {
      const el = container.querySelector<HTMLElement>('[data-thread-id="c1"]');
      if (el === null) throw new Error('not listed yet');
      return el;
    });
    return { root: container, thread };
  }

  function shownReplies(thread: HTMLElement): (string | null)[] {
    return [...thread.querySelectorAll('.reply-text')].map((r) => r.textContent);
  }

  function header(thread: HTMLElement): HTMLElement {
    const el = thread.querySelector<HTMLElement>('.thread-header');
    if (el === null) throw new Error('no header');
    return el;
  }

  test('a card with replies opens and closes from its header', async () => {
    const { thread } = await renderThread(threadWith(2, false));
    expect(header(thread)).toHaveAttribute('aria-expanded', 'true');
    expect(header(thread)).toHaveTextContent('target text');
    expect(header(thread)).toHaveTextContent('2 replies');

    fireEvent.click(header(thread));
    expect(thread).toHaveClass('folded');
    expect(shownReplies(thread)).toEqual([]);
    expect(header(thread)).toHaveAttribute('aria-expanded', 'false');

    fireEvent.keyDown(header(thread), { key: 'Enter' });
    expect(shownReplies(thread)).toHaveLength(2);
  });

  test('Space toggles the header as Enter does', async () => {
    const { thread } = await renderThread(threadWith(2, false));
    fireEvent.keyDown(header(thread), { key: ' ' });
    expect(thread).toHaveClass('folded');
  });

  test('a long thread closes from its header and reopens whole', async () => {
    const { thread } = await renderThread(threadWith(5, false));
    expect(header(thread)).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(header(thread));
    expect(shownReplies(thread)).toEqual([]);

    fireEvent.click(header(thread));
    expect(shownReplies(thread)).toHaveLength(5);
  });

  test('a highlight with replies heads its card with the count alone', async () => {
    const { thread } = await renderThread(
      threadWith(2, false).replace('{==target text==}{>>a note<<}{#c1}', '{==target text==}{#c1}'),
    );
    expect(thread.querySelector('.thread-header .thread-anchor')).toBeNull();
    expect(thread.querySelector('.thread-header .thread-spacer')).not.toBeNull();
    expect(header(thread)).toHaveTextContent('2 replies');
  });

  test('closing a card near the foot of the list keeps it where it stood', async () => {
    const { root, thread } = await renderThread(threadWith(2, false));
    // jsdom lays nothing out: stand in for a browser that, once the list shrinks under the scroll
    // position, pulls the card 300px down — measured once before the close, once after.
    vi.spyOn(thread, 'getBoundingClientRect')
      .mockReturnValueOnce(new DOMRect(0, 100, 0, 0))
      .mockReturnValueOnce(new DOMRect(0, 400, 0, 0));

    fireEvent.click(header(thread));

    expect(thread).toHaveClass('folded');
    expect(root.querySelector<HTMLElement>('.sidebar-tail')?.style.height).toBe('300px');
  });

  test('a card that does not move leaves no space under the list', async () => {
    const { root, thread } = await renderThread(threadWith(2, false));
    fireEvent.click(header(thread));
    expect(root.querySelector<HTMLElement>('.sidebar-tail')?.style.height).toBe('');
  });

  test('a card with no replies has no header to fold it by', async () => {
    const { thread } = await renderThread(threadWith(0, true));
    expect(thread.querySelector('.thread-header')).toBeNull();
    expect(thread).not.toHaveClass('folded');
    // Its quote stays a blockquote, as before.
    expect(thread.querySelector('blockquote.thread-anchor')).toHaveTextContent('target text');
  });

  test('a long open thread shows its latest two replies until asked for the rest', async () => {
    const { thread } = await renderThread(threadWith(5, false));
    expect(shownReplies(thread)).toEqual(['AI: answer 4', 'AI: answer 5']);
    const more = within(thread).getByRole('button', { name: 'Show 3 earlier replies' });
    more.focus();

    fireEvent.click(more);

    expect(shownReplies(thread)).toHaveLength(5);
    // The button left with the fold it opened; focus went to the header rather than <body>.
    expect(header(thread)).toHaveFocus();
  });

  test('a thread with three replies is shown whole', async () => {
    const { thread } = await renderThread(threadWith(3, false));
    expect(shownReplies(thread)).toHaveLength(3);
    expect(thread.querySelector('.thread-toggle')).toBeNull();
  });

  test('four replies are where folding the middle starts', async () => {
    const { thread } = await renderThread(threadWith(4, false));
    expect(shownReplies(thread)).toEqual(['AI: answer 3', 'AI: answer 4']);
    expect(
      within(thread).getByRole('button', { name: 'Show 2 earlier replies' }),
    ).toBeInTheDocument();
  });

  test('a resolved thread starts collapsed to its note, with no actions', async () => {
    const { thread } = await renderThread(threadWith(2, true));
    expect(thread).toHaveClass('folded');
    expect(header(thread)).toHaveTextContent('Resolved · 2 replies');
    expect(thread.querySelector('.comment')).toHaveTextContent('user: a note');
    expect(shownReplies(thread)).toEqual([]);
    expect(within(thread).queryByRole('button', { name: 'Reply' })).toBeNull();
    expect(thread).not.toHaveClass('actions-on-time');

    fireEvent.click(header(thread));
    expect(shownReplies(thread)).toHaveLength(2);
    expect(within(thread).getByRole('button', { name: 'Reply' })).toBeInTheDocument();
    expect(thread).toHaveClass('actions-on-time');
  });

  test('a resolved thread with one reply counts it in the singular', async () => {
    const { thread } = await renderThread(threadWith(1, true));
    expect(header(thread)).toHaveTextContent('Resolved · 1 reply');
  });

  test('clicking the note of a collapsed card opens it', async () => {
    const { thread } = await renderThread(threadWith(2, true));
    const note = thread.querySelector<HTMLElement>('.comment');
    if (note === null) throw new Error('no note');

    fireEvent.click(note);

    expect(thread).not.toHaveClass('folded');
    expect(shownReplies(thread)).toHaveLength(2);
  });

  test('clicking a reply in a long thread leaves the earlier ones folded', async () => {
    const { thread } = await renderThread(threadWith(5, false));
    const reply = thread.querySelector<HTMLElement>('.reply-text');
    if (reply === null) throw new Error('no reply');

    fireEvent.click(reply);

    expect(shownReplies(thread)).toHaveLength(2);
  });

  test('the j/k tour passes a collapsed thread without opening it', async () => {
    const { thread } = await renderThread(threadWith(5, true));
    fireEvent.keyDown(window, { key: 'j' });
    await waitForSettled(() => {
      if (!thread.classList.contains('selected')) throw new Error('j did not select the thread');
    });
    expect(thread).toHaveClass('folded');
  });

  test('clicking its mark in the body opens a collapsed thread, and it stays open', async () => {
    const { root, thread } = await renderThread(threadWith(5, true));
    fireEvent.click(markById(root, 'c1'));
    await scrollSettled();
    expect(shownReplies(thread)).toHaveLength(5);

    // Closing it again by hand is not undone by the selection still standing on it.
    fireEvent.click(header(thread));
    expect(thread).toHaveClass('folded');
  });

  test('a card taller than the sidebar scrolls to its header when opened from the body', async () => {
    const { root, thread } = await renderThread(threadWith(6, true));
    const aside = root.querySelector<HTMLElement>('.comment-sidebar');
    if (aside === null) throw new Error('no sidebar');
    // jsdom lays nothing out: stand in for a resolved thread opened whole that outgrows the
    // sidebar viewport, where centring would put the header above the visible area.
    Object.defineProperty(aside, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(thread, 'offsetHeight', { configurable: true, value: 1500 });

    fireEvent.click(markById(root, 'c1'));
    await scrollSettled();

    expect(scrolled[0]).toBe(thread);
    expect(scrollOptions[0]).toMatchObject({ block: 'start' });
  });

  test('writing a reply shows the whole thread, and the header waits for it', async () => {
    const { thread } = await renderThread(threadWith(5, false));
    fireEvent.click(within(thread).getByRole('button', { name: 'Reply' }));
    expect(shownReplies(thread)).toHaveLength(5);
    expect(thread.querySelector('.thread-toggle')).toBeNull();

    fireEvent.click(header(thread));
    expect(header(thread)).toHaveAttribute('aria-disabled', 'true');
    expect(shownReplies(thread)).toHaveLength(5);
  });
});

test('removing a highlight-only mark leaves the plain text behind', async () => {
  h.state.content = [
    'Some {==target text==}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const confirmSpy = vi.spyOn(window, 'confirm');
  const { container } = render(<App />);
  const remove = await within(container).findByRole('button', { name: 'Remove' });
  fireEvent.click(remove);

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  // nothing but markup is at stake here, so the click goes through unasked
  expect(confirmSpy).not.toHaveBeenCalled();
  const written = h.state.puts[0]?.content ?? '';
  expect(written).toContain('Some target text here.');
  expect(written).not.toContain('{==');
  expect(written).not.toContain('c1:');
});

const COMMENTED_MARK = [
  'Some {==target text==}{>>note<<}{#c1} here.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: user',
  '    at: 2026-07-23T00:00:00.000Z',
  '    resolved: false',
  '',
].join('\n');

test('removing a commented mark unwraps it once confirmed', async () => {
  h.state.content = COMMENTED_MARK;
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

  const { container } = render(<App />);
  fireEvent.click(await within(container).findByRole('button', { name: 'Remove' }));

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(confirmSpy).toHaveBeenCalledWith('Delete this comment?');
  expect(h.state.puts[0]?.content).toBe('Some target text here.\n');
});

test('cancelling the confirmation leaves the comment alone', async () => {
  h.state.content = COMMENTED_MARK;
  // jsdom's own confirm() returns undefined, so an unstubbed dialog reads as
  // Cancel — every test that clicks this button has to say which it wants.
  vi.spyOn(window, 'confirm').mockReturnValue(false);

  const { container } = render(<App />);
  fireEvent.click(await within(container).findByRole('button', { name: 'Remove' }));

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.state.puts).toHaveLength(0);
  expect(container.querySelector('mark[data-cm-id="c1"]')).not.toBeNull();
});

test('removing one thread leaves its neighbour alone', async () => {
  h.state.content = [
    'A {==first==}{>>n1<<}{#c1} and {==second==}{>>n2<<}{#c2} B.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c2:',
    '    by: user',
    '    at: 2026-07-23T00:01:00.000Z',
    '',
  ].join('\n');
  vi.spyOn(window, 'confirm').mockReturnValue(true);

  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelectorAll('.thread').length !== 2) throw new Error('not rendered yet');
  });
  const second = container.querySelectorAll<HTMLElement>('.thread')[1];
  if (second === undefined) throw new Error('setup: second thread missing');
  fireEvent.click(within(second).getByRole('button', { name: 'Remove' }));

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  const written = h.state.puts[0]?.content ?? '';
  expect(written).toContain('{==first==}{>>n1<<}{#c1}');
  expect(written).toContain('and second B.');
});

test('a Remove the document refuses says so instead of writing', async () => {
  // a suggestion mark an agent gave a comment id: listed as a thread, but not
  // a comment, so removal declines
  h.state.content = [
    'Please cut {--old text--}{#c1} from here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: AI',
    '    at: 2026-07-23T00:00:00.000Z',
    '    body: I suggest deleting this',
    '',
  ].join('\n');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => undefined);

  const { container } = render(<App />);
  fireEvent.click(await within(container).findByRole('button', { name: 'Remove' }));

  await waitForSettled(() => {
    if (alertSpy.mock.calls.length === 0) throw new Error('no alert yet');
  });
  expect(h.state.puts).toHaveLength(0);
});

test('a hand-written mark with no endmatter entry can still be removed', async () => {
  h.state.content = 'Some {==agent mark==}{#c1}{>>agent note<<} here.\n';
  vi.spyOn(window, 'confirm').mockReturnValue(true);

  const { container } = render(<App />);
  fireEvent.click(await within(container).findByRole('button', { name: 'Remove' }));

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(h.state.puts[0]?.content).toBe('Some agent mark here.\n');
});

test('commenting on a heading that starts with inline code wraps the whole code span', async () => {
  h.state.content = '## `.zprofile` note\n';

  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('h2 code') === null) throw new Error('not rendered yet');
  });

  // select from inside the code run to the end of the heading — the start endpoint has no usable
  // interior offset, so it must snap out to the opening backtick. 3 and 14 are source offsets into
  // the content above: "`.zprofile`" starts at 3, " note" at 14.
  const runs = Array.from(container.querySelectorAll<HTMLElement>('[data-src-start]'));
  const code = runs.find((s) => s.dataset['srcStart'] === '3');
  const tail = runs.find((s) => s.dataset['srcStart'] === '14');
  if (code?.firstChild == null || tail?.firstChild == null)
    throw new Error('setup: annotated runs missing');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(code.firstChild, 2);
  r.setEnd(tail.firstChild, 5); // " note"
  sel.addRange(r);
  await releaseSelection();

  await writeComment(container, 'note');

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(h.state.puts[0]?.content).toContain('## {==`.zprofile` note==}{>>note<<}{#c1}');
});

test('clicking a sidebar comment scrolls to its mark', async () => {
  h.state.content = [
    'Intro paragraph.',
    '',
    'Some {==target text==}{>>note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const commentButton = await waitForSettled(() => {
    const b = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (b === null) throw new Error('sidebar not rendered yet');
    return b;
  });

  fireEvent.click(commentButton);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]?.tagName).toBe('MARK');
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c1');
});

test('clicking the second of two sidebar comments scrolls to that comment, not the first', async () => {
  h.state.content = [
    'One {==alpha==}{>>first<<}{#c1} here.',
    '',
    'Two {==beta==}{>>second<<}{#c2} there.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '  c2:',
    '    by: user',
    '    at: 2026-06-30T00:01:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const buttons = await waitForSettled(() => {
    const b = container.querySelectorAll<HTMLElement>('.comment-sidebar .comment');
    if (b.length < 2) throw new Error('sidebar not rendered yet');
    return b;
  });

  const second = buttons[1];
  if (second === undefined) throw new Error('setup: second comment button missing');
  fireEvent.click(second);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c2');
});

test('clicking a sidebar comment marks its body span as the selection', async () => {
  h.state.content = [
    'Intro paragraph.',
    '',
    'Some {==target text==}{>>note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  fireEvent.click(label);

  // The mark in the body is painted as the selection, so a reader can see which run
  // the row names — not just where the scroll stopped.
  await waitForSettled(() => {
    if (!markById(container, 'c1').hasAttribute('data-cm-selected')) {
      throw new Error('body mark not marked as the selection');
    }
  });
  // Both ends agree on the current thread.
  expect(container.querySelector('.thread.selected')).toHaveAttribute('data-thread-id', 'c1');
  // Only the body moved: the row was under the pointer already, so the sidebar stayed put.
  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c1');
});

test('clicking a sidebar comment at a narrow width closes the drawer onto the mark', async () => {
  // The comment panel is a fixed drawer over the body here (<=760), so the mark the click
  // scrolls to would be hidden behind it — the jump has to close the drawer to land anywhere.
  window.innerWidth = 500;
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);

  // The header only exists once the document has loaded, so wait for the body first.
  await waitForSettled(() => {
    if (container.querySelector('mark[data-cm-id="c1"]') === null) {
      throw new Error('not rendered yet');
    }
  });
  const layout = container.querySelector<HTMLElement>('.layout');

  fireEvent.click(btn(container, 'Comments'));
  expect(layout?.classList.contains('comments-open')).toBe(true);

  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  fireEvent.click(label);

  expect(layout?.classList.contains('comments-open')).toBe(false);
  expect(scrolled[scrolled.length - 1]).toHaveAttribute('data-cm-id', 'c1');
  await waitForSettled(() => {
    if (!markById(container, 'c1').hasAttribute('data-cm-selected')) {
      throw new Error('body mark not marked as the selection');
    }
  });
});

test('clicking an entry whose mark is missing is a safe no-op', async () => {
  // endmatter-only suggestion: no inline span, so no rendered mark
  h.state.content = [
    'No inline spans here.',
    '',
    '---',
    'suggestions:',
    '  s9:',
    '    by: AI',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const suggestionButton = await waitForSettled(() => {
    const b = container.querySelector<HTMLElement>('.comment-sidebar .suggestion-label');
    if (b === null) throw new Error('sidebar not rendered yet');
    return b;
  });

  fireEvent.click(suggestionButton);

  expect(scrolled).toHaveLength(0);
});

test('clicking a sidebar suggestion scrolls to its mark', async () => {
  h.state.content = [
    'Intro paragraph.',
    '',
    'An agent can {++add text++}{#s1} inline.',
    '',
    '---',
    'suggestions:',
    '  s1:',
    '    by: AI',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '',
  ].join('\n');

  const { container } = render(<App />);
  const suggestionButton = await waitForSettled(() => {
    const b = container.querySelector<HTMLElement>('.comment-sidebar .suggestion-label');
    if (b === null) throw new Error('sidebar not rendered yet');
    return b;
  });

  fireEvent.click(suggestionButton);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]?.tagName).toBe('MARK');
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 's1');
});

// The shape an agent's reply takes after acting on a note: it answers a thread and names the
// suggested edit it put in. Both are things a reader wants to press.
const REPLY_NAMING_A_SUGGESTION = [
  'Intro paragraph.',
  '',
  'Some {==target text==}{>>note<<}{#c1} here.',
  '',
  'And {~~old wording~>new wording~~}{#s1} below.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: user',
  '    at: 2026-06-30T00:00:00.000Z',
  '    resolved: false',
  '  c2:',
  '    by: AI',
  '    re: c1',
  '    at: 2026-06-30T00:01:00.000Z',
  '    body: "了解です。期待値を変える提案（s1）を入れました。"',
  '',
  'suggestions:',
  '  s1:',
  '    by: AI',
  '    at: 2026-06-30T00:01:00.000Z',
  '',
].join('\n');

test('clicking a reply scrolls to the thread it answers', async () => {
  h.state.content = REPLY_NAMING_A_SUGGESTION;
  const { container } = render(<App />);
  const reply = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .reply-text');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  fireEvent.click(reply);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c1');
});

test('a reply naming a suggested edit offers it as a chip that scrolls to it', async () => {
  h.state.content = REPLY_NAMING_A_SUGGESTION;
  const { container } = render(<App />);
  const chip = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .reply-refs .cm-ref');
    if (el === null) throw new Error('no reference chip');
    return el;
  });
  expect(chip).toHaveTextContent('s1');

  fireEvent.click(chip);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]?.tagName).toBe('MARK');
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 's1');
});

test('a reply naming an id the body does not mark gets no chip', async () => {
  h.state.content = [
    'Some {==target text==}{>>note<<}{#c1} here.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '  c2:',
    '    by: AI',
    '    re: c1',
    '    at: 2026-06-30T00:01:00.000Z',
    '    body: "提案（s9）と Q9 の話です。詳しくは https://s3.example.com に。"',
    '',
  ].join('\n');
  const { container } = render(<App />);
  const reply = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .reply-text');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  // The words stay prose: no s9 mark exists, and the URL is not an id at all.
  expect(reply.textContent).toContain('s9');
  expect(container.querySelector('.reply-refs')).toBeNull();
});

test('shows the served file in the header and the tab title', async () => {
  const { container } = render(<App />);

  // getFile resolves in an effect, so wait for the path to render its text
  const path = await waitForSettled(() => {
    const el = container.querySelector('.app-path');
    if (el?.textContent !== 'doc.md') throw new Error('header not rendered yet');
    return el;
  });
  expect(path).toHaveAttribute('title', '/tmp/fake/doc.md');
  expect(document.title).toBe('doc.md — inkmark');
});

test('the width control constrains the content column and marks the active preset', async () => {
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  const control = container.querySelector<HTMLElement>('.width-control');
  const layout = container.querySelector<HTMLElement>('.layout');
  if (control === null || layout === null) throw new Error('width control not rendered');
  const full = within(control).getByText('Full');
  const narrow = within(control).getByText('760px');

  // The readable measure is the default: the preset is pressed and the column is capped.
  expect(narrow).toHaveAttribute('aria-pressed', 'true');
  expect(full).toHaveAttribute('aria-pressed', 'false');
  expect(layout.style.getPropertyValue('--content-width')).toBe('760px');

  // Choosing a preset is a preference, not a per-view state: it goes to the shared config.
  fireEvent.click(full);

  expect(full).toHaveAttribute('aria-pressed', 'true');
  expect(narrow).toHaveAttribute('aria-pressed', 'false');
  expect(layout.style.getPropertyValue('--content-width')).toBe('none');
  await waitForSettled(() => {
    if (!h.state.configPuts.some((patch) => patch['contentWidth'] === 'full')) {
      throw new Error('config not written yet');
    }
  });
});

test('the reading width comes back from the config on the next mount', async () => {
  h.state.config = { contentWidth: 'full' };
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  expect(container.querySelector('.layout')?.getAttribute('style')).toContain(
    '--content-width: none',
  );
});

test('the comment resizer nudges, clamps, and persists the column width', async () => {
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  const layout = container.querySelector<HTMLElement>('.layout');
  const handle = container.querySelector<HTMLElement>('.comment-resizer');
  if (layout === null || handle === null) throw new Error('resizer not rendered');

  // Default width, and ArrowLeft widens the column (matches dragging the border left).
  expect(layout.style.getPropertyValue('--comment-width')).toBe('320px');
  expect(handle).toHaveAttribute('aria-valuenow', '320');
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('336px');
  expect(handle).toHaveAttribute('aria-valuenow', '336');

  // ArrowLeft keeps widening, but never past the 640px ceiling.
  for (let i = 0; i < 30; i++) fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('640px');

  // ArrowRight narrows, and the width never drops below the 240px floor.
  for (let i = 0; i < 40; i++) fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('240px');

  // The last value is remembered for the next mount.
  expect(h.state.config).toMatchObject({ commentWidth: 240 });
  cleanup();
  const second = render(<App />);
  await waitForSettled(() => {
    if (second.container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  expect(
    second.container
      .querySelector<HTMLElement>('.layout')
      ?.style.getPropertyValue('--comment-width'),
  ).toBe('240px');
});

test('the Line numbers switch turns the gutter on and is remembered for the next mount', async () => {
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  const toggle = getByRole('switch', { name: 'Line numbers', hidden: true });
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(container.querySelector('.layout')).not.toHaveClass('line-numbers');
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  // theme.css draws the gutter only under this class; jsdom cannot see the CSS itself.
  expect(container.querySelector('.layout')).toHaveClass('line-numbers');
  expect(container.querySelector('.markdown-body [data-line]')).not.toBeNull();

  cleanup();
  const second = render(<App />);
  await waitForSettled(() => {
    if (second.container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  expect(second.container.querySelector('.layout')).toHaveClass('line-numbers');
});

// The switches live in header popovers. jsdom hides a closed popover but has no showPopover() to
// open one, so they are queried as hidden; opening and dismissing are checked in a real browser.
const LIVE_SWITCH = { name: 'Live for this document', hidden: true };

test('Live is on by default and its switch writes this document’s state', async () => {
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  // On by default: a mode that has to be found before it works never works.
  const toggle = getByRole('switch', LIVE_SWITCH);
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(getByRole('button', { name: /^Live off:/ })).toHaveClass('live-status--off');
  // Per document, so it must not touch the shared config.
  expect(h.state.livePuts).toEqual([false]);
  expect(h.state.configPuts).toEqual([]);
});

test('the Live switch comes back off when this document was switched off', async () => {
  h.state.live = { armed: false, enabled: true, watcher: null };
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  expect(getByRole('switch', LIVE_SWITCH)).toHaveAttribute('aria-checked', 'false');
  expect(
    getByRole('button', { name: 'Live off: Live is off for this document' }),
  ).toHaveTextContent('Live off');
});

test('the Live switch is disabled while the master switch is off', async () => {
  h.state.live = { armed: true, enabled: false, watcher: null };
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  expect(getByRole('switch', LIVE_SWITCH)).toBeDisabled();
  expect(getByRole('button', { name: 'Live off: Live is off everywhere' })).toBeInTheDocument();
});

test('the Live status names the session a comment would wake', async () => {
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  const status = getByRole('button', { name: 'Live: An agent is waiting' });
  expect(status).toHaveTextContent('Live');
  expect(status).toHaveClass('live-status--watching');
  expect(status).toHaveAccessibleDescription(/claude, session sess-1 in \/tmp\/fake/);
});

test('an armed document with no waiter says so, until one arrives', async () => {
  h.state.live = { armed: true, enabled: true, watcher: null };
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { container, getByRole } = render(<App />);
    await waitForSettled(() => {
      if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
        throw new Error('header not rendered yet');
      }
    });
    const idle = getByRole('button', { name: 'Live · queued: No agent is waiting' });
    expect(idle).toHaveClass('live-status--idle');
    expect(idle).toHaveTextContent('Live · queued');
    expect(idle).toHaveAccessibleDescription(/no agent is waiting right now/);
    // Still on: the switch is armed, only the listener is missing.
    expect(getByRole('switch', LIVE_SWITCH)).toHaveAttribute('aria-checked', 'true');

    // An agent's turn ends and its hook parks a waiter; no file event announces that.
    h.state.live = { armed: true, enabled: true, watcher: WATCHER };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getByRole('button', { name: 'Live: An agent is waiting' })).toHaveClass(
      'live-status--watching',
    );
  } finally {
    vi.useRealTimers();
  }
});

test('a poll that answers after a click does not flip the switch back', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { container, getByRole } = render(<App />);
    await waitForSettled(() => {
      if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
        throw new Error('header not rendered yet');
      }
    });
    // A poll starts and stalls, holding the state from before the click.
    const held: { answer: ((state: LiveState) => void) | null } = { answer: null };
    const stale = { ...h.state.live };
    h.getLive.mockImplementationOnce(
      () =>
        new Promise<LiveState>((resolve) => {
          held.answer = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    const toggle = getByRole('switch', LIVE_SWITCH);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await act(async () => {
      held.answer?.(stale);
      await Promise.resolve();
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  } finally {
    vi.useRealTimers();
  }
});

test('dragging the resizer sets the width from the pointer and persists on release', async () => {
  window.innerWidth = 1200;
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  const layout = container.querySelector<HTMLElement>('.layout');
  const handle = container.querySelector<HTMLElement>('.comment-resizer');
  if (layout === null || handle === null) throw new Error('resizer not rendered');

  // Width is (viewport right edge − pointer x); moving the pointer left of centre widens it.
  fireEvent.pointerDown(handle);
  fireEvent.pointerMove(window, { clientX: 800 });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('400px');

  // Not persisted mid-drag, only on release.
  expect(h.state.configPuts).toEqual([]);
  fireEvent.pointerUp(window);
  expect(h.state.config).toMatchObject({ commentWidth: 400 });

  // The listeners were torn down on release: a stray move no longer moves the border.
  fireEvent.pointerMove(window, { clientX: 300 });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('400px');
});

test('a garbage stored width falls back to the default', async () => {
  h.state.config = { commentWidth: 'not-a-number' };
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });

  expect(
    container.querySelector<HTMLElement>('.layout')?.style.getPropertyValue('--comment-width'),
  ).toBe('320px');
});

// A document carrying one of each sidebar entry kind: a commented thread, a
// note-free highlight, and a suggestion.
const MIXED = [
  'A {==commented==}{>>note here<<}{#c1} and a {==plain==}{#c2} and {++added++}{#s1} text.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: AI',
  '    at: 2026-07-23T00:00:00.000Z',
  '    body: note here',
  '',
  'suggestions:',
  '  s1:',
  '    by: AI',
  '    at: 2026-07-23T00:00:00.000Z',
  '    resolved: false',
  '',
].join('\n');

async function renderSidebar(content: string): Promise<HTMLElement> {
  h.state.content = content;
  const { container } = render(<App />);
  return waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });
}

function tab(sidebar: HTMLElement, label: string): HTMLElement {
  return within(sidebar).getByRole('button', { name: new RegExp(`^${label}`) });
}

test('the sidebar lists every entry kind until a filter is chosen', async () => {
  const sidebar = await renderSidebar(MIXED);

  expect(within(sidebar).getByRole('button', { name: /🖍 plain/ })).toBeInTheDocument();
  expect(sidebar.textContent).toContain('note here');
  expect(within(sidebar).getByRole('button', { name: 'Accept' })).toBeInTheDocument();
  expect(tab(sidebar, 'All')).toHaveTextContent('All (3)');
  expect(tab(sidebar, 'Highlights')).toHaveTextContent('Highlights (1)');
});

test('the Highlights filter leaves only note-free highlights', async () => {
  const sidebar = await renderSidebar(MIXED);
  fireEvent.click(tab(sidebar, 'Highlights'));

  expect(within(sidebar).getByRole('button', { name: /🖍 plain/ })).toBeInTheDocument();
  expect(sidebar.textContent).not.toContain('note here');
  expect(within(sidebar).queryByRole('button', { name: 'Accept' })).toBeNull();
});

test('the Comments filter leaves only commented threads', async () => {
  const sidebar = await renderSidebar(MIXED);
  fireEvent.click(tab(sidebar, 'Comments'));

  expect(sidebar.textContent).toContain('note here');
  expect(within(sidebar).queryByRole('button', { name: /🖍/ })).toBeNull();
  expect(within(sidebar).queryByRole('button', { name: 'Accept' })).toBeNull();
});

test('the Suggestions filter leaves only suggestions', async () => {
  const sidebar = await renderSidebar(MIXED);
  fireEvent.click(tab(sidebar, 'Suggestions'));

  expect(within(sidebar).getByRole('button', { name: 'Accept' })).toBeInTheDocument();
  expect(within(sidebar).getByRole('button', { name: 'Reject' })).toBeInTheDocument();
  expect(sidebar.querySelectorAll('.thread')).toHaveLength(0);
});

test('going back to All restores every entry', async () => {
  const sidebar = await renderSidebar(MIXED);
  fireEvent.click(tab(sidebar, 'Suggestions'));
  fireEvent.click(tab(sidebar, 'All'));

  expect(sidebar.querySelectorAll('.thread')).toHaveLength(2);
  expect(sidebar.querySelectorAll('.suggestion')).toHaveLength(1);
});

test('an unmarked document offers only All and does not call itself empty', async () => {
  const sidebar = await renderSidebar('Plain text with no marks at all.\n');

  expect(sidebar.textContent).not.toContain('Nothing to show.');
  const filters = within(sidebar).getAllByRole('button', { name: /\(\d+\)$/ });
  expect(filters.map((b) => b.textContent)).toEqual(['All (0)']);
});

test('a filter with nothing under it is hidden, unless it is the one in force', async () => {
  h.state.content = [
    'Some {==plain==}{#c1} and {==noted==}{>>note here<<}{#c2} text.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-07-23T00:00:00.000Z',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:00:00.000Z',
    '',
  ].join('\n');
  const { container } = render(<App />);
  const sidebar = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar');
    if (el?.querySelector('[data-thread-id="c1"]') == null) throw new Error('not listed yet');
    return el;
  });

  function labels(): string[] {
    return within(sidebar)
      .getAllByRole('button', { name: /\(\d+\)$/ })
      .map((b) => b.textContent);
  }
  expect(labels()).toEqual(['All (2)', 'Highlights (1)', 'Comments (1)']);

  // Emptied under the reader: the tab stays, pressed, saying there is nothing.
  fireEvent.click(tab(sidebar, 'Highlights'));
  fireEvent.click(within(sidebar).getByRole('button', { name: 'Remove' }));
  await waitForSettled(() => {
    if (sidebar.querySelector('[data-thread-id="c1"]') !== null) throw new Error('not removed');
  });
  expect(tab(sidebar, 'Highlights')).toHaveTextContent('Highlights (0)');
  expect(tab(sidebar, 'Highlights')).toHaveAttribute('aria-pressed', 'true');
  expect(sidebar.textContent).toContain('Nothing to show.');

  // Once the reader moves off it, an empty kind has no tab to come back to.
  fireEvent.click(tab(sidebar, 'All'));
  expect(labels()).toEqual(['All (1)', 'Comments (1)']);
});

// Scoped to the container: earlier renders are still in the document, so a
// document-wide query would find another test's mark.
function markById(root: HTMLElement, id: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`mark[data-cm-id="${id}"]`);
  if (el === null) throw new Error(`no mark for ${id}`);
  return el;
}

// A mark click reaches the sidebar through App's own listener on the article,
// so the scroll can land a tick after fireEvent returns — pinning the count
// synchronously is what made this flake on CI. Wait for the first scroll, then
// the count is still worth asserting: a spurious second one would have to
// arrive inside the same wait.
async function scrollSettled(): Promise<void> {
  await waitForSettled(() => {
    if (scrolled.length === 0) throw new Error('not scrolled yet');
  });
  expect(scrolled).toHaveLength(1);
}

async function renderMixed(): Promise<HTMLElement> {
  h.state.content = MIXED;
  const { container } = render(<App />);
  return waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.markdown-body');
    if (el?.textContent.includes('commented') !== true) throw new Error('not rendered yet');
    // A mark scrolls to the thread the sidebar registered, so the aside has to
    // have painted too — waiting on the body alone races it.
    if (container.querySelector('.comment-sidebar [data-thread-id]') === null) {
      throw new Error('sidebar not rendered yet');
    }
    return container;
  });
}

test('a note stays out of the body and its mark scrolls to the sidebar thread', async () => {
  const container = await renderMixed();
  const article = container.querySelector<HTMLElement>('.markdown-body');

  expect(article?.textContent).not.toContain('note here');
  const marked = markById(container, 'c1');
  expect(marked).toHaveTextContent('commented');

  fireEvent.click(marked);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-thread-id', 'c1');
});

test('a mark whose thread the filter hides still scrolls to it', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Suggestions'));
  expect(sidebar.querySelectorAll('.thread')).toHaveLength(0);

  fireEvent.click(markById(container, 'c1'));

  await waitForSettled(() => {
    if (scrolled.length === 0) throw new Error('not scrolled yet');
  });
  expect(scrolled[scrolled.length - 1]).toHaveAttribute('data-thread-id', 'c1');
});

test('clicking a mark twice scrolls twice', async () => {
  const container = await renderMixed();
  const marked = markById(container, 'c2');

  fireEvent.click(marked);
  fireEvent.click(marked);

  expect(scrolled).toHaveLength(2);
  expect(scrolled[1]).toHaveAttribute('data-thread-id', 'c2');
});

test('a selected thread does not hold the filter tabs down', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(markById(container, 'c1'));
  await scrollSettled();

  fireEvent.click(tab(sidebar, 'Suggestions'));

  expect(tab(sidebar, 'Suggestions')).toHaveAttribute('aria-pressed', 'true');
  expect(sidebar.querySelectorAll('.thread')).toHaveLength(0);
  // Filtering is not a selection: it must not drag the view back to the mark
  // clicked before it.
  expect(scrolled).toHaveLength(1);
});

test('a mark the filter already shows scrolls without widening the filter', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Comments'));

  fireEvent.click(markById(container, 'c1'));

  await scrollSettled();
  expect(scrolled[0]).toHaveAttribute('data-thread-id', 'c1');
  expect(tab(sidebar, 'Comments')).toHaveAttribute('aria-pressed', 'true');
});

test('a suggestion mark widens a filter that hides suggestions', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Comments'));

  fireEvent.click(markById(container, 's1'));

  await scrollSettled();
  expect(scrolled[0]).toHaveAttribute('data-thread-id', 's1');
  expect(tab(sidebar, 'All')).toHaveAttribute('aria-pressed', 'true');
});

test('a widened filter stays widened for the mark clicked after it', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Comments'));
  fireEvent.click(markById(container, 'c2'));
  expect(tab(sidebar, 'All')).toHaveAttribute('aria-pressed', 'true');

  // c1 is listed under Comments, so nothing here needs widening — but the
  // widening c2 won is the user's view now, and this click must not undo it.
  fireEvent.click(markById(container, 'c1'));

  expect(tab(sidebar, 'All')).toHaveAttribute('aria-pressed', 'true');
  expect(sidebar.querySelector('.thread.highlight')).not.toBeNull();
});

test('re-pressing the tab narrows again after a mark widened it', async () => {
  const container = await renderMixed();
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Comments'));
  fireEvent.click(markById(container, 'c2'));
  expect(sidebar.querySelector('.thread.highlight')).not.toBeNull();

  fireEvent.click(tab(sidebar, 'Comments'));

  expect(tab(sidebar, 'Comments')).toHaveAttribute('aria-pressed', 'true');
  expect(sidebar.querySelector('.thread.highlight')).toBeNull();
});

// The whole point of taking a note out of the body: its text has to be legible
// somewhere. An agent writing plain CriticMarkup leaves no endmatter behind.
test('a note an agent wrote without endmatter is still readable in the sidebar', async () => {
  h.state.content = 'A {==commented==}{>>note here<<}{#c1} line.\n';
  const { container } = render(<App />);
  const sidebar = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar');
    if (el?.textContent.includes('note here') !== true) throw new Error('not listed yet');
    return el;
  });

  expect(container.querySelector('.markdown-body')?.textContent).not.toContain('note here');
  expect(sidebar.textContent).toContain('note here');
  fireEvent.click(markById(container, 'c1'));
  await scrollSettled();
  expect(scrolled[0]).toHaveAttribute('data-thread-id', 'c1');
});

test('clicking a mark with no sidebar entry is a safe no-op', async () => {
  // A mark carrying a reply's id: replies are rendered inside their parent
  // thread, so no row of the sidebar answers to c2 on its own.
  h.state.content = [
    'A {==commented==}{>>note<<}{#c1} and a {==stray==}{#c2} line.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: AI',
    '    at: 2026-07-23T00:00:00.000Z',
    '    body: note',
    '  c2:',
    '    by: AI',
    '    at: 2026-07-23T00:00:00.000Z',
    '    re: c1',
    '    body: a reply',
    '',
  ].join('\n');
  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('mark[data-cm-id="c2"]') === null)
      throw new Error('not rendered yet');
  });
  const sidebar = container.querySelector<HTMLElement>('.comment-sidebar');
  if (sidebar === null) throw new Error('sidebar not rendered');
  fireEvent.click(tab(sidebar, 'Comments'));

  fireEvent.click(markById(container, 'c2'));

  expect(scrolled).toHaveLength(0);
  expect(tab(sidebar, 'Comments')).toHaveAttribute('aria-pressed', 'true');
});

test('commenting inside a code block marks the whole fence', async () => {
  h.state.content = 'intro\n\n```js\nconst a = 1;\n```\n\nafter\n';
  const { container } = render(<App />);

  const code = await waitForSettled(() => {
    const el = container.querySelector('pre[data-src-block] code')?.firstChild;
    if (el == null) throw new Error('not rendered yet');
    return el;
  });

  // A partial selection inside the block: it has to widen to the whole fence, since CriticMarkup
  // written between the fences would be code rather than a mark.
  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(code, 6);
  r.setEnd(code, 9);
  sel.addRange(r);
  await releaseSelection();

  await writeComment(container, 'looks wrong');

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(h.state.puts[0]?.content).toContain(
    'intro\n\n{==\n```js\nconst a = 1;\n```\n==}{>>looks wrong<<}{#c1}\n\nafter\n',
  );
});

test('a marked code block renders inside its mark and reaches the sidebar', async () => {
  h.state.content = [
    '{==',
    '```js',
    'const a = 1;',
    '```',
    '==}{>>looks wrong<<}{#c1}',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: AI',
    '    at: 2026-07-23T00:00:00.000Z',
    '    body: looks wrong',
    '',
  ].join('\n');
  const { container } = render(<App />);

  const mark = await waitForSettled(() => {
    const el = container.querySelector('mark[data-cm-id="c1"]');
    if (el === null) throw new Error('not rendered yet');
    return el;
  });

  expect(mark.querySelector('pre code')?.textContent).toBe('const a = 1;\n');
  expect(container.querySelector('.markdown-body')?.querySelector('p:empty')).toBeNull();
  expect(container.querySelector('.comment-sidebar')?.textContent).toContain('looks wrong');

  fireEvent.click(mark);
  expect(scrolled[0]).toHaveAttribute('data-thread-id', 'c1');
});

test('a code block the delimiters have no line for refuses instead of going silent', async () => {
  h.state.content = 'intro\n\n    indented code\n';
  const { container } = render(<App />);

  const code = await waitForSettled(() => {
    const el = container.querySelector('pre code')?.firstChild;
    if (el == null) throw new Error('not rendered yet');
    return el;
  });
  expect(container.querySelector('pre')).not.toHaveAttribute('data-src-block');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(code, 0);
  r.setEnd(code, 8);
  sel.addRange(r);
  await releaseSelection();

  const hint = await waitForSettled(() => {
    const el = container.querySelector('.selection-popover .selection-hint');
    if (el === null) throw new Error('no hint');
    return el;
  });
  expect(hint.textContent).toBe('This range cannot be selected');
  expect(container.querySelector('.selection-popover button')).toBeNull();
});

test('a block highlight is listed in the sidebar with its code as the label', async () => {
  h.state.content = ['{==', '```js', 'const a = 1;', '```', '==}{#c1}', ''].join('\n');
  const { container } = render(<App />);

  const sidebar = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar');
    if (el?.querySelector('[data-thread-id="c1"]') == null) throw new Error('not listed yet');
    return el;
  });

  // The label is the mark's inner text — for a block that is the fence itself, newlines and all.
  expect(sidebar.querySelector('[data-thread-id="c1"]')?.textContent).toContain('const a = 1;');
  expect(tab(sidebar, 'Highlights').textContent).toBe('Highlights (1)');
});

test('a selection with nothing to anchor to refuses instead of going silent', async () => {
  // A note rendered as a bare 💬 marker: no source offsets, so nothing to anchor a mark to.
  h.state.content = 'A {>>memo<<}{#c1} line.\n';
  const { container } = render(<App />);

  const marker = await waitForSettled(() => {
    const el = container.querySelector('mark[data-cm-id="c1"]')?.firstChild;
    if (el == null) throw new Error('not rendered yet');
    return el;
  });

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(marker, 0);
  r.setEnd(marker, 1);
  sel.addRange(r);
  await releaseSelection();

  const hint = await waitForSettled(() => {
    const el = container.querySelector('.selection-popover .selection-hint');
    if (el === null) throw new Error('no hint');
    return el;
  });
  expect(hint.textContent).toBe('This range cannot be selected');
});

// --- copying a comment ---------------------------------------------------
// The labels are role="button" divs, not <button>s, so their text can be
// selected; the price is that a drag ending inside one still fires a click.

const ONE_COMMENT = [
  'Some {==target text==}{>>note<<}{#c1} here.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: user',
  '    at: 2026-06-30T00:00:00.000Z',
  '    resolved: false',
  '',
].join('\n');

test('the Comments toggle counts open threads, not replies or resolved ones', async () => {
  h.state.content = [
    'A {==one==}{>>first<<}{#c1} and {==two==}{>>second<<}{#c2}.',
    '',
    '---',
    'comments:',
    '  c1:',
    '    by: user',
    '    at: 2026-06-30T00:00:00.000Z',
    '    resolved: false',
    '  c2:',
    '    by: user',
    '    at: 2026-06-30T00:01:00.000Z',
    '    resolved: true',
    '  c3:',
    '    by: AI',
    '    at: 2026-06-30T00:02:00.000Z',
    '    re: c1',
    '    body: a reply',
    'suggestions:',
    '  s1:',
    '    by: AI',
    '    at: 2026-06-30T00:03:00.000Z',
    '    resolved: false',
    '  s2:',
    '    by: AI',
    '    at: 2026-06-30T00:04:00.000Z',
    '    resolved: true',
    '',
  ].join('\n');
  const { container, getByRole } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('mark[data-cm-id="c1"]') === null) throw new Error('not yet');
  });
  const toggle = getByRole('button', { name: 'Comments' });
  // c1 and the suggestion s1: c2 and s2 are resolved, c3 is a reply in c1's thread.
  expect(toggle).toHaveTextContent('2');
  expect(toggle).toHaveAttribute('title', 'Comments: 2 open');
});

/**
 * jsdom does not know `:popover-open` (the app treats that as "no panel open"), so a test that
 * needs a header panel open answers that one selector itself.
 */
function pretendHeaderPanelOpen(): () => void {
  const spy = vi
    .spyOn(document, 'querySelector')
    .mockImplementation((selector: string): Element | null =>
      selector === '.header-panel:popover-open'
        ? document.body
        : document.documentElement.querySelector(selector),
    );
  return () => {
    spy.mockRestore();
  };
}

test('Esc with a header panel open leaves the drawer for the next press', async () => {
  window.innerWidth = 700;
  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  fireEvent.click(btn(container, 'Comments'));
  const layout = container.querySelector('.layout');
  expect(layout).toHaveClass('comments-open');

  const closePanel = pretendHeaderPanelOpen();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(layout).toHaveClass('comments-open');

  closePanel();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(layout).not.toHaveClass('comments-open');
});

test('a scrim click that dismisses a header panel does not also close the drawer', async () => {
  window.innerWidth = 700;
  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('.app-path')?.textContent !== 'doc.md') {
      throw new Error('header not rendered yet');
    }
  });
  fireEvent.click(btn(container, 'Comments'));
  const layout = container.querySelector('.layout');
  const scrim = container.querySelector('.scrim');
  if (scrim === null) throw new Error('no scrim');

  const closePanel = pretendHeaderPanelOpen();
  fireEvent.pointerDown(scrim);
  fireEvent.click(scrim);
  expect(layout).toHaveClass('comments-open');

  closePanel();
  fireEvent.pointerDown(scrim);
  fireEvent.click(scrim);
  expect(layout).not.toHaveClass('comments-open');
});

function standingSelection(text: string): void {
  vi.spyOn(window, 'getSelection').mockReturnValue({
    isCollapsed: false,
    toString: () => text,
  } as unknown as Selection);
}

test('a drag that selects a sidebar comment leaves the document where it is', async () => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  standingSelection('target');
  fireEvent.click(label);

  expect(scrolled).toHaveLength(0);
});

test('a drag that selects marked body text leaves the sidebar where it is', async () => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const mark = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('mark[data-cm-id="c1"]');
    if (el === null) throw new Error('not rendered yet');
    return el;
  });

  standingSelection('target');
  fireEvent.click(mark);

  expect(scrolled).toHaveLength(0);
});

test('a click with only whitespace selected still opens the thread', async () => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  // A range left over the padding between rows selects nothing a user could
  // copy, and must not stand in the way of the click.
  standingSelection('   ');
  fireEvent.click(label);

  expect(scrolled).toHaveLength(1);
});

test('selecting a comment in the sidebar offers no mark toolbar', async () => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el?.firstChild == null) throw new Error('sidebar not rendered yet');
    return el;
  });

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.selectNodeContents(label);
  sel.addRange(r);
  await releaseSelection();

  expect(container.querySelector('.selection-popover')).toBeNull();
});

test.each([
  ['Enter', { key: 'Enter' }],
  ['Space', { key: ' ' }],
])('a sidebar comment answers %s from the keyboard', async (_name, event) => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  expect(label).toHaveAttribute('tabindex', '0');
  fireEvent.keyDown(label, event);

  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toHaveAttribute('data-cm-id', 'c1');
});

test('a held key scrolls once, not once per repeat', async () => {
  h.state.content = ONE_COMMENT;
  const { container } = render(<App />);
  const label = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar .comment');
    if (el === null) throw new Error('sidebar not rendered yet');
    return el;
  });

  fireEvent.keyDown(label, { key: 'Enter' });
  fireEvent.keyDown(label, { key: 'Enter', repeat: true });
  fireEvent.keyDown(label, { key: 'Enter', repeat: true });

  expect(scrolled).toHaveLength(1);
});

test('a long highlight is listed in full, so the whole quote can be copied', async () => {
  const quote = 'x'.repeat(200);
  const sidebar = await renderSidebar(`A {==${quote}==}{#c1} line.\n`);

  const label = sidebar.querySelector<HTMLElement>('.comment');
  expect(label?.textContent).toContain(quote);
  // The bound on a quote this long is now the scroll box the stylesheet gives
  // a highlight thread, so the class that rule hangs on is part of the deal.
  expect(label?.closest('.thread')).toHaveClass('highlight');
});

const THREAD = [
  'Some {==target==}{>>first note<<}{#c1} here.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: user',
  '    at: 2026-07-23T00:00:00.000Z',
  '    resolved: false',
  '  c2:',
  '    by: AI',
  '    at: 2026-07-23T00:01:00.000Z',
  '    re: c1',
  '    body: a reply',
  '',
].join('\n');

async function renderThread(): Promise<HTMLElement> {
  h.state.content = THREAD;
  const { container } = render(<App />);
  return waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('[data-thread-id="c1"]');
    if (el === null) throw new Error('thread not rendered yet');
    return el;
  });
}

// A reply's Edit and the thread's own are both icon-only now, so each is reached by the name it
// carries rather than by where it sits.
function editButton(thread: HTMLElement, where: 'thread' | 'reply'): HTMLElement {
  return within(thread).getByRole('button', {
    name: where === 'thread' ? 'Edit comment' : 'Edit reply',
  });
}

// The reply field is closed until the thread's Reply action opens it, so every reply test starts
// here rather than reaching for a box that is now only drawn on demand.
function openReply(thread: HTMLElement): HTMLTextAreaElement {
  fireEvent.click(within(thread).getByRole('button', { name: 'Reply' }));
  return within(thread).getByPlaceholderText<HTMLTextAreaElement>('Reply…');
}

async function lastPut(): Promise<string> {
  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  return h.state.puts[h.state.puts.length - 1]?.content ?? '';
}

test('a reply is written in a textarea that Enter sends', async () => {
  const thread = await renderThread();
  const box = openReply(thread);

  expect(box.tagName).toBe('TEXTAREA');
  fireEvent.change(box, { target: { value: 'answer' } });
  fireEvent.keyDown(box, { key: 'Enter' });

  expect(await lastPut()).toContain('body: answer');
});

test('Shift+Enter in a reply does not send', async () => {
  const thread = await renderThread();
  const box = openReply(thread);
  fireEvent.change(box, { target: { value: 'still typing' } });

  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });

  expect(h.state.puts).toHaveLength(0);
  expect(box).toHaveValue('still typing');
});

test('an Enter that closes an IME conversion does not send', async () => {
  const thread = await renderThread();
  const box = openReply(thread);
  fireEvent.change(box, { target: { value: '変換中' } });

  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });

  expect(h.state.puts).toHaveLength(0);
  expect(box).toHaveValue('変換中');
});

// Safari ends an IME composition before the confirming keydown and delivers it with
// `isComposing` already false, leaving keyCode 229 as the only sign it is not a send.
test("Safari's IME Enter, marked only by keyCode 229, does not send", async () => {
  const thread = await renderThread();
  const box = openReply(thread);
  fireEvent.change(box, { target: { value: '変換中' } });

  fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });

  expect(h.state.puts).toHaveLength(0);
  expect(box).toHaveValue('変換中');
});

// A note in the prose cannot hold a line break, so its editor sends on Enter
// whether or not Shift is down.
test('Shift+Enter saves a comment whose note lives in the body', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'thread'));
  const box = within(thread).getByDisplayValue('first note');

  fireEvent.change(box, { target: { value: 'shifted note' } });
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });

  expect(await lastPut()).toContain('{>>shifted note<<}{#c1}');
});

test('a line break pasted into a body note is refused by name', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'thread'));
  const box = within(thread).getByDisplayValue('first note');

  fireEvent.change(box, { target: { value: 'one\ntwo' } });
  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  await waitForSettled(() => {
    if (alertSpy.mock.calls.length === 0) throw new Error('no alert yet');
  });
  expect(alertSpy).toHaveBeenCalledWith('A comment inside the body cannot contain a line break.');
  expect(h.state.puts).toHaveLength(0);
});

test('a refused save keeps the text in the editor', async () => {
  const thread = await renderThread();
  h.state.putStatus = 500;
  fireEvent.click(editButton(thread, 'thread'));
  const box = within(thread).getByDisplayValue('first note');
  fireEvent.change(box, { target: { value: 'a long note nobody wants to retype' } });

  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  await waitForSettled(() => {
    if (alertSpy.mock.calls.length === 0) throw new Error('no alert yet');
  });
  expect(
    within(thread).getByDisplayValue('a long note nobody wants to retype'),
  ).toBeInTheDocument();
});

test("a comment's Edit sits beside its words, not in the row at the card's foot", async () => {
  const thread = await renderThread();
  const edit = editButton(thread, 'thread');

  expect(edit.closest('.comment-line')).not.toBeNull();
  expect(edit.closest('.thread-actions')).toBeNull();
});

test('a note-free highlight offers nothing to edit', async () => {
  h.state.content = 'Some {==target==}{#c1} here.\n';
  const { container } = render(<App />);
  const thread = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('[data-thread-id="c1"]');
    if (el === null) throw new Error('thread not rendered yet');
    return el;
  });

  expect(within(thread).queryAllByRole('button', { name: 'Edit comment' })).toHaveLength(0);
});

test('closing an untouched reply editor saves nothing and says nothing', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'reply'));

  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  expect(h.state.puts).toHaveLength(0);
  expect(alertSpy).not.toHaveBeenCalled();
});

test('an empty reply box opens focused, with a send that cannot be pressed', async () => {
  const thread = await renderThread();
  const box = openReply(thread);

  // Opening the field is the writer's move, so the caret lands there and the send is drawn —
  // disabled until there is something to send.
  expect(box).toHaveFocus();
  expect(within(thread).getByRole('button', { name: 'Send' })).toBeDisabled();

  // Left with nothing typed, the accent square goes away again: it is for the field the writer
  // is in, not one they merely opened.
  fireEvent.focusOut(box);
  expect(within(thread).queryByRole('button', { name: 'Send' })).toBeNull();
});

test('editing a comment rewrites its note and leaves the mark and its author alone', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'thread'));

  const box = within(thread).getByDisplayValue('first note');
  fireEvent.change(box, { target: { value: 'second note' } });
  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  const written = await lastPut();
  expect(written).toContain('{==target==}{>>second note<<}{#c1}');
  expect(written).toContain('at: 2026-07-23T00:00:00.000Z');
});

test('editing a reply rewrites only its body', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'reply'));

  const box = within(thread).getByDisplayValue('a reply');
  fireEvent.change(box, { target: { value: 'a better reply' } });
  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  const written = await lastPut();
  expect(written).toContain('body: a better reply');
  expect(written).toContain('{>>first note<<}{#c1}');
});

test('closing an editor without a change saves nothing and says nothing', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'thread'));

  fireEvent.click(within(thread).getByRole('button', { name: 'Save' }));

  expect(h.state.puts).toHaveLength(0);
  expect(alertSpy).not.toHaveBeenCalled();
  expect(within(thread).queryByDisplayValue('first note')).toBeNull();
});

test('Escape closes an editor and keeps the note as it was', async () => {
  const thread = await renderThread();
  fireEvent.click(editButton(thread, 'thread'));
  const box = within(thread).getByDisplayValue('first note');

  fireEvent.change(box, { target: { value: 'discarded' } });
  fireEvent.keyDown(box, { key: 'Escape' });

  expect(h.state.puts).toHaveLength(0);
  expect(thread.textContent).toContain('first note');
});

// The regression channel for the bug this badge exists for: a mark that never formed
// leaves its delimiters in the body, which used to be the app's only tell.
// A backslash escape makes the text node shorter than its source span, so splitText refuses
// to cut and the delimiters stay visible (rehypeCriticMarkup.ts).
const LEAKY = 'a \\* b {==sel==}{#c1} c\n';
const CLEAN = 'a {==sel==}{>>note<<}{#c1} b\n';

test('a document that renders cleanly shows no leak badge', async () => {
  h.state.content = CLEAN;
  const { container } = render(<App />);

  await waitForSettled(() => {
    expect(container.querySelector('mark[data-cm-id="c1"]')).not.toBeNull();
  });

  expect(within(container).getByRole('status').textContent).toBe('');
});

test('a mark the plugin could not build is reported in the header', async () => {
  h.state.content = LEAKY;
  const { container } = render(<App />);

  const badge = await within(container).findByRole('status');
  await waitForSettled(() => {
    expect(badge.textContent).toMatch(/CriticMarkup left as text in 2 places/);
  });
  expect(badge.title).toContain('{==');
});

test('the badge goes away once the document renders cleanly', async () => {
  h.state.content = LEAKY;
  const { container } = render(<App />);
  const badge = await within(container).findByRole('status');
  await waitForSettled(() => {
    expect(badge.textContent).toMatch(/CriticMarkup left as text in 2 places/);
  });

  h.state.content = CLEAN;
  for (const notify of h.state.listeners) notify();

  // Both in one waitFor: the new body commits a tick before the effect that rescans it,
  // so asserting the badge outside the poll races that gap.
  await waitForSettled(() => {
    expect(container.querySelector('mark[data-cm-note]')).not.toBeNull();
    expect(badge.textContent).toBe('');
  });
});

const HEADED_DOC = [
  '# Guide',
  '',
  'Intro.',
  '',
  '## Install',
  '',
  'Steps.',
  '',
  '## Usage',
  '',
  'How.',
  '',
].join('\n');

async function renderToc(content: string): Promise<{ nav: HTMLElement; container: HTMLElement }> {
  h.state.content = content;
  const { container } = render(<App />);
  // The observer is created in the passive effect of the commit the sidebar renders in, so the
  // sidebar on screen is not yet evidence of it — and the tests below read `observers` straight
  // away.
  const nav = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.toc-sidebar');
    if (el === null) throw new Error('no table of contents');
    if (observers.length === 0) throw new Error('no scroll-spy observer');
    return el;
  });
  return { nav, container };
}

/** Hand the scroll-spy the records a real scroll would have produced. */
function intersect(headings: Element[], intersecting: Element[]): void {
  const observer = observers.at(-1);
  if (observer === undefined) throw new Error('no observer was constructed');
  // The callback sets state from outside React's own event path, so the render it schedules only
  // lands inside act().
  act(() => {
    observer.callback(
      headings.map((target) => ({ target, isIntersecting: intersecting.includes(target) })),
    );
  });
}

test('the table of contents lists every heading with its level', async () => {
  const { nav } = await renderToc(HEADED_DOC);

  const items = [...nav.querySelectorAll<HTMLElement>('.toc-item')];
  expect(items.map((el) => el.textContent)).toEqual(['Guide', 'Install', 'Usage']);
  expect(items.map((el) => el.style.getPropertyValue('--toc-level'))).toEqual(['1', '2', '2']);
});

const FRONTMATTER_DOC = '---\ncreated: 2026-11-25\n---\n\n# Title\n\nBody text.\n';

test('frontmatter gets no table-of-contents entry', async () => {
  const { nav } = await renderToc(FRONTMATTER_DOC);

  expect([...nav.querySelectorAll('.toc-item')].map((el) => el.textContent)).toEqual(['Title']);
});

test('commenting in a document with frontmatter leaves the frontmatter as written', async () => {
  h.state.content = FRONTMATTER_DOC;
  const { container } = render(<App />);

  const run = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('p [data-src-start]');
    if (el?.firstChild == null) throw new Error('not rendered yet');
    return el.firstChild;
  });
  expect(container.querySelector('.frontmatter pre')?.textContent).toBe('created: 2026-11-25');

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(run, 0);
  r.setEnd(run, 4); // "Body"
  sel.addRange(r);
  await releaseSelection();
  await writeComment(container, 'note');

  await waitForSettled(() => {
    if (h.state.puts.length === 0) throw new Error('no PUT captured');
  });
  expect(h.state.puts[0]?.content).toMatch(
    /^---\ncreated: 2026-11-25\n---\n\n# Title\n\n\{==Body==\}\{>>note<<\}\{#c1\} text\.\n/,
  );
});

test('a selection inside the frontmatter opens no popover, not even a refusal', async () => {
  h.state.content = FRONTMATTER_DOC;
  const { container } = render(<App />);

  const text = await waitForSettled(() => {
    const el = container.querySelector('.frontmatter pre')?.firstChild;
    if (el == null) throw new Error('not rendered yet');
    return el;
  });

  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(text, 0);
  r.setEnd(text, 7); // "created"
  sel.addRange(r);
  await releaseSelection();
  await flushEffects();

  expect(container.querySelector('.selection-popover')).toBeNull();
  expect(container.querySelector('.selection-hint')).toBeNull();
});

test('clicking a table-of-contents entry scrolls to that heading', async () => {
  const { nav } = await renderToc(HEADED_DOC);

  fireEvent.click(within(nav).getByRole('button', { name: 'Usage' }));

  // at(-1), not [0]: the sidebar also scrolls its own active row, and which of the two lands
  // first is not what this test is about.
  expect(scrolled.at(-1)?.tagName).toBe('H2');
  expect(scrolled.at(-1)?.textContent).toBe('Usage');
});

test('two headings of the same text each scroll to their own heading', async () => {
  // The reason ids come from source offsets: a slug would make these two collide, and the second
  // entry would scroll to the first heading.
  const { nav, container } = await renderToc(
    ['## Notes', '', 'a', '', '## Notes', '', 'b', ''].join('\n'),
  );

  const [, second] = within(nav).getAllByRole('button', { name: 'Notes' });
  if (second === undefined) throw new Error('expected two outline entries');
  fireEvent.click(second);

  const headings = [...container.querySelectorAll('.markdown-body h2')];
  expect(scrolled.at(-1)).toBe(headings[1]);
});

test('a commented heading keeps its text in the outline, without the note marker', async () => {
  // The label has to be what the reader sees: the mark's delimiters are gone by the time the
  // heading is in the DOM, and the 💬 standing in for the note belongs to the body, not here.
  const { nav } = await renderToc(
    [
      '# Guide',
      '',
      '## {==Install==}{>>note<<}{#c1}',
      '',
      'Steps.',
      '',
      '---',
      'comments:',
      '  c1:',
      '    by: user',
      '    at: 2026-06-30T00:00:00.000Z',
      '    resolved: false',
      '',
    ].join('\n'),
  );

  expect([...nav.querySelectorAll('.toc-item')].map((el) => el.textContent)).toEqual([
    'Guide',
    'Install',
  ]);
});

test('the Contents button hides and restores the table of contents', async () => {
  const { container } = await renderToc(HEADED_DOC);
  const toggle = within(container).getByRole('button', { name: 'Contents' });
  const layout = container.querySelector('.layout');
  expect(layout?.classList.contains('toc-open')).toBe(true);

  // Hiding drops the toc-open flag (the CSS then hides the column with display:none) but keeps the
  // element mounted, so restoring it needs no remount.
  fireEvent.click(toggle);
  expect(layout?.classList.contains('toc-open')).toBe(false);
  expect(container.querySelector('.toc-sidebar')).not.toBeNull();

  fireEvent.click(toggle);
  expect(layout?.classList.contains('toc-open')).toBe(true);
});

test('the outline watches the article, not the window', async () => {
  // The document scrolls inside <article>, so a window-rooted observer would never fire.
  const { container } = await renderToc(HEADED_DOC);
  const observer = observers.at(-1);

  expect(observer?.options.root).toBe(container.querySelector('article'));
  expect(observer?.targets.map((el) => el.textContent)).toEqual(['Guide', 'Install', 'Usage']);
});

test('the outline highlights the heading the reader is under', async () => {
  const { nav, container } = await renderToc(HEADED_DOC);
  const headings = [...container.querySelectorAll('.markdown-body h1, .markdown-body h2')];
  const usage = headings[2];
  if (usage === undefined) throw new Error('setup: heading missing');

  intersect(headings, [usage]);

  const active = within(nav).getByRole('button', { name: 'Usage' });
  expect(active).toHaveClass('active');
  expect(active).toHaveAttribute('aria-current', 'location');
  expect(nav.querySelectorAll('.toc-item.active')).toHaveLength(1);
});

test('with two headings in the zone the higher one wins', async () => {
  // Records arrive in no particular order, so the rule has to read document order off the
  // outline rather than off the batch.
  const { nav, container } = await renderToc(HEADED_DOC);
  const headings = [...container.querySelectorAll('.markdown-body h1, .markdown-body h2')];
  const [, install, usage] = headings;
  if (install === undefined || usage === undefined) throw new Error('setup: headings missing');

  intersect([usage, install], [usage, install]);

  expect(within(nav).getByRole('button', { name: 'Install' })).toHaveClass('active');
  expect(within(nav).getByRole('button', { name: 'Usage' })).not.toHaveClass('active');
});

test('reading past a heading keeps its row lit', async () => {
  // Deep inside a long section nothing is in the zone. Clearing the highlight there would take
  // the answer away exactly when the reader is looking for it.
  const { nav, container } = await renderToc(HEADED_DOC);
  const headings = [...container.querySelectorAll('.markdown-body h1, .markdown-body h2')];
  const install = headings[1];
  if (install === undefined) throw new Error('setup: heading missing');

  intersect(headings, [install]);
  intersect(headings, []);

  expect(within(nav).getByRole('button', { name: 'Install' })).toHaveClass('active');
});

test('a heading the outline cannot list never takes the highlight', async () => {
  // A heading commented end to end renders as the bare marker, so it has no row. Letting it win
  // would light nothing at all — worse than the stale-but-real answer it displaced.
  const { nav, container } = await renderToc(
    [
      '# Guide',
      '',
      '## {>>note<<}{#c1}',
      '',
      'Body.',
      '',
      '---',
      'comments:',
      '  c1:',
      '    by: user',
      '    at: 2026-06-30T00:00:00.000Z',
      '    resolved: false',
      '',
    ].join('\n'),
  );
  const guide = container.querySelector('.markdown-body h1');
  const marked = container.querySelector('.markdown-body h2');
  if (guide === null || marked === null) throw new Error('setup: headings missing');
  expect(marked.textContent).toBe('💬');

  intersect([guide], [guide]);
  intersect([marked], [marked]);

  expect(within(nav).getByRole('button', { name: 'Guide' })).toHaveClass('active');
});

test('a document with no headings offers no table of contents and no toggle', async () => {
  h.state.content = 'Just a paragraph, nothing to outline.\n';
  const { container } = render(<App />);

  await waitForSettled(() => {
    if (container.querySelector('.markdown-body p') === null) throw new Error('not rendered');
  });
  expect(container.querySelector('.toc-sidebar')).toBeNull();
  // No toc-open even to offer: with nothing to outline there is no toggle and no column.
  expect(container.querySelector('.layout')?.classList.contains('toc-open')).toBe(false);
  expect(within(container).queryByRole('button', { name: 'Contents' })).toBeNull();
});

test('a first load that fails says so instead of sitting on Loading…', async () => {
  h.state.getFileFails = true;
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const screen = render(<App />);

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Could not load the document');
  expect(screen.queryByText('Loading…')).toBeNull();
  // The message names what went wrong; the console keeps the error itself.
  expect(errors).toHaveBeenCalled();
  errors.mockRestore();
});

test('a refresh that fails leaves the document on screen and says so in the badge', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const screen = render(<App />);
  await screen.findByText(/plain text/);

  h.state.getFileFails = true;
  await act(async () => {
    for (const cb of h.state.listeners) cb();
    await Promise.resolve();
  });

  // Losing a document the reader is looking at is a different failure from never
  // loading one, and the badge is where this app says the screen is behind the file.
  expect(screen.getByText(/plain text/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  await waitFor(() => {
    expect(screen.getByRole('status')).toHaveTextContent('Reload failed');
  });
  errors.mockRestore();
});

test('an endmatter block that will not parse is reported in the header', async () => {
  h.state.content =
    'Body {==x==}{#c1} text.\n\n---\ncomments:\n  c1:\n   by: user\n     at: bad indent\n---\n';
  const screen = render(<App />);
  await screen.findByText(/Body/);

  // The one place the app says the tail of the file did not survive the trip.
  expect(screen.getByRole('status')).toHaveTextContent('Could not read the trailing note block');
});

test('a leak and an unreadable block share the one status region', async () => {
  // An opener with no closer builds no mark, so the delimiter stays in the rendered text.
  h.state.content =
    'Body {==x with no closer.\n\n---\ncomments:\n  c1:\n   by: user\n     at: bad\n---\n';
  const screen = render(<App />);
  await screen.findByText(/Body/);

  // The leak scan reads the committed DOM, so it lands a render after the document does.
  await waitFor(() => {
    expect(screen.getByRole('status')).toHaveTextContent('CriticMarkup');
  });
  const status = screen.getAllByRole('status');
  expect(status).toHaveLength(1);
  expect(status[0]).toHaveTextContent('Could not read the trailing note block');
});

test('saving over an unreadable endmatter block asks first, and cancelling writes nothing', async () => {
  h.state.content =
    'Body {==sel==}{#c1} text.\n\n---\ncomments:\n  c1:\n   by: user\n     at: bad\n---\n';
  const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => false);
  const screen = render(<App />);
  const thread = await screen.findByRole('button', { name: /🖍/ });

  fireEvent.click(
    within(thread.closest('.thread') ?? thread).getByRole('button', { name: 'Remove' }),
  );

  expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('trailing note block'));
  expect(h.state.puts).toEqual([]);
  confirmSpy.mockRestore();
});

test('a comment id an agent listed under suggestions draws no Accept button', async () => {
  h.state.content =
    'Body {>>note<<}{#c1} text.\n\n---\ncomments:\n  c1:\n    by: user\n    at: t\nsuggestions:\n  c1:\n    by: user\n    at: t\n';
  const screen = render(<App />);
  await screen.findByText(/Body/);

  // applySuggestion declines it, so the only thing the button could do is apologise.
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  // Still reachable as an ordinary comment thread.
  expect(screen.getByText(/note/)).toBeInTheDocument();
});

test('a refresh that succeeds clears the badge a failed one left', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const screen = render(<App />);
  await screen.findByText(/plain text/);

  h.state.getFileFails = true;
  await act(async () => {
    for (const cb of h.state.listeners) cb();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(screen.getByRole('status')).toHaveTextContent('Reload failed');
  });

  h.state.getFileFails = false;
  await act(async () => {
    for (const cb of h.state.listeners) cb();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(screen.getByRole('status')).not.toHaveTextContent('Reload failed');
  });
  errors.mockRestore();
});

test('a mixed-ending document says which lines a save would rewrite, and asks first', async () => {
  // An agent writing LF into a file a human saved as CRLF is the ordinary case here, and
  // the losing lines change shape on the next save whichever way the file leans.
  h.state.content =
    'Title\r\nagent added this\r\nBody {>>note<<}{#c1} text.\r\n\r\n---\r\ncomments:\r\n  c1:\r\n    by: user\r\n    at: t\r\n---\r\n'.replace(
      'agent added this\r\n',
      'agent added this\n',
    );
  const confirmSpy = vi.spyOn(window, 'confirm').mockImplementation(() => false);
  const screen = render(<App />);
  await screen.findByText(/Body/);

  expect(screen.getByRole('status')).toHaveTextContent('Mixed line endings on 1 line');

  fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));

  expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Mixed line endings'));
  expect(h.state.puts).toEqual([]);
  confirmSpy.mockRestore();
});

// --- Responsive panel toggles (narrow-width UX) -------------------------------
// jsdom evaluates no CSS or media queries, so the breakpoint LAYOUT is verified by hand
// (see the plan). These lock the FLAG behaviour the CSS keys off: which of toc-open /
// comments-open is on, and that the two panels are mutually exclusive.

/** By aria-label when a button has one (the header's icon toggles), else by its text. */
function btn(root: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll('button')).find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === text,
  );
  if (found === undefined) throw new Error(`no button labelled ${text}`);
  return found;
}

async function renderWithHeading(): Promise<HTMLElement> {
  h.state.content = '# Heading\n\nSome body text.\n';
  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('h1') === null) throw new Error('not rendered yet');
  });
  return container;
}

test('at a mid width the toc starts closed but its sidebar stays in the DOM', async () => {
  window.innerWidth = 1024; // jsdom default; a mid width per the plan (761–1100)
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');
  // showToc defaults to false at this width, so no toc-open — but the element is present,
  // hidden by CSS, so it can appear without a remount.
  expect(layout?.classList.contains('toc-open')).toBe(false);
  expect(layout?.classList.contains('comments-open')).toBe(true);
  expect(container.querySelector('.toc-sidebar')).not.toBeNull();
});

test('opening the toc closes the comment panel, and vice versa', async () => {
  window.innerWidth = 1024;
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');

  fireEvent.click(btn(container, 'Contents'));
  expect(layout?.classList.contains('toc-open')).toBe(true);
  expect(layout?.classList.contains('comments-open')).toBe(false);
  expect(btn(container, 'Contents')).toHaveAttribute('aria-pressed', 'true');
  expect(btn(container, 'Comments')).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(btn(container, 'Comments'));
  expect(layout?.classList.contains('comments-open')).toBe(true);
  expect(layout?.classList.contains('toc-open')).toBe(false);
});

test('clicking the scrim closes every open panel', async () => {
  window.innerWidth = 500; // narrow: both start closed
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');
  expect(layout?.classList.contains('comments-open')).toBe(false);

  fireEvent.click(btn(container, 'Comments'));
  expect(layout?.classList.contains('comments-open')).toBe(true);

  const scrim = container.querySelector<HTMLElement>('.scrim');
  if (scrim === null) throw new Error('no scrim');
  fireEvent.click(scrim);
  expect(layout?.classList.contains('comments-open')).toBe(false);
  expect(layout?.classList.contains('toc-open')).toBe(false);
});

test('Escape closes an open drawer', async () => {
  window.innerWidth = 500;
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');

  fireEvent.click(btn(container, 'Contents'));
  expect(layout?.classList.contains('toc-open')).toBe(true);

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(layout?.classList.contains('toc-open')).toBe(false);
});

test('Escape does not collapse the toc column at a wide width', async () => {
  // The toc is a permanent column here, not a drawer; Escape must leave it alone or the outline
  // would vanish with only the Contents toggle to bring it back.
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');
  expect(layout?.classList.contains('toc-open')).toBe(true);

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(layout?.classList.contains('toc-open')).toBe(true);
});

test('the initial open panels match the width band at each breakpoint edge', async () => {
  // The edges the CSS media queries key off (<=760, <=1100). initialPanels must agree with them or
  // a width lands under the wrong number of drawers.
  const cases = [
    { w: 760, toc: false, comments: false },
    { w: 761, toc: false, comments: true },
    { w: 1100, toc: false, comments: true },
    { w: 1101, toc: true, comments: true },
  ];
  for (const c of cases) {
    window.innerWidth = c.w;
    h.state.content = '# Heading\n\nBody.\n';
    const { container } = render(<App />);
    await waitForSettled(() => {
      if (container.querySelector('h1') === null) throw new Error('not rendered yet');
    });
    const layout = container.querySelector('.layout');
    expect({
      w: c.w,
      toc: layout?.classList.contains('toc-open') ?? false,
      comments: layout?.classList.contains('comments-open') ?? false,
    }).toEqual({ w: c.w, toc: c.toc, comments: c.comments });
    cleanup();
  }
});

// --- The comment column folds away at every width; the toc can be resized -----

test('the Comments button folds the comment column away at a wide width too', async () => {
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');
  const toggle = btn(container, 'Comments');

  // At a wide width both panels are columns and start open.
  expect(layout?.classList.contains('comments-open')).toBe(true);
  expect(toggle).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(toggle);
  expect(layout?.classList.contains('comments-open')).toBe(false);
  expect(toggle).toHaveAttribute('aria-pressed', 'false');
  // The panel stays mounted (CSS folds the column with display:none), so restoring needs no
  // remount — the same contract the toc column keeps at this width.
  expect(container.querySelector('.comment-sidebar')).not.toBeNull();

  fireEvent.click(toggle);
  expect(layout?.classList.contains('comments-open')).toBe(true);
});

test('at a wide width the two panels are independent columns, not mutually exclusive', async () => {
  // Mutual exclusion exists so two drawers cannot overlap (<=1100). As columns they coexist, so
  // folding one away must leave the other standing.
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector('.layout');
  expect(layout?.classList.contains('toc-open')).toBe(true);
  expect(layout?.classList.contains('comments-open')).toBe(true);

  fireEvent.click(btn(container, 'Comments'));

  expect(layout?.classList.contains('comments-open')).toBe(false);
  expect(layout?.classList.contains('toc-open')).toBe(true);
});

test('the toc resizer nudges, clamps, and persists the column width', async () => {
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector<HTMLElement>('.layout');
  const handle = container.querySelector<HTMLElement>('.toc-resizer');
  if (layout === null || handle === null) throw new Error('toc resizer not rendered');

  // Default width, and ArrowRight widens the outline (matches dragging its border right).
  expect(layout.style.getPropertyValue('--toc-width')).toBe('240px');
  expect(handle).toHaveAttribute('aria-valuenow', '240');
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(layout.style.getPropertyValue('--toc-width')).toBe('256px');
  expect(handle).toHaveAttribute('aria-valuenow', '256');

  // ArrowRight keeps widening, but never past the 400px ceiling.
  for (let i = 0; i < 30; i++) fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(layout.style.getPropertyValue('--toc-width')).toBe('400px');

  // ArrowLeft narrows, and the width never drops below the 160px floor.
  for (let i = 0; i < 40; i++) fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  expect(layout.style.getPropertyValue('--toc-width')).toBe('160px');

  // The last value is remembered for the next mount.
  expect(h.state.config).toMatchObject({ tocWidth: 160 });
  cleanup();
  const second = render(<App />);
  await waitForSettled(() => {
    if (second.container.querySelector('h1') === null) throw new Error('not rendered yet');
  });
  expect(
    second.container.querySelector<HTMLElement>('.layout')?.style.getPropertyValue('--toc-width'),
  ).toBe('160px');
});

test('dragging the toc resizer sets the width from the pointer and persists on release', async () => {
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector<HTMLElement>('.layout');
  const handle = container.querySelector<HTMLElement>('.toc-resizer');
  if (layout === null || handle === null) throw new Error('toc resizer not rendered');

  // The outline is on the left, so its width is the pointer's distance from the viewport's edge.
  fireEvent.pointerDown(handle);
  fireEvent.pointerMove(window, { clientX: 300 });
  expect(layout.style.getPropertyValue('--toc-width')).toBe('300px');
  // Not persisted mid-drag, only on release.
  expect(h.state.configPuts).toEqual([]);
  fireEvent.pointerUp(window);
  expect(h.state.config).toMatchObject({ tocWidth: 300 });
});

// --- The shared config -------------------------------------------------------
// One config.yml behind every document (see server/config.ts). These lock the load path: the
// values the server answers with decide the starting widths, the gutter and the outline's open
// state, and every control writes a patch back.

test('the config supplies the starting widths, gutter and outline state', async () => {
  window.innerWidth = 1200;
  h.state.config = { tocWidth: 300, commentWidth: 400, lineNumbers: true, showToc: false };
  const container = await renderWithHeading();
  const layout = container.querySelector<HTMLElement>('.layout');

  expect(layout?.style.getPropertyValue('--toc-width')).toBe('300px');
  expect(layout?.style.getPropertyValue('--comment-width')).toBe('400px');
  expect(layout).toHaveClass('line-numbers');
  expect(layout?.classList.contains('toc-open')).toBe(false);
  expect(btn(container, 'Contents')).toHaveAttribute('aria-pressed', 'false');
});

test('a saved open outline is still closed where the width rule says so', async () => {
  h.state.config = { showToc: true };
  // 1101+ is the only range where the outline is a column of its own. Below it the panel floats
  // over the body, and opening it on load would put it on top of the document unasked.
  for (const width of [500, 1024]) {
    window.innerWidth = width;
    const container = await renderWithHeading();
    expect(container.querySelector('.layout')?.classList.contains('toc-open')).toBe(false);
    cleanup();
  }
});

test('closing the outline saves showToc to the shared config', async () => {
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  expect(container.querySelector('.layout')?.classList.contains('toc-open')).toBe(true);

  fireEvent.click(btn(container, 'Contents'));
  expect(h.state.config).toMatchObject({ showToc: false });
});

test('the config is read once, so a later file change does not undo a local edit', async () => {
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const handle = container.querySelector<HTMLElement>('.comment-resizer');
  const layout = container.querySelector<HTMLElement>('.layout');
  if (handle === null || layout === null) throw new Error('resizer not rendered');

  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('304px');

  // Another window wrote the config while this one was open; the document's own change event
  // must not snap this reader's column back to it.
  h.state.config = { commentWidth: 500 };
  await act(async () => {
    for (const cb of h.state.listeners) cb();
    await Promise.resolve();
  });
  expect(layout.style.getPropertyValue('--comment-width')).toBe('304px');
});

test('a config the server cannot answer falls back to the defaults', async () => {
  h.state.configFails = true;
  window.innerWidth = 1200;
  const container = await renderWithHeading();
  const layout = container.querySelector<HTMLElement>('.layout');

  // A missing route (an older server) is not worth an error state — the defaults are a fine view.
  expect(layout?.style.getPropertyValue('--toc-width')).toBe('240px');
  expect(layout?.style.getPropertyValue('--comment-width')).toBe('320px');
  expect(layout?.classList.contains('toc-open')).toBe(true);
  expect(within(container).queryByRole('alert')).toBeNull();
});

// A touch selection never fires mouseup: the popover has to be offered from the pointer event a
// drag ends with, and from a short pause on selectionchange for a selection finished by its
// grab handles. Both are exercised here; the mouse path is the rest of this file.
async function selectFirstRun(container: HTMLElement): Promise<void> {
  await waitForSettled(() => {
    if (container.querySelector('strong') === null) throw new Error('not rendered yet');
  });
  const first = Array.from(container.querySelectorAll<HTMLElement>('[data-src-start]')).find(
    (s) => s.dataset['srcStart'] === '0',
  );
  if (first?.firstChild == null) throw new Error('setup: annotated run missing');
  const sel = window.getSelection();
  if (sel === null) throw new Error('no selection');
  sel.removeAllRanges();
  const r = document.createRange();
  r.setStart(first.firstChild, 0);
  r.setEnd(first.firstChild, 4); // "This"
  sel.addRange(r);
}

test('a selection offers the popover on pointerup, as a touch device sends', async () => {
  const { container } = render(<App />);
  await selectFirstRun(container);

  fireEvent.pointerUp(document);

  const btn2 = await waitForSettled(() => {
    const b = container.querySelector<HTMLButtonElement>('.selection-popover button');
    if (b === null) throw new Error('no comment button');
    return b;
  });
  expect(btn2).toBeInTheDocument();
});

test('a selection settled by its handles offers the popover after a pause', async () => {
  const { container } = render(<App />);
  await selectFirstRun(container);

  // No pointer event at all: only the debounced selectionchange path can answer.
  fireEvent(document, new Event('selectionchange'));

  const btn2 = await waitForSettled(() => {
    const b = container.querySelector<HTMLButtonElement>('.selection-popover button');
    if (b === null) throw new Error('no comment button');
    return b;
  });
  expect(btn2).toBeInTheDocument();
});

// --- The popover writes the comment in place, not in a native prompt ----------

async function selectFirstAndWait(container: HTMLElement): Promise<void> {
  await selectFirstRun(container);
  fireEvent.pointerUp(document);
}

test('💬 Comment opens an inline editor instead of a native prompt', async () => {
  const promptSpy = vi.spyOn(window, 'prompt');
  const { container } = render(<App />);
  await selectFirstAndWait(container);

  const box = await openCommentEditor(container);

  expect(box).toHaveValue('');
  // The prompt's word is gone from the field: the placeholder says what to do, the send button
  // is an icon, and there is no Cancel to pair with it (Escape and a click away are the way out).
  expect(box).toHaveAttribute('placeholder', 'Add a comment…');
  expect(within(container).queryByRole('button', { name: '🖍 Highlight' })).toBeNull();
  expect(within(container).getByRole('button', { name: 'Send comment' })).toBeDisabled();
  expect(within(container).queryByRole('button', { name: 'Cancel' })).toBeNull();
  expect(promptSpy).not.toHaveBeenCalled();
});

test('Enter in the inline editor writes the note', async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);

  await writeComment(container, 'note');

  expect(await lastPut()).toContain('{==This==}{>>note<<}{#c1}');
});

// Safari's out-of-order composition: the confirming Enter arrives with `isComposing`
// already false, so keyCode 229 is the only thing marking it as the IME's.
test("Safari's IME Enter, marked only by keyCode 229, does not send the comment", async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);
  const box = await openCommentEditor(container);

  fireEvent.change(box, { target: { value: '変換中' } });
  fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });

  expect(h.state.puts).toHaveLength(0);
  expect(box).toHaveValue('変換中');
});

test('an Enter that closes an IME conversion does not send the comment', async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);
  const box = await openCommentEditor(container);

  fireEvent.change(box, { target: { value: '変換中' } });
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });

  expect(h.state.puts).toHaveLength(0);
  expect(box).toHaveValue('変換中');
});

test('Escape closes the inline editor without writing', async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);
  const box = await openCommentEditor(container);

  fireEvent.change(box, { target: { value: 'discarded' } });
  fireEvent.keyDown(box, { key: 'Escape' });

  // Back to the two mark buttons, and nothing on disk.
  await waitForSettled(() => {
    if (within(container).queryByRole('button', { name: '🖍 Highlight' }) === null) {
      throw new Error('editor did not close');
    }
  });
  expect(h.state.puts).toHaveLength(0);
});

test('clicking away closes the inline editor without writing', async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);
  const box = await openCommentEditor(container);
  fireEvent.change(box, { target: { value: 'discarded' } });

  // A pointer landing anywhere but the box means the writer has moved on.
  const body = container.querySelector<HTMLElement>('.markdown-body');
  if (body === null) throw new Error('no body');
  fireEvent.mouseUp(body);

  await waitForSettled(() => {
    if (container.querySelector('.selection-popover') !== null) {
      throw new Error('popover still open');
    }
  });
  expect(h.state.puts).toHaveLength(0);
});

test('a save the server refuses keeps the inline editor open with the text', async () => {
  const { container } = render(<App />);
  await selectFirstAndWait(container);
  const box = await openCommentEditor(container);
  h.state.putStatus = 500;

  fireEvent.change(box, { target: { value: 'a note nobody wants to retype' } });
  fireEvent.keyDown(box, { key: 'Enter' });

  await waitForSettled(() => {
    if (alertSpy.mock.calls.length === 0) throw new Error('no alert yet');
  });
  expect(container.querySelector('.selection-popover textarea')).toHaveValue(
    'a note nobody wants to retype',
  );
  h.state.putStatus = 0;
});

// --- The j/k tour walks the threads in body order -----------------------------

const TWO_THREADS = 'Alpha {==one==}{>>first<<}{#c1} and {==two==}{>>second<<}{#c2}.\n';

async function renderThreads(): Promise<HTMLElement> {
  h.state.content = TWO_THREADS;
  const { container } = render(<App />);
  await waitForSettled(() => {
    if (container.querySelector('mark[data-cm-id="c2"]') === null) {
      throw new Error('not rendered yet');
    }
  });
  return container;
}

function selectedThread(container: HTMLElement): string | null {
  return container.querySelector<HTMLElement>('.thread.selected')?.dataset['threadId'] ?? null;
}

// The last element scrolled to that is a body mark. The sidebar scrolls its own row on the same
// move, so scrolled.at(-1) is that row, not the mark — this picks the mark out of the tail.
function lastMarkScroll(): string | undefined {
  for (let i = scrolled.length - 1; i >= 0; i--) {
    const id = scrolled[i]?.getAttribute('data-cm-id');
    if (id !== null && id !== undefined) return id;
  }
  return undefined;
}

test('j and k walk the threads in body order, wrapping at both ends', async () => {
  const container = await renderThreads();

  // j with nothing selected opens the tour at the first thread and scrolls the body to its mark.
  fireEvent.keyDown(window, { key: 'j' });
  await waitForSettled(() => {
    if (selectedThread(container) !== 'c1') throw new Error('j did not select the first thread');
  });
  expect(lastMarkScroll()).toBe('c1');

  // The mark carries the selection too, so a move is visible with the comment panel closed.
  expect(container.querySelector('mark[data-cm-id="c1"]')).toHaveAttribute('data-cm-selected');

  fireEvent.keyDown(window, { key: 'j' });
  await waitForSettled(() => {
    if (selectedThread(container) !== 'c2') throw new Error('j did not advance');
  });
  expect(lastMarkScroll()).toBe('c2');
  expect(container.querySelector('mark[data-cm-id="c1"]')).not.toHaveAttribute('data-cm-selected');

  fireEvent.keyDown(window, { key: 'k' });
  await waitForSettled(() => {
    if (selectedThread(container) !== 'c1') throw new Error('k did not step back');
  });

  // k from the first wraps to the last rather than stopping dead.
  fireEvent.keyDown(window, { key: 'k' });
  await waitForSettled(() => {
    if (selectedThread(container) !== 'c2') throw new Error('k did not wrap');
  });
});

test('j and k leave the key alone while the reader is typing', async () => {
  const container = await renderThreads();
  const thread = container.querySelector<HTMLElement>('[data-thread-id="c1"]');
  if (thread === null) throw new Error('no thread');
  const box = openReply(thread);
  box.focus();

  fireEvent.keyDown(box, { key: 'j' });
  await flushEffects();

  expect(selectedThread(container)).toBeNull();
});

test('a held modifier is the browser\u2019s, not the tour\u2019s', async () => {
  const container = await renderThreads();

  fireEvent.keyDown(window, { key: 'j', metaKey: true });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  await flushEffects();

  expect(selectedThread(container)).toBeNull();
});

// Deciding a suggestion from the body: its mark offers Accept / Reject where the reader is
// looking, instead of only in the sidebar row.
const SUGGESTED = [
  'Say {~~old~>new~~}{#s1} and {==this==}{>>a note<<}{#c1} now.',
  '',
  '---',
  'comments:',
  '  c1:',
  '    by: AI',
  '    at: 2026-07-23T00:00:00.000Z',
  'suggestions:',
  '  s1:',
  '    by: AI',
  '    at: 2026-07-23T00:00:00.000Z',
  '',
].join('\n');

async function renderSuggested(content = SUGGESTED): Promise<HTMLElement> {
  h.state.content = content;
  const { container } = render(<App />);
  await waitForSettled(() => markById(container, 's1'));
  return container;
}

function bubble(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.suggestion-popover');
}

async function openBubble(container: HTMLElement): Promise<HTMLElement> {
  fireEvent.click(markById(container, 's1'));
  return waitForSettled(() => {
    const el = bubble(container);
    if (el === null) throw new Error('no bubble yet');
    return el;
  });
}

test('a suggestion mark offers Accept in the body, and it writes the change', async () => {
  const container = await renderSuggested();
  const el = await openBubble(container);

  fireEvent.click(within(el).getByRole('button', { name: /Accept/ }));
  const written = await lastPut();

  expect(written).toContain('Say new and');
  expect(written).not.toContain('s1');
});

test('Reject in the body restores the old text', async () => {
  const container = await renderSuggested();
  const el = await openBubble(container);

  fireEvent.click(within(el).getByRole('button', { name: /^✕ Reject$/ }));
  const written = await lastPut();

  expect(written).toContain('Say old and');
});

test('a comment mark offers no Accept or Reject', async () => {
  const container = await renderSuggested();
  fireEvent.click(markById(container, 'c1'));
  await flushEffects();
  await flushEffects();

  expect(bubble(container)).toBeNull();
});

test('rejecting with a comment leaves the reason on the restored text and selects it', async () => {
  const container = await renderSuggested();
  const el = await openBubble(container);

  fireEvent.click(within(el).getByRole('button', { name: /Reject with comment/ }));
  const box = await waitForSettled(() => {
    const t = bubble(container)?.querySelector('textarea');
    if (t == null) throw new Error('no editor yet');
    return t;
  });
  fireEvent.change(box, { target: { value: 'keep the old word' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  const written = await lastPut();

  expect(written).toContain('Say {==old==}{>>Rejected "old → new": keep the old word<<}{#c2} and');
  await waitForSettled(() => {
    if (selectedThread(container) !== 'c2') throw new Error('new comment not selected');
  });
});

test('Escape in the reason field goes back to the buttons, not away', async () => {
  const container = await renderSuggested();
  const el = await openBubble(container);
  fireEvent.click(within(el).getByRole('button', { name: /Reject with comment/ }));
  const box = await waitForSettled(() => {
    const t = bubble(container)?.querySelector('textarea');
    if (t == null) throw new Error('no editor yet');
    return t;
  });

  fireEvent.keyDown(box, { key: 'Escape' });
  await flushEffects();

  const back = bubble(container);
  expect(back).not.toBeNull();
  expect(back?.querySelector('textarea')).toBeNull();
});

test('the bubble survives a scroll, and goes on Escape', async () => {
  const container = await renderSuggested();
  await openBubble(container);

  // j/k and a mark click both scroll as the bubble opens; that must not take it down.
  fireEvent.scroll(document);
  await flushEffects();
  expect(bubble(container)).not.toBeNull();

  fireEvent.keyDown(document.body, { key: 'Escape' });
  await flushEffects();
  expect(bubble(container)).toBeNull();
});

test('a press outside the bubble and its mark closes it', async () => {
  const container = await renderSuggested();
  await openBubble(container);

  fireEvent.pointerDown(container.querySelector('h1, p') ?? document.body);
  await flushEffects();

  expect(bubble(container)).toBeNull();
});

test('j landing on a suggestion opens the bubble', async () => {
  const container = await renderSuggested();

  fireEvent.keyDown(window, { key: 'j' });
  const el = await waitForSettled(() => {
    const b = bubble(container);
    if (b === null) throw new Error('no bubble yet');
    return b;
  });

  expect(within(el).getByRole('button', { name: /Accept/ })).toBeInTheDocument();
});

test('a sidebar row rejects with a comment too', async () => {
  const container = await renderSuggested();
  const row = await waitForSettled(() => {
    const el = container.querySelector<HTMLElement>('.comment-sidebar [data-thread-id="s1"]');
    if (el === null) throw new Error('no row');
    return el;
  });

  fireEvent.click(within(row).getByRole('button', { name: 'Reject with comment' }));
  const box = within(row).getByRole('textbox');
  fireEvent.change(box, { target: { value: 'no' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  const written = await lastPut();

  expect(written).toContain('{==old==}{>>Rejected "old → new": no<<}{#c2}');
});

test('Escape on the bubble leaves an open drawer alone', async () => {
  window.innerWidth = 500;
  // A heading, so there is an outline drawer to open.
  const container = await renderSuggested(`# Title\n\n${SUGGESTED}`);
  const layout = container.querySelector('.layout');
  fireEvent.click(btn(container, 'Contents'));
  expect(layout?.classList.contains('toc-open')).toBe(true);
  await openBubble(container);

  fireEvent.keyDown(document.body, { key: 'Escape' });
  await flushEffects();

  expect(bubble(container)).toBeNull();
  expect(layout?.classList.contains('toc-open')).toBe(true);
});

test('no bubble floats over the comment drawer', async () => {
  window.innerWidth = 500;
  const container = await renderSuggested();
  fireEvent.click(btn(container, 'Comments'));
  fireEvent.click(markById(container, 's1'));
  await flushEffects();
  await flushEffects();

  expect(bubble(container)).toBeNull();
});

test('Escape in a sidebar field cancels that field, with the bubble open', async () => {
  const container = await renderSuggested();
  await openBubble(container);
  const row = container.querySelector<HTMLElement>('.comment-sidebar [data-thread-id="s1"]');
  if (row === null) throw new Error('no row');
  fireEvent.click(within(row).getByRole('button', { name: 'Reject with comment' }));
  const box = within(row).getByRole('textbox');

  fireEvent.keyDown(box, { key: 'Escape' });
  await flushEffects();

  expect(within(row).queryByRole('textbox')).toBeNull();
});

test('an agent reusing a decided suggestion’s id does not inherit the selection', async () => {
  const container = await renderSuggested();
  const el = await openBubble(container);

  fireEvent.click(within(el).getByRole('button', { name: /Accept/ }));
  await lastPut();
  await flushEffects();
  // The agent's next suggestion takes the freed number.
  h.state.content = SUGGESTED.replace('{~~old~>new~~}{#s1}', '{~~foo~>bar~~}{#s1}');
  h.state.version = 'v2';
  for (const cb of h.state.listeners) cb();
  await waitForSettled(() => {
    if (!markById(container, 's1').textContent.includes('foo')) throw new Error('not reloaded');
  });

  expect(container.querySelector('mark[data-cm-selected]')).toBeNull();
  expect(bubble(container)).toBeNull();
});
