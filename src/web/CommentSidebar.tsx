import { type JSX, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  anchorText,
  type CommentMeta,
  isSuggestion,
  noteFor,
  noteFreeHighlight,
  noteSpan,
  parse,
  type Span,
  threadIds,
} from '../rfm/index.js';
import { CommentEditor } from './CommentEditor.js';
import { hasTextSelection } from './textSelection.js';

type Filter = 'all' | 'highlights' | 'comments' | 'suggestions';

function replyCount(n: number): string {
  return n === 1 ? '1 reply' : `${String(n)} replies`;
}

function removalPrompt(subject: string, replies: number): string {
  if (replies === 0) return `Delete this ${subject}?`;
  return `Delete this ${subject} and its ${replyCount(replies)}?`;
}

/** The replies a folded long thread still shows: the latest, where the conversation stands. */
const SHOWN_WHEN_FOLDED = 2;

/** Replies all shown, none shown, or only the latest few (SHOWN_WHEN_FOLDED). */
type Fold = 'open' | 'collapsed' | 'earlier';

/**
 * How a thread is drawn before the reader sets it from its header. A resolved one collapses to
 * its note: it was read when it was settled. An open one keeps its note and latest replies and
 * folds the middle, which is what a long back-and-forth fills the column with. Two hidden replies
 * at least: a fold hiding one costs as much room as the reply it hides.
 */
function foldOf(meta: CommentMeta | null, replies: number): Fold {
  if (meta?.resolved === true && replies > 0) return 'collapsed';
  if (replies >= SHOWN_WHEN_FOLDED + 2) return 'earlier';
  return 'open';
}

/**
 * When a thread was written — pinned to English like the rest of the chrome, so a date does not
 * change shape with the machine's locale. An `at` the file got wrong (an agent hand-wrote the
 * endmatter) shows nothing rather than "Invalid Date".
 */
function stamp(at: string): { short: string; full: string } | null {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return null;
  const full = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    when,
  );
  // The year is dropped while it is this one: the card's last timestamp shares its line with the
  // action row, and the room left for it is narrow. The short date fits beside the row at the
  // common widths; a narrower sidebar moves the row below instead (theme.css). The full value
  // stays in the title for the pointer and in dateTime for the machine.
  const thisYear = when.getFullYear() === new Date().getFullYear();
  const short = thisYear
    ? new Intl.DateTimeFormat('en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(when)
    : full;
  return { short, full };
}

/** A thread's or a reply's timestamp, short on screen with the full value one hover away. */
function Stamp({
  at,
  when,
  className,
}: {
  at: string;
  when: { short: string; full: string };
  className: string;
}): JSX.Element {
  return (
    <time className={className} dateTime={at} title={when.full}>
      {when.short}
    </time>
  );
}

/**
 * Every reply hanging off a root, however deep, in file order. `re:` may name another
 * reply (REFERENCE.md), so picking only the entries that name the root would leave a
 * grandchild's text nowhere on screen while `threadIds` still counts it in the delete
 * prompt. A parent always precedes its children: one written above its parent waits for
 * the next pass.
 */
function repliesUnder(
  comments: Record<string, CommentMeta>,
  rootId: string,
): [string, CommentMeta][] {
  const seen = new Set([rootId]);
  const replies: [string, CommentMeta][] = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, meta] of Object.entries(comments)) {
      if (meta.re !== undefined && seen.has(meta.re) && !seen.has(id)) {
        seen.add(id);
        replies.push([id, meta]);
        grew = true;
      }
    }
  }
  return replies;
}

