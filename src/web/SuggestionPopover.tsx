import { type JSX, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isSuggestion, type Span } from '../rfm/index.js';
import { CommentEditor } from './CommentEditor.js';
import { hasTextSelection } from './textSelection.js';

/** Same cap as the selection popover, so the two bubbles read as one family. */
const MAX_WIDTH = 320;
/** The reason editor grows downward; below this much room it would spill past the fold. */
const ROOM_FOR_EDITOR = 140;
/** The width at which the comment panel becomes a drawer over the body (theme.css). */
const DRAWER_WIDTH = 760;

interface Place {
  /** The selection this was measured for. */
  seq: number;
  left: number;
  top: number;
  bottom: number;
  width: number;
  above: boolean;
}

/**
 * Accept / Reject for the suggestion the reader picked in the body — by clicking its mark or
 * landing on it with j/k — so deciding a change does not mean hunting for its row in the sidebar.
 *
 * It follows the mark rather than closing on scroll the way the selection popover does: j/k and
 * a mark click both set off a smooth scroll (the body's, the sidebar's) right as this opens, and a
 * scroll listener would take it down before it was ever seen. What closes it is the reader moving
 * on: a press anywhere but the bubble or its mark, Escape, or the selection leaving the mark.
 */
export function SuggestionPopover({
  selected,
  spans,
  rootRef,
  drawerOpen,
  onApply,
  onRejectWithComment,
}: {
  selected: { id: string; seq: number; from: 'body' | 'tour' | 'sidebar' } | null;
  spans: Span[];
  rootRef: RefObject<HTMLElement | null>;
  /** Whether the comment panel is open; at a phone width it is a drawer over the body. */
  drawerOpen: boolean;
  onApply: (id: string, action: 'accept' | 'reject', expectedInner: string) => void;
  /** Resolves to whether the document was written; a refused save keeps the reason typed. */
  onRejectWithComment: (id: string, reason: string, expectedInner: string) => Promise<boolean>;
}): JSX.Element | null {
  const [dismissedSeq, setDismissedSeq] = useState<number | null>(null);
  const [editingSeq, setEditingSeq] = useState<number | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const span =
    selected !== null && selected.from !== 'sidebar'
      ? spans.find((s) => s.id === selected.id)
      : undefined;
  const target = span !== undefined && isSuggestion(span) ? span : null;
  const seq = selected?.seq ?? 0;
  const open = target !== null && dismissedSeq !== seq;
  // Keyed on the selection, so a reason half-typed for one mark is not offered on the next.
  const editing = open && editingSeq === seq;
  const id = target?.id ?? null;

  // A mark split across blocks renders one element per block; the bubble hangs off the last, the
  // end of the change, where the eye arrives after reading it.
  // Measured in a frame callback, never in the effect body, and stamped with the selection it was
  // taken for: a place left over from the last mark is simply not this one's, so nothing has to
  // clear it when the selection moves.
  useLayoutEffect(() => {
    if (!open || id === null) return;
    let frame = 0;
    function measure(): void {
      const root = rootRef.current;
      if (root === null) return;
      let last: HTMLElement | null = null;
      for (const el of root.querySelectorAll<HTMLElement>('mark[data-cm-id]')) {
        if (el.dataset['cmId'] === id) last = el;
      }
      // A drawer covers the body at a phone width, and the bubble would float over it. Read here
      // rather than once at render, so narrowing the window with the drawer open hides it too.
      const covered = drawerOpen && window.innerWidth <= DRAWER_WIDTH;
      const rect = last?.getBoundingClientRect();
      // Followed out of the article's view, it would hang over the header or the sidebar.
      const view = root.getBoundingClientRect();
      if (
        last === null ||
        rect === undefined ||
        covered ||
        rect.bottom < view.top ||
        rect.top > view.bottom
      ) {
        setPlace(null);
        return;
      }
      const width = Math.min(MAX_WIDTH, window.innerWidth - 16);
      const roomBelow = window.innerHeight - rect.bottom;
      setPlace({
        seq,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top: rect.top,
        bottom: rect.bottom,
        width,
        above: roomBelow < ROOM_FOR_EDITOR && rect.top > roomBelow,
      });
    }
    function schedule(): void {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    }
    schedule();
    // Capture, because the document scrolls inside <article> and scroll does not bubble.
    document.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return (): void => {
      cancelAnimationFrame(frame);
      document.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [open, id, seq, spans, rootRef, drawerOpen]);

  useEffect(() => {
    if (!open || id === null) return;
    function onPointerDown(e: PointerEvent): void {
      const node = e.target;
      if (!(node instanceof Element)) return;
      if (popoverRef.current?.contains(node) === true) return;
      // Its own mark: App re-selects it on the click, and closing here would flicker it away.
      if (node.closest<HTMLElement>('mark[data-cm-id]')?.dataset['cmId'] === id) return;
      setDismissedSeq(seq);
    }
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key !== 'Escape') return;
      // Any open field — the bubble's reason editor or a sidebar reply — cancels itself on Escape;
      // taking the bubble down on the same press would spend one key on two things, and stopping
      // the event here would keep it from the field's own handler altogether.
      const t = e.target;
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || t.closest('input, textarea, select') !== null)
      ) {
        return;
      }
      // Captured on the document so App's window listener never sees it: there Escape closes the
      // drawer, and one press should not close both.
      e.stopPropagation();
      setDismissedSeq(seq);
    }
    // A drag inside the mark is a selection, and the selection popover answers it; two bubbles on
    // one spot would cover each other.
    function onSelectionChange(): void {
      if (hasTextSelection()) setDismissedSeq(seq);
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('selectionchange', onSelectionChange);
    return (): void => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [open, id, seq]);

  if (!open || place?.seq !== seq) return null;
  const sid = target.id ?? '';
  const inner = target.inner;

  return (
    <div
      ref={popoverRef}
      role="toolbar"
      aria-label="Decide this suggestion"
      className={
        editing
          ? 'selection-popover suggestion-popover selection-popover--editing'
          : 'selection-popover suggestion-popover'
      }
      style={{
        position: 'absolute',
        left: place.left,
        maxWidth: place.width,
        ...(place.above
          ? { bottom: window.innerHeight - place.top + 6 }
          : { top: place.bottom + 6 }),
      }}
    >
      {editing ? (
        <CommentEditor
          focusOnMount
          label="Why reject this suggestion"
          submitLabel="Reject with comment"
          placeholder="Why not? (sent with the rejection)"
          // The reason becomes a note in the body, which a line break would split.
          multiline={false}
          onSubmit={(reason) => onRejectWithComment(sid, reason, inner)}
          onCancel={() => {
            setEditingSeq(null);
          }}
        />
      ) : (
        <>
          <button
            className="suggestion-accept"
            onClick={() => {
              onApply(sid, 'accept', inner);
            }}
          >
            ✓ Accept
          </button>
          <button
            className="suggestion-reject"
            onClick={() => {
              onApply(sid, 'reject', inner);
            }}
          >
            ✕ Reject
          </button>
          <button
            onClick={() => {
              setEditingSeq(seq);
            }}
          >
            💬 Reject with comment…
          </button>
        </>
      )}
    </div>
  );
}
