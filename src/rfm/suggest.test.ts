import { describe, expect, it } from 'vitest';
import { anchorText, noteFor, parse } from './parse.js';
import { applySuggestion, rejectSuggestionWithComment } from './suggest.js';

const sub = 'say {~~old~>new~~}{#s1} now\n\n---\nsuggestions:\n  s1:\n    by: user\n    at: t\n';

describe('applySuggestion', () => {
  it('accept substitution → new text, endmatter dropped entirely', () => {
    const out = applySuggestion(sub, 's1', 'accept');
    expect(out).toContain('say new now');
    expect(out).not.toContain('---');
    expect(out).not.toContain('{}');
  });

  it('reject substitution → old text', () => {
    expect(applySuggestion(sub, 's1', 'reject')).toContain('say old now');
  });

  it('accept insertion keeps text; reject insertion drops it', () => {
    const ins = 'a {++b++}{#s1} c\n\n---\nsuggestions:\n  s1:\n    by: user\n    at: t\n';
    expect(applySuggestion(ins, 's1', 'accept')).toContain('a b c');
    expect(applySuggestion(ins, 's1', 'reject')).toContain('a  c');
  });

  it('accept deletion removes text; reject deletion keeps it', () => {
    const del = 'keep {--gone--}{#s1} text\n\n---\nsuggestions:\n  s1:\n    by: user\n    at: t\n';
    expect(applySuggestion(del, 's1', 'accept')).toContain('keep  text');
    expect(applySuggestion(del, 's1', 'reject')).toContain('keep gone text');
  });

  it('returns input unchanged when id is absent', () => {
    expect(applySuggestion(sub, 'nonexistent', 'accept')).toBe(sub);
  });

  it('applying s1 leaves s2 intact in endmatter, s1 is gone', () => {
    const two =
      'a {++b++}{#s1} c {--d--}{#s2} e\n\n---\nsuggestions:\n  s1:\n    by: user\n    at: t\n  s2:\n    by: user\n    at: t\n';
    const out = applySuggestion(two, 's1', 'accept');
    const doc = parse(out);
    expect(doc.endmatter.suggestions['s2']).toBeDefined();
    expect(doc.endmatter.suggestions['s1']).toBeUndefined();
  });

  it('writes the surviving endmatter as one closed block', () => {
    const two =
      'a {++b++}{#s1} c {--d--}{#s2} e\n\n---\nsuggestions:\n  s1:\n    by: user\n    at: t\n  s2:\n    by: user\n    at: t\n';
    expect(applySuggestion(two, 's1', 'accept')).toBe(
      'a b c {--d--}{#s2} e\n\n---\nsuggestions:\n  s2:\n    by: user\n    at: t\n---\n',
    );
  });

  // Any id an agent numbered `sN` reaches applySuggestion, and a comment or a highlight
  // resolves to its own inner text — so without the guard the note lands in the body.
  it('declines a comment span numbered as a suggestion, byte for byte', () => {
    const md = 'hi {>>note<<}{#s1} there\n';
    expect(applySuggestion(md, 's1', 'accept')).toBe(md);
    expect(applySuggestion(md, 's1', 'reject')).toBe(md);
  });

  it('declines a highlight span numbered as a suggestion', () => {
    const md = 'hi {==sel==}{#s1} there\n';
    expect(applySuggestion(md, 's1', 'accept')).toBe(md);
  });

  it('declines a comment id listed under suggestions in the endmatter', () => {
    const md = 'hi {>>note<<}{#c1} there\n\n---\nsuggestions:\n  c1:\n    by: user\n    at: t\n';
    expect(applySuggestion(md, 'c1', 'accept')).toBe(md);
  });

  it('declines when the mark no longer holds what the caller saw', () => {
    expect(applySuggestion(sub, 's1', 'accept', 'old~>other')).toBe(sub);
    expect(applySuggestion(sub, 's1', 'accept', 'old~>new')).toContain('say new now');
  });
});

function entry(id: string): string {
  return `  ${id}:\n    by: AI\n    at: t\n`;
}
function withSuggestion(body: string, extra = ''): string {
  return `${body}\n\n---\n${extra}suggestions:\n${entry('s1')}`;
}