interface SidebarProps {
  source: string;
  selectedId: string | null;
  /** Bumped per click and never reset — the sidebar dates tab presses against it. */
  selectSeq: number;
  /**
   * Whether the selection was picked somewhere else (a body mark, the j/k tour) and so must be
   * scrolled into view here. False when the selection came from a row in this list: that row is
   * already under the reader's pointer, and centring it would shuffle the list under the click.
   */
  revealSelected: boolean;
  /** Whether the selection should also open its thread past its fold: a mark clicked, not toured. */
  openSelected: boolean;
  /** Resolves to whether the document was written; a refused save keeps the editor open. */
  onEdit: (id: string, body: string) => Promise<boolean>;
  onReply: (parentId: string, body: string) => Promise<boolean>;
  onResolve: (id: string) => void;
  onRemove: (id: string) => void;
  onRemoveComment: (id: string) => void;
  onSelect: (id: string) => void;
  /** `expectedInner` is the change as this row drew it; see findSuggestion in rfm/suggest.ts. */
  onSuggestion: (id: string, action: 'accept' | 'reject', expectedInner: string) => void;
  /** Resolves to whether the document was written; a refused save keeps the reason typed. */
  onRejectWithComment: (id: string, reason: string, expectedInner: string) => Promise<boolean>;
}

