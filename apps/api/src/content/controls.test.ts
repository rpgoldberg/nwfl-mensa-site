// The site's one text-control rule (NEWS-RENDER N3): what the save path refuses (PR2a reuses it) and what
// the renderer removes as its backstop.
import { describe, expect, it } from 'vitest';
import { normaliseText, refusedCharacter } from './controls.js';

const C0 = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)).join('');
const C1 = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(0x80 + i)).join('');
const OVERRIDES = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';

describe('refusedCharacter (the save rule, A2)', () => {
  it('names the first C0 or C1 control but tab and newline, DEL, or bidi embedding, override or isolate', () => {
    for (const ch of `${C0}\u007f${C1}${OVERRIDES}`) {
      const expected = ch === '\t' || ch === '\n' ? null : (ch.codePointAt(0) as number);
      expect(refusedCharacter(`ok ${ch} ok`), `U+${(ch.codePointAt(0) as number).toString(16)}`).toBe(expected);
    }
    expect(refusedCharacter('a\u202eb\u0000')).toBe(0x202e);
  });

  it('allows everything else: the bidi marks, joiners, line and paragraph separators, BOM, any script, emoji', () => {
    expect(refusedCharacter('a\u200eb\u200fc\u061cd \u200d\u200c \u2028\u2029 \ufeff Zoë 中 ע \u{1f989}\t\n')).toBeNull();
  });
});

describe('Unicode tag characters (N8)', () => {
  const TAGS = '\u{e0001}\u{e0020}\u{e0041}\u{e007f}';
  it('are allowed at save, like U+FEFF', () => {
    expect(refusedCharacter(`a${TAGS}b`)).toBeNull();
  });
  it('are removed at render: invisible on the page, they would sit in the PDF text layer', () => {
    expect(normaliseText(`a${TAGS}b`)).toBe('ab');
    expect(normaliseText('\u{e0080}')).toBe('\u{e0080}');
  });
});

describe('normaliseText (the render backstop, item 1)', () => {
  it('removes what the save rule refuses', () => {
    expect(normaliseText(`a${C0}b\u007fc${C1}d${OVERRIDES}e`)).toBe('a\t\nbcde');
  });

  it('removes a carriage return, so a pasted CRLF leaves its newline', () => {
    expect(normaliseText('one\r\ntwo')).toBe('one\ntwo');
  });

  it('removes U+FEFF too: Typst refuses it in a PDF/UA document', () => {
    expect(normaliseText('\ufeffa\ufeffb')).toBe('ab');
  });

  it('keeps the bidi marks (alone they reorder nothing), U+2028 and U+2029 (set as line breaks), and everything else', () => {
    const kept = 'a\u200eb\u200fc\u061cd \u2028 \u2029 Zoë e\u0301 中文 עב \u{1f989} \u{1f469}\u200d\u{1f469} a\u00a0b a\u200bb \t';
    expect(normaliseText(kept)).toBe(kept);
  });
});
