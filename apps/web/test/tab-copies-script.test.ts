// public/scripts/tab-copies.js: the unsent text and answers an officer's pages keep in the tab
// (editor.js, review.js) carry a short tag of the person they belong to. A page opened signed in drops
// everybody else's, and Sign out drops them all. Signed out, nothing is dropped: the same person finds
// their text again after a sign-in that ran out. Here it runs against small stand-ins.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keptKey, wireTabCopies } from '../public/scripts/tab-copies.js';
import { personTag } from '../server/person.mjs';
import { draftKey, reviewKey } from '../src/lib/editor/writer';

const ITEM = 'c0000000-0000-4000-8000-000000000001';
const HASH = 'ab'.repeat(32);
const [ALEX, JO] = [personTag('made-up-subject-alex'), personTag('made-up-subject-jo')];

/** A tab's storage, in the browser's own shape: keys are read by position, which moves as entries go. */
class Tab {
  readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

const filled = () => {
  const tab = new Tab();
  for (const key of [draftKey(ITEM, ALEX), reviewKey(ITEM, HASH, ALEX), 'another-feature', draftKey(ITEM, JO), reviewKey(ITEM, HASH, JO), `nwfl-draft:${ITEM}`, `nwfl-review:${ITEM}:abc`]) tab.map.set(key, 'x');
  return tab;
};

function page(person: string | undefined) {
  return new (class extends EventTarget {
    querySelector(sel: string) {
      return sel === '[data-person]' && person !== undefined ? { dataset: { person } } : null;
    }
  })();
}

function submit(doc: EventTarget, action: string | null) {
  const event = new Event('submit');
  Object.defineProperty(event, 'target', { value: { getAttribute: () => action } });
  doc.dispatchEvent(event);
}

describe('the tag of a person', () => {
  it('is short, the same each time, another for another person, and never the subject itself', () => {
    expect(ALEX).toMatch(/^[0-9a-f]{16}$/);
    expect(personTag('made-up-subject-alex')).toBe(ALEX);
    expect(JO).not.toBe(ALEX);
  });

  it('is in both kinds of key', () => {
    expect(draftKey(ITEM, ALEX)).toBe(`nwfl-draft:${ALEX}:${ITEM}`);
    expect(reviewKey(ITEM, HASH, ALEX)).toBe(`nwfl-review:${ALEX}:${ITEM}:abababababababab`);
  });
});

describe('the copies kept in a tab', () => {
  it('a page opened signed in keeps that person’s and drops everybody else’s, and those with no person', () => {
    const tab = filled();
    wireTabCopies(page(JO) as never, () => tab);
    expect([...tab.map.keys()]).toEqual(['another-feature', draftKey(ITEM, JO), reviewKey(ITEM, HASH, JO)]);
  });

  it('a page opened signed out drops nothing: the same person finds the text again', () => {
    const tab = filled();
    wireTabCopies(page(undefined) as never, () => tab);
    expect(tab.map.size).toBe(7);
    wireTabCopies(page(ALEX) as never, () => tab);
    expect([...tab.map.keys()]).toEqual([draftKey(ITEM, ALEX), reviewKey(ITEM, HASH, ALEX), 'another-feature']);
  });

  it.each(['/sign-out', '/sign-out?sign-in-page'])('Sign out (%s) drops both kinds, whoever’s they are; no other form does', (action) => {
    const tab = filled();
    const doc = page(ALEX);
    wireTabCopies(doc as never, () => tab);
    submit(doc, '/prefs');
    submit(doc, null);
    expect(tab.map.size).toBe(3);
    submit(doc, action);
    expect([...tab.map.keys()]).toEqual(['another-feature']);
  });

  it('says nothing when the browser will not give its storage', () => {
    const doc = page(ALEX);
    const refuse = () => {
      throw new Error('SecurityError');
    };
    expect(() => wireTabCopies(doc as never, refuse)).not.toThrow();
    expect(() => submit(doc, '/sign-out')).not.toThrow();
    expect(keptKey(refuse, 'nwfl-draft:', ITEM)).toBe('');
  });

  it('finds the one key an item’s text is under, when the page does not know the person', () => {
    const tab = new Tab();
    expect(keptKey(() => tab, 'nwfl-draft:', ITEM)).toBe('');
    tab.map.set('another-feature', 'x');
    tab.map.set(draftKey('c0000000-0000-4000-8000-000000000002', ALEX), 'x');
    expect(keptKey(() => tab, 'nwfl-draft:', ITEM)).toBe('');
    tab.map.set(draftKey(ITEM, ALEX), 'x');
    expect(keptKey(() => tab, 'nwfl-draft:', ITEM)).toBe(draftKey(ITEM, ALEX));
    expect(keptKey(() => tab, 'nwfl-draft:', '')).toBe('');
  });
});

describe('in a browser', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('wires every page with the tab’s sessionStorage', async () => {
    const tab = filled();
    vi.stubGlobal('window', { sessionStorage: tab });
    vi.stubGlobal('document', page(JO));
    vi.resetModules();
    await import('../public/scripts/tab-copies.js');
    expect(tab.map.size).toBe(3);
  });
});