export function CommentSidebar({
  source,
  selectedId,
  selectSeq,
  revealSelected,
  openSelected,
  onEdit,
  onReply,
  onResolve,
  onRemove,
  onRemoveComment,
  onSelect,
  onSuggestion,
  onRejectWithComment,
}: SidebarProps): JSX.Element {
  // Not a plain Filter: the press carries the selectSeq it was made at, so only
  // a mark click newer than the press may widen the filter. Unstamped, the
  // selection standing from before the press would keep pulling it back to All.
  const [chosen, setChosen] = useState<{ key: Filter; atSeq: number }>({ atSeq: 0, key: 'all' });
  // One at a time: an open editor holds unsaved text, and the sidebar has no
  // room to show several of them at once anyway.
  const [editingId, setEditingId] = useState<string | null>(null);
  // The thread whose reply field is open. Closed by default: a composer under every thread turns
  // a column of one-line notes into a column of empty boxes, and pushes the thread list itself
  // off the first screenful.
  const [replyingId, setReplyingId] = useState<string | null>(null);
  // The suggestion whose reject-with-comment field is open.
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  // How the reader set a card from its header, over the fold foldOf gives it. Kept until they set
  // it again: collapsing a card the moment it lost the selection would pull every card under it
  // up while the sidebar smooth-scrolls to the next one.
  const [folds, setFolds] = useState<ReadonlyMap<string, 'open' | 'collapsed'>>(new Map());
  function setFold(id: string, fold: 'open' | 'collapsed'): void {
    setFolds((prev) => new Map(prev).set(id, fold));
  }
  // A card closed near the foot of the list shrinks the list under the scroll position, and the
  // browser pulls the scroll back to the new end: the card the reader just pressed jumps down by
  // what it lost. The card is pinned where it stood instead, and the room the list lost is put
  // back as blank space under the last card. That space stays: taking it away again would be the
  // same jump, only later.
  const pinned = useRef<{ id: string; top: number } | null>(null);
  const tailRef = useRef<HTMLDivElement | null>(null);
  function cardEl(id: string): HTMLElement | null {
    for (const el of asideRef.current?.querySelectorAll<HTMLElement>('[data-thread-id]') ?? []) {
      if (el.dataset['threadId'] === id) return el;
    }
    return null;
  }
  function foldByReader(id: string, fold: 'open' | 'collapsed'): void {
    const el = cardEl(id);
    pinned.current = el === null ? null : { id, top: el.getBoundingClientRect().top };
    setFold(id, fold);
  }
  useLayoutEffect(() => {
    const pin = pinned.current;
    pinned.current = null;
    const aside = asideRef.current;
    const tail = tailRef.current;
    const el = pin === null ? null : cardEl(pin.id);
    if (pin === null || aside === null || tail === null || el === null) return;
    const drift = el.getBoundingClientRect().top - pin.top;
    if (drift <= 0) return;
    tail.style.height = `${String(tail.offsetHeight + drift)}px`;
    aside.scrollTop += drift;
  });
  const [openedAt, setOpenedAt] = useState(0);
  const asideRef = useRef<HTMLElement | null>(null);
  const doc = parse(source);
  const comments = doc.endmatter.comments;

  function noteText(id: string): string {
    return noteFor(doc, id) ?? '';
  }

  function highlightText(id: string): string | null {
    return noteFreeHighlight(doc, id)?.inner ?? null;
  }

  // Root threads: endmatter entries with no re (reply-to) field, plus marks an
  // agent wrote inline without an endmatter entry — the same fallback the
  // suggestion list makes below, so a hand-written mark is still listed here.
  // Those carry no metadata, hence no Resolve. Notes belong in that fallback as
  // much as highlights do: the body renders one as a bare 💬, so leaving it
  // unlisted would put its text nowhere in the app at all.
  const roots: { id: string; meta: CommentMeta | null }[] = [
    ...Object.entries(comments)
      .filter(([, c]) => c.re === undefined)
      .map(([id, meta]) => ({ id, meta })),
    ...doc.spans.flatMap((s) =>
      (s.kind === 'highlight' || s.kind === 'comment') &&
      s.id !== undefined &&
      comments[s.id] === undefined
        ? [{ id: s.id, meta: null }]
        : [],
    ),
  ];

  // An id a removed thread leaves behind is dropped, or a later thread given the same id would
  // start out open.
  function foldFor(id: string, meta: CommentMeta | null): Fold {
    return folds.get(id) ?? foldOf(meta, repliesUnder(comments, id).length);
  }

  const stale = [...folds.keys()].filter((id) => !roots.some((r) => r.id === id));
  if (stale.length > 0) {
    setFolds((prev) => new Map([...prev].filter(([id]) => !stale.includes(id))));
  }
  // A mark clicked in the body opens its thread, so the scroll lands on the whole conversation.
  // Latched by seq, in render like widenedAt below so the row is open before the scroll effect
  // measures it. Not for every click in the sidebar: a reply clicked in a long thread would have
  // the earlier ones unfold above it and move it from under the pointer, so there only the note
  // opens its card (below). Nor for the j/k tour: see openSelected.
  if (openSelected && selectedId !== null && selectSeq > openedAt) {
    setOpenedAt(selectSeq);
    const root = roots.find((r) => r.id === selectedId);
    if (root !== undefined && foldFor(root.id, root.meta) !== 'open') setFold(root.id, 'open');
  }

  // Collect suggestion IDs from both endmatter and inline spans, then put both sources
  // through the predicate the transform itself uses. `applySuggestion` declines a mark
  // that proposes no change, so an `sN` an agent wrote on a highlight — or a comment id
  // an agent listed under `suggestions:` — would otherwise draw Accept/Reject buttons
  // whose only possible outcome is a dialog saying nothing happened. An id with no span
  // at all is kept: its mark may sit inside a fence, where the tokenizer cannot see it,
  // and dropping the row would put the entry out of reach instead of merely unpressable.
  const spanById = new Map(
    doc.spans.flatMap((s) => (s.id === undefined ? [] : [[s.id, s] as const])),
  );
  const markedIds = new Set(spanById.keys());

  // Ids a reply names — "（s2, s3）を入れました" — kept only where the body carries that mark, so
  // every chip the sidebar offers has somewhere to scroll. An id with no mark (a suggestion inside
  // a fence, a reply's own id, one the agent has since dropped) stays prose instead of becoming a
  // control that does nothing. Boundaries exclude a path or a URL: "s3.amazonaws.com" is not a
  // suggestion, though a sentence-ending "s3." still is.
  function referenceIds(text: string): string[] {
    const found: string[] = [];
    for (const m of text.matchAll(
      /(?<![A-Za-z0-9_./-])([cs]\d+)(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/g,
    )) {
      const id = m[1];
      if (id !== undefined && markedIds.has(id) && !found.includes(id)) found.push(id);
    }
    return found;
  }
  const spanSuggestionIds = doc.spans
    .map((s) => s.id)
    .filter((id): id is string => id?.startsWith('s') === true);
  const suggestionIds = Array.from(
    new Set([...Object.keys(doc.endmatter.suggestions), ...spanSuggestionIds]),
  ).filter((id) => {
    const span = spanById.get(id);
    return span === undefined || isSuggestion(span);
  });

  // A note-free highlight is what separates the two kinds of root, so the same
  // call that picks the 🖍 label below also decides which tab an entry belongs to.
  const highlightRoots = roots.filter(({ id }) => highlightText(id) !== null);
  const commentRoots = roots.filter(({ id }) => highlightText(id) === null);

  // Membership, not classification: an id can answer to two tabs at once (an
  // endmatter entry listed under both `comments:` and `suggestions:`, say), and
  // asking which single tab it belongs to would call such a row hidden while it
  // sits on screen.
  function rootsUnder(key: Filter): { id: string; meta: CommentMeta | null }[] {
    if (key === 'all') return roots;
    if (key === 'highlights') return highlightRoots;
    return key === 'comments' ? commentRoots : [];
  }
  function shows(key: Filter, id: string): boolean {
    if (rootsUnder(key).some((r) => r.id === id)) return true;
    return (key === 'all' || key === 'suggestions') && suggestionIds.includes(id);
  }

  // Widen only for an entry the sidebar really has — a mark whose id no row
  // answers to (a reply's, say) would otherwise throw the user's tab away and
  // still show them nothing.
  const selectedIsListed = selectedId !== null && shows('all', selectedId);

  // The selection that last forced the filter open, latched so the widening
  // outlives the click that caused it: re-deciding it every render would let
  // the next mark click — or removing the widened entry — pull the tab back out
  // from under the user. Set during render rather than from an effect so the
  // row is listed before the scroll effect below looks for it.
  const [widenedAt, setWidenedAt] = useState(0);
  if (
    selectedId !== null &&
    selectSeq > chosen.atSeq &&
    selectSeq > widenedAt &&
    selectedIsListed &&
    !shows(chosen.key, selectedId)
  ) {
    setWidenedAt(selectSeq);
  }
  const filter: Filter = widenedAt > chosen.atSeq ? 'all' : chosen.key;

  const shownRoots = rootsUnder(filter);
  const shownSuggestionIds = filter === 'all' || filter === 'suggestions' ? suggestionIds : [];

  // Not keyed on filter, though the rows it searches depend on it: a tab press
  // must not scroll, or filtering would drag the view back to the old selection.
  // Gated on revealSelected for the same reason from the other side: a row the
  // reader clicked is already where they are looking.
  useEffect(() => {
    const aside = asideRef.current;
    if (!revealSelected || selectedId === null || aside === null) return;
    for (const el of aside.querySelectorAll<HTMLElement>('[data-thread-id]')) {
      if (el.dataset['threadId'] === selectedId) {
        // The filter tabs stick over the top of the sidebar, and a card opened past its fold
        // can stand taller than the space left under them (a resolved thread opens whole).
        // Centring such a card would put its header — the control that closes it again —
        // under the tabs or above the scrollport, so anchor its top clear of them instead.
        const asideTop = aside.getBoundingClientRect().top;
        const filterBottom =
          aside.querySelector<HTMLElement>('.sidebar-filter')?.getBoundingClientRect().bottom ??
          asideTop;
        const clearance = Math.max(0, filterBottom - asideTop) + 12;
        const centeredTop = (aside.clientHeight - el.offsetHeight) / 2;
        const centersClear = centeredTop >= clearance;
        el.style.scrollMarginTop = centersClear ? '' : `${String(clearance)}px`;
        el.scrollIntoView({ behavior: 'smooth', block: centersClear ? 'center' : 'start' });
        return;
      }
    }
  }, [revealSelected, selectedId, selectSeq]);

  const tabs: { key: Filter; label: string; count: number }[] = [
    { key: 'all', label: 'All', count: roots.length + suggestionIds.length },
    { key: 'highlights', label: 'Highlights', count: highlightRoots.length },
    { key: 'comments', label: 'Comments', count: commentRoots.length },
    { key: 'suggestions', label: 'Suggestions', count: suggestionIds.length },
  ];

  return (
    <aside id="comment-sidebar" className="comment-sidebar" ref={asideRef}>
      <div className="sidebar-filter" role="group" aria-label="Filter sidebar entries">
        {/* An empty kind is a tab that can only answer "nothing", and four of them wrapped
            onto a second row in a narrow column. All stays as the way home, and so does the
            tab in force: a filter emptied under the reader (its last entry removed)
            must not vanish and leave no control showing what the list is filtered by. */}
        {tabs
          .filter((tab) => tab.count > 0 || tab.key === 'all' || tab.key === filter)
          .map((tab) => (
            <button
              key={tab.key}
              className={tab.key === filter ? 'filter-tab active' : 'filter-tab'}
              aria-pressed={tab.key === filter}
              onClick={() => {
                setChosen({ atSeq: selectSeq, key: tab.key });
              }}
            >
              {tab.label} ({tab.count})
            </button>
          ))}
      </div>
      {/* Only while filtered: an unmarked document has always shown an empty
          sidebar, and saying "nothing" there would read as something broken. */}
      {filter !== 'all' && shownRoots.length === 0 && shownSuggestionIds.length === 0 && (
        <p className="sidebar-empty">Nothing to show.</p>
      )}
      {shownRoots.map(({ id, meta }) => {
        const replies = repliesUnder(comments, id);
        const highlighted = highlightText(id);
        const classes = ['thread'];
        if (highlighted !== null) classes.push('highlight');
        if (meta?.resolved === true) classes.push('resolved');
        if (id === selectedId) classes.push('selected');
        // An open field is the card's last row, and actions laid over the card's foot would
        // sit on its send; while one is open they go back into the flow (theme.css).
        const composing =
          replyingId === id || (editingId !== null && threadIds(doc, id).has(editingId));
        if (composing) classes.push('composing');
        const fold: Fold = composing ? 'open' : foldFor(id, meta);
        if (fold === 'collapsed') classes.push('folded');
        const shownReplies = fold === 'earlier' ? replies.slice(-SHOWN_WHEN_FOLDED) : replies;
        const when = meta === null ? null : stamp(meta.at);
        // The actions may only be laid over the card when its last line is a timestamp: a
        // short line with room beside it. Over the words of a note they would hide its end
        // and block a drag-selection to it, so a card ending in anything else keeps them in
        // the flow. Decided here rather than with :has() so the rule the CSS keys on is one
        // the tests can see.
        const lastReply = replies[replies.length - 1];
        const footStamp =
          lastReply === undefined
            ? when !== null && meta !== null
              ? id
              : null
            : stamp(lastReply[1].at) !== null
              ? lastReply[0]
              : null;
        if (footStamp !== null && !composing && fold !== 'collapsed')
          classes.push('actions-on-time');
        function timeClass(owner: string): string {
          return owner === footStamp ? 'thread-time actions-slot' : 'thread-time';
        }
        // A highlight's own words are already the card's text; quoting them again would say
        // the same line twice.
        const anchor = highlighted === null ? anchorText(doc, id) : null;
        return (
          <div key={id} className={classes.join(' ')} data-thread-id={id}>
            {replies.length > 0 ? (
              // The whole header row opens and closes the card, the place a card's fold control
              // is looked for. A div with the button role, as ScrollLabel is, so the quote in it
              // can still be selected and copied. Inert while a field is open: collapsing would
              // have to wait for it to close, and a press that does nothing until then reads as
              // broken.
              <div
                className="thread-header"
                role="button"
                tabIndex={0}
                aria-expanded={fold !== 'collapsed'}
                aria-disabled={composing}
                onClick={() => {
                  if (composing || hasTextSelection()) return;
                  foldByReader(id, fold === 'collapsed' ? 'open' : 'collapsed');
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  if (composing || e.repeat) return;
                  foldByReader(id, fold === 'collapsed' ? 'open' : 'collapsed');
                }}
              >
                <ChevronIcon />
                {/* The quote keeps its title for what the one-line ellipsis cuts off. A span,
                    not the blockquote a card without replies uses: a button's content is read
                    as one name, and a block inside it is not heard as a quote anyway. */}
                {anchor !== null && anchor !== '' ? (
                  <span className="thread-anchor" title={anchor}>
                    {anchor}
                  </span>
                ) : (
                  <span className="thread-spacer" />
                )}
                <span className="thread-count">
                  {meta?.resolved === true ? 'Resolved · ' : ''}
                  {replyCount(replies.length)}
                </span>
              </div>
            ) : (
              anchor !== null &&
              anchor !== '' && (
                // A blockquote so assistive tech hears it as the quoted passage; the title is for
                // the pointer, giving back what the one-line ellipsis cuts off.
                <blockquote className="thread-anchor" title={anchor}>
                  {anchor}
                </blockquote>
              )
            )}
            {editingId === id ? (
              <CommentEditor
                initial={noteText(id)}
                label="Edit this comment"
                submitLabel="Save"
                // Only an endmatter body can hold one: a note in the prose is part
                // of a paragraph, and a line break there would split it.
                multiline={noteSpan(doc, id) === null}
                onSubmit={async (body) => {
                  // save() reads an unchanged document as a mark gone astray and
                  // says so — not what closing an untouched editor should raise.
                  if (body === noteText(id).trim()) {
                    setEditingId(null);
                    return true;
                  }
                  const saved = await onEdit(id, body);
                  if (saved) setEditingId(null);
                  return saved;
                }}
                onCancel={() => {
                  setEditingId(null);
                }}
              />
            ) : (
              <div className="comment-line">
                <ScrollLabel
                  className="comment"
                  onSelect={() => {
                    onSelect(id);
                    // A collapsed card's note is also where a reader reaches for the rest.
                    // Opening here moves nothing under the pointer: the replies unfold below the
                    // note, unlike a click on a reply in a long thread.
                    if (fold === 'collapsed') foldByReader(id, 'open');
                  }}
                >
                  {highlighted !== null ? (
                    <>🖍 {highlighted}</>
                  ) : meta === null ? (
                    // A note an agent wrote inline names no author, and a bare
                    // ": text" reads as one whose name went missing.
                    noteText(id)
                  ) : (
                    <>
                      <b className="thread-author">{meta.by}</b>: {noteText(id)}
                    </>
                  )}
                </ScrollLabel>
                {noteFor(doc, id) !== null && (
                  <button
                    className="icon-button"
                    aria-label="Edit comment"
                    title="Edit comment"
                    onClick={() => {
                      setEditingId(id);
                    }}
                  >
                    <PencilIcon />
                  </button>
                )}
              </div>
            )}
            {when !== null && meta !== null && (
              <Stamp className={timeClass(id)} at={meta.at} when={when} />
            )}
            {fold !== 'collapsed' && replies.length > 0 && (
              <div className="thread-replies">
                {fold === 'earlier' && (
                  <button
                    className="thread-toggle"
                    onClick={(e) => {
                      // This button goes with the fold it opens; focus moves to the header, which
                      // stays, instead of dropping to <body>.
                      e.currentTarget
                        .closest('.thread')
                        ?.querySelector<HTMLElement>('.thread-header')
                        ?.focus();
                      foldByReader(id, 'open');
                    }}
                  >
                    Show {replies.length - SHOWN_WHEN_FOLDED} earlier replies
                  </button>
                )}
                {shownReplies.map(([rid, r]) => {
                  const refs = referenceIds(r.body ?? '');
                  const replyWhen = stamp(r.at);
                  return editingId === rid ? (
                    <CommentEditor
                      key={rid}
                      initial={r.body ?? ''}
                      label={`Edit ${r.by}'s reply`}
                      submitLabel="Save"
                      multiline
                      onSubmit={async (body) => {
                        if (body === r.body?.trim()) {
                          setEditingId(null);
                          return true;
                        }
                        const saved = await onEdit(rid, body);
                        if (saved) setEditingId(null);
                        return saved;
                      }}
                      onCancel={() => {
                        setEditingId(null);
                      }}
                    />
                  ) : (
                    <div className="reply" key={rid}>
                      <div className="reply-line">
                        <ScrollLabel
                          className="reply-text"
                          onSelect={() => {
                            onSelect(id);
                          }}
                        >
                          {/* trimEnd: a `body: |` block keeps its final newline, which pre-wrap
                          drew as a blank line at the foot of the card. */}
                          <b className="thread-author">{r.by}</b>: {r.body?.trimEnd()}
                        </ScrollLabel>
                        <button
                          className="icon-button"
                          aria-label="Edit reply"
                          title="Edit reply"
                          onClick={() => {
                            setEditingId(rid);
                          }}
                        >
                          <PencilIcon />
                        </button>
                      </div>
                      {refs.length > 0 && (
                        <div className="reply-refs">
                          {refs.map((ref) => (
                            <button
                              className="cm-ref"
                              key={ref}
                              onClick={() => {
                                onSelect(ref);
                              }}
                            >
                              {ref}
                            </button>
                          ))}
                        </div>
                      )}
                      {replyWhen !== null && (
                        <Stamp className={timeClass(rid)} at={r.at} when={replyWhen} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {replyingId === id && (
              <CommentEditor
                focusOnMount
                label="Write a reply"
                submitLabel="Send"
                placeholder="Reply…"
                multiline
                onCancel={() => {
                  setReplyingId(null);
                }}
                onSubmit={async (body) => {
                  const saved = await onReply(id, body);
                  if (saved) setReplyingId(null);
                  return saved;
                }}
              />
            )}
            {/* The row of actions, kept apart from the field above it: laid out as bare
                siblings they sat flush against the reply box, one block of controls.
                A collapsed card has none: it is a line to skim past, and the buttons
                would make it taller than the note it was cut down to. */}
            {fold !== 'collapsed' && (
              <div className="thread-actions">
                {replyingId !== id && (
                  <button
                    className="reply-button"
                    onClick={() => {
                      setReplyingId(id);
                    }}
                  >
                    <ReplyIcon />
                    Reply
                  </button>
                )}
                {meta !== null && meta.resolved !== true && (
                  <button
                    className="icon-button"
                    aria-label="Resolve"
                    title="Resolve"
                    onClick={() => {
                      onResolve(id);
                    }}
                  >
                    <CheckIcon />
                  </button>
                )}
                {/* Removing a bare highlight costs nothing but its markup, so it
                  goes unasked. Prose — a note, a reply — is gone for good, and
                  the thread reaches deeper than the replies rendered above. */}
                <button
                  className="icon-button"
                  aria-label="Remove"
                  title="Remove"
                  onClick={() => {
                    const doomed = threadIds(doc, id).size - 1;
                    if (highlighted !== null && doomed === 0) {
                      onRemove(id);
                      return;
                    }
                    const subject = highlighted !== null ? 'highlight' : 'comment';
                    if (!window.confirm(removalPrompt(subject, doomed))) return;
                    if (highlighted !== null) {
                      onRemove(id);
                    } else {
                      onRemoveComment(id);
                    }
                  }}
                >
                  <TrashIcon />
                </button>
              </div>
            )}
          </div>
        );
      })}
      {shownSuggestionIds.map((id) => {
        const span: Span | undefined = doc.spans.find((s) => s.id === id);
        // Drawn the way the body draws the change — struck red for what goes, green for what
        // comes — so the row reads at a glance instead of asking the reader to parse `old → new`.
        // The arrow stays for a screen reader and for copying, which colour does not survive.
        let label: ReactNode;
        if (span === undefined) {
          label = id;
        } else if (span.kind === 'substitution') {
          label = (
            <>
              <del className="sg-old">{span.oldText ?? ''}</del>
              <span className="sg-arrow"> → </span>
              <ins className="sg-new">{span.newText ?? ''}</ins>
            </>
          );
        } else if (span.kind === 'insertion') {
          label = (
            <>
              <span className="sg-sign">+ </span>
              <ins className="sg-new">{span.inner}</ins>
            </>
          );
        } else if (span.kind === 'deletion') {
          label = (
            <>
              <span className="sg-sign">- </span>
              <del className="sg-old">{span.inner}</del>
            </>
          );
        } else {
          label = id;
        }
        const meta = doc.endmatter.suggestions[id];
        const when = meta === undefined ? null : stamp(meta.at);
        // With no span there is nothing the transforms could match against, so the buttons can
        // only raise "nothing changed". They stay anyway for a mark the tokenizer cannot see (one
        // inside a fence): dropping the row would put the entry out of reach, see suggestionIds.
        const inner = span?.inner ?? '';
        return (
          <div
            className={id === selectedId ? 'suggestion selected' : 'suggestion'}
            key={id}
            data-thread-id={id}
          >
            <ScrollLabel
              className="suggestion-label"
              onSelect={() => {
                onSelect(id);
              }}
            >
              {label}
            </ScrollLabel>
            {meta !== undefined && when !== null && (
              <div className="suggestion-meta">
                <b className="thread-author">{meta.by}</b>{' '}
                <Stamp className="thread-time" at={meta.at} when={when} />
              </div>
            )}
            {rejectingId === id && (
              <CommentEditor
                focusOnMount
                label="Why reject this suggestion"
                submitLabel="Reject with comment"
                placeholder="Why not? (sent with the rejection)"
                multiline={false}
                onCancel={() => {
                  setRejectingId(null);
                }}
                onSubmit={async (reason) => {
                  const saved = await onRejectWithComment(id, reason, inner);
                  if (saved) setRejectingId(null);
                  return saved;
                }}
              />
            )}
            <div className="suggestion-actions">
              <button
                className="icon-button suggestion-accept"
                aria-label="Accept"
                title="Accept"
                onClick={() => {
                  onSuggestion(id, 'accept', inner);
                }}
              >
                <CheckIcon />
              </button>
              <button
                className="icon-button suggestion-reject"
                aria-label="Reject"
                title="Reject"
                onClick={() => {
                  onSuggestion(id, 'reject', inner);
                }}
              >
                <CrossIcon />
              </button>
              {rejectingId !== id && (
                <button
                  className="icon-button"
                  aria-label="Reject with comment"
                  title="Reject with comment"
                  onClick={() => {
                    setRejectingId(id);
                  }}
                >
                  <ReplyIcon />
                </button>
              )}
            </div>
          </div>
        );
      })}
      <div ref={tailRef} className="sidebar-tail" aria-hidden="true" />
    </aside>
  );
}

// A div wearing the button role rather than a <button>: UA stylesheets make text
// inside a form control unselectable, and the comment's own words are the thing
// a reviewer most wants to copy. Firefox refuses to start a drag-selection in a
// <button> even with user-select: text, so styling the button was no way out.
function ScrollLabel({
  className,
  onSelect,
  children,
}: {
  className: string;
  onSelect: () => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <div
      className={className}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (hasTextSelection()) return;
        onSelect();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        // Space scrolls the page, and a held key would fire on every repeat.
        e.preventDefault();
        if (e.repeat) return;
        onSelect();
      }}
    >
      {children}
    </div>
  );
}

// Reply keeps its word, the one action a reviewer presses again and again; Resolve and Remove
// stay icon-only, each glyph carrying the name the button wears for assistive tech. The row
// shares a line with the card's timestamp, and the inline Edit sits beside each note and reply.
// Stroked rather than filled, to sit with the send arrow the field already draws, and drawn to a
// common optical size: a box of equal sides for the pencil and the bin, and the wider, shorter
// span a check or an arrow wants, so no one of them crowds its neighbours.
function PencilIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M10.5 3.5 12.5 5.5 6 12 3.5 12.5 4 10zM9.1 4.9 11.1 6.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Points right while the card is collapsed and turns down when open (theme.css keys the turn on
// the header's aria-expanded), the disclosure triangle a header that opens and closes wears.
function ChevronIcon(): JSX.Element {
  return (
    <svg className="thread-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M6 3.5 10.5 8 6 12.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// A reply arrow: a hook bending back to the left, the shape mail clients use for "reply".
function ReplyIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M6.3 4 2.8 7.5 6.3 11M3.2 7.5h5.6c2.4 0 4.2 1.7 4.2 4.3v.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M2.6 8.5 6.2 12.1 13.4 4.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Reject's mark: the same stroke and span as the check beside it, so the pair reads as yes / no.
function CrossIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M4 4 12 12M12 4 4 12"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TrashIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path
        d="M3.2 4.7h9.6M6.5 4.7V3.4h3v1.3M4.7 4.7 5.2 12.8h5.6l.5-8.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
