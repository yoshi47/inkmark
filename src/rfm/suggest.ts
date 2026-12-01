import type { ParsedDoc, Span } from './types.js';
import { rebuild } from './endmatter.js';
import { assertSafe, CLOSERS } from './insert.js';
import { nextId, parse } from './parse.js';
import { tokenize } from './tokenize.js';

type SuggestionKind = 'insertion' | 'deletion' | 'substitution';
export type SuggestionSpan = Span & { kind: SuggestionKind };

const OPENERS = ['{>>', '{==', '{++', '{--', '{~~'];
/** How much of the rejected change the note quotes back; a paragraph-long one would say it twice. */
const QUOTE_MAX = 60;

/**
 * Only the three kinds that propose a change can be accepted or rejected. The other two
 * resolve to their own inner text, so applying one splices a note's prose into the body,
 * or quietly unwraps a highlight; either way the endmatter entry goes with it. Exported
 * because the sidebar has to make the same call when it decides whether to offer the
 * buttons, and two copies of this list would drift.
 */
export function isSuggestion(span: Span): span is SuggestionSpan {
  return span.kind === 'insertion' || span.kind === 'deletion' || span.kind === 'substitution';
}

function resolvedText(span: SuggestionSpan, action: 'accept' | 'reject'): string {
  switch (span.kind) {
    case 'insertion':
      return action === 'accept' ? span.inner : '';
    case 'deletion':
      return action === 'accept' ? '' : span.inner;
    case 'substitution':
      return action === 'accept' ? (span.newText ?? '') : (span.oldText ?? '');
  }
}

/**
 * The suggestion a caller saw, or null. `expectedInner` is what the UI rendered: save()
 * re-runs a transform on a newer document after a 409, and an agent may have rewritten the
 * same `sN` in between — judging that would decide a change the user never read.
 */
function findSuggestion(doc: ParsedDoc, id: string, expectedInner?: string): SuggestionSpan | null {
  const span = doc.spans.find((s) => s.id === id);
  if (span === undefined || !isSuggestion(span)) return null;
  if (expectedInner !== undefined && span.inner !== expectedInner) return null;
  return span;
}

export function applySuggestion(
  md: string,
  id: string,
  action: 'accept' | 'reject',
  expectedInner?: string,
): string {
  const doc = parse(md);
  const span = findSuggestion(doc, id, expectedInner);
  // Declining by returning the input is the convention every other transform here keeps
  // (editComment, removeComment): App.save() reads an unchanged document as "the mark was
  // not what the sidebar took it for" and says so, which is all a throw could achieve.
  if (span === null) return md;
  const replacement = resolvedText(span, action);
  const newBody = doc.body.slice(0, span.start) + replacement + doc.body.slice(span.end);
  const { [id]: _removedS, ...suggestions } = doc.endmatter.suggestions;
  const { [id]: _removedC, ...comments } = doc.endmatter.comments;
  return rebuild(newBody, { ...doc.endmatter, comments, suggestions }, doc.eol);
}

function holdsMarkup(text: string): boolean {
  return [...CLOSERS, ...OPENERS].some((d) => text.includes(d));
}

/** The change as the sidebar labels it, folded onto one line and clipped. */
function quoteOf(span: SuggestionSpan): string | null {
  const raw =
    span.kind === 'substitution'
      ? `${span.oldText ?? ''} → ${span.newText ?? ''}`
      : `${span.kind === 'insertion' ? '+' : '-'} ${span.inner}`;
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (holdsMarkup(flat)) return null;
  // By code point, so a clip never splits a surrogate pair (an emoji) into a lone half.
  const chars = Array.from(flat);
  return chars.length > QUOTE_MAX ? `${chars.slice(0, QUOTE_MAX).join('')}…` : flat;
}

/**
 * Reject a suggestion and leave the reason where it was: the text the rejection restores is
 * marked with a `user` comment saying what was turned down and why, so an agent reading the
 * file — or woken by `inkmark wait` — learns the why, which a bare reject never tells it.
 * One transform rather than a reject followed by `insertComment`: two saves would leave the
 * document half-done if the second failed, and the offsets would move between them.
 *
 * Declines (returns `md` and a null id) wherever the result could not be read back as that
 * one comment: the mark is not a suggestion, it no longer holds `expectedInner`, or the
 * comment would land against a neighbouring mark and be read as that mark's note.
 */
export function rejectSuggestionWithComment(
  md: string,
  id: string,
  reason: string,
  author: string,
  at: string,
  expectedInner?: string,
): { md: string; id: string | null } {
  const why = reason.trim();
  if (why.length === 0) throw new Error('comment body may not be empty');
  // The note sits in the body, inside a paragraph a line break would split.
  if (/[\r\n]/.test(why)) throw new Error('comment may not contain a line break');
  assertSafe(why, 'comment');

  const doc = parse(md);
  const span = findSuggestion(doc, id, expectedInner);
  if (span === null) return { md, id: null };

  const cid = nextId(doc, 'c');
  const quote = quoteOf(span);
  const note = `{>>${quote === null ? 'Rejected' : `Rejected "${quote}"`}: ${why}<<}{#${cid}}`;
  const restored = resolvedText(span, 'reject');
  // A restored text that holds markup of its own cannot be wrapped: its delimiters would end
  // the highlight early. The note then stands just after it, like an insertion's has to.
  const wrap = restored !== '' && !holdsMarkup(restored);
  const replacement = wrap ? `{==${restored}==}${note}` : `${restored}${note}`;
  const newBody = doc.body.slice(0, span.start) + replacement + doc.body.slice(span.end);

  // Read it back the way the viewer and `live` will. A bare note is paired with whatever mark
  // ends right where it starts, so one landing against a neighbour would quote that mark.
  const spans = tokenize(newBody);
  const index = spans.findIndex((s) => s.id === cid);
  const own = spans[index];
  const before = spans[index - 1];
  const after = spans[index + 1];
  // A mark starting right where the note ends reads its anchor off this note instead of the text
  // it was written against, so its comment would lose what it points at.
  const crowded = own !== undefined && after?.start === own.end;
  const readsBack =
    !crowded && wrap
      ? own?.kind === 'comment' &&
        before?.kind === 'highlight' &&
        before.start === span.start &&
        before.end === own.start &&
        before.inner === restored
      : !crowded && own?.kind === 'comment' && before?.end !== own.start;
  if (!readsBack) return { md, id: null };

  const { [id]: _removedS, ...suggestions } = doc.endmatter.suggestions;
  const { [id]: _removedC, ...rest } = doc.endmatter.comments;
  // Replies an agent hung on the suggestion would point at nothing once it is gone; they are
  // the discussion this comment continues.
  const comments = Object.fromEntries(
    Object.entries(rest).map(([k, v]) => [k, v.re === id ? { ...v, re: cid } : v]),
  );
  comments[cid] = { by: author, at, resolved: false };
  return { md: rebuild(newBody, { ...doc.endmatter, comments, suggestions }, doc.eol), id: cid };
}