describe('rejectSuggestionWithComment', () => {
  function reject(md: string, reason = 'too vague'): { md: string; id: string | null } {
    return rejectSuggestionWithComment(md, 's1', reason, 'user', 'T');
  }

  it('restores a substitution’s old text and marks it with the reason', () => {
    const out = reject(withSuggestion('say {~~old~>new~~}{#s1} now'));
    expect(out.id).toBe('c1');
    expect(out.md).toBe(
      'say {==old==}{>>Rejected "old → new": too vague<<}{#c1} now\n\n---\ncomments:\n  c1:\n    by: user\n    at: T\n    resolved: false\n---\n',
    );
  });

  it('keeps a rejected deletion’s text and marks it', () => {
    const out = reject(withSuggestion('keep {--gone--}{#s1} text'));
    expect(out.md).toContain('keep {==gone==}{>>Rejected "- gone": too vague<<}{#c1} text');
  });

  it('leaves a bare note where a rejected insertion would have gone', () => {
    const out = reject(withSuggestion('a {++b++}{#s1} c'));
    expect(out.md).toContain('a {>>Rejected "+ b": too vague<<}{#c1} c');
  });

  it('is read back as one comment on the restored text', () => {
    const doc = parse(reject(withSuggestion('say {~~old~>new~~}{#s1} now')).md);
    expect(noteFor(doc, 'c1')).toBe('Rejected "old → new": too vague');
    expect(anchorText(doc, 'c1')).toBe('old');
    expect(doc.endmatter.suggestions).toEqual({});
  });

  it('numbers the comment after every id already in use', () => {
    const md = withSuggestion('x {>>n<<}{#c4} {~~a~>b~~}{#s1}', `comments:\n${entry('c4')}`);
    expect(reject(md).id).toBe('c5');
  });

  it('moves replies on the suggestion onto the new comment', () => {
    const md = withSuggestion(
      'say {~~old~>new~~}{#s1} now',
      'comments:\n  c1:\n    by: AI\n    re: s1\n    at: t\n    body: "why this"\n',
    );
    const out = reject(md);
    expect(out.id).toBe('c2');
    expect(parse(out.md).endmatter.comments['c1']?.re).toBe('c2');
  });

  it('folds and clips a long change in the quote', () => {
    const long = 'x'.repeat(80);
    const out = reject(withSuggestion(`a {--${long}\nmore--}{#s1} b`));
    expect(out.md).toContain(`Rejected "- ${'x'.repeat(58)}…": too vague`);
  });

  it('drops the quote when the change holds a delimiter', () => {
    const out = reject(withSuggestion('a {~~x<<}y~>z~~}{#s1} b'));
    expect(out.md).toContain('x<<}y{>>Rejected: too vague<<}{#c1}');
  });

  it('does not wrap restored text that holds markup of its own', () => {
    const out = reject(withSuggestion('a {--p ==} q--}{#s1} b'));
    expect(out.md).toContain('a p ==} q{>>Rejected: too vague<<}{#c1} b');
  });

  it('declines a note that would land against a neighbouring mark', () => {
    const md = withSuggestion('a {==x==}{++y++}{#s1} b');
    expect(reject(md)).toEqual({ md, id: null });
  });

  it('declines when a mark starts right where the note would end', () => {
    const md = withSuggestion(
      'a {~~x~>y~~}{#s1}{>>agent note<<}{#c2} b',
      `comments:\n${entry('c2')}`,
    );
    expect(reject(md)).toEqual({ md, id: null });
  });

  it('clips the quote by character, never through an emoji', () => {
    // The first emoji is the 60th character, so a clip by UTF-16 unit would keep half of it.
    const out = reject(withSuggestion(`a {--${'x'.repeat(57)}😀😀--}{#s1} b`));
    expect(out.md).toContain(`Rejected "- ${'x'.repeat(57)}😀…"`);
    expect(out.md).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('declines a mark that is not a suggestion, or no longer the one seen', () => {
    const md = 'hi {>>note<<}{#s1} there\n';
    expect(reject(md)).toEqual({ md, id: null });
    const sub2 = withSuggestion('say {~~old~>new~~}{#s1} now');
    expect(rejectSuggestionWithComment(sub2, 's1', 'r', 'user', 'T', 'old~>else')).toEqual({
      md: sub2,
      id: null,
    });
  });

  it('refuses a reason the body cannot hold', () => {
    const md = withSuggestion('say {~~old~>new~~}{#s1} now');
    expect(() => reject(md, 'two\nlines')).toThrow(/line break/);
    expect(() => reject(md, 'sneaky <<} close')).toThrow(/may not contain/);
    expect(() => reject(md, '   ')).toThrow(/empty/);
  });
});
