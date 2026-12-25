// public/scripts/sign-out-button.js: once Sign out is pressed, its button says so and takes no further press; it
// works again when the page is shown again (the back button), or after ten seconds, as when the reader chose to
// stay on the page. Without the script the form posts each time, and the server gives the same answer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wireSignOut } from '../public/scripts/sign-out-button.js';

class Button {
  /** Its words' parts, as the page wrote them. */
  childNodes: unknown[];
  constructor(...parts: string[]) {
    this.childNodes = parts;
  }
  get textContent() {
    return this.childNodes.join('');
  }
  set textContent(words: string) {
    this.childNodes = [words];
  }
  replaceChildren(...parts: unknown[]) {
    this.childNodes = parts;
  }
  readonly attributes = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
}

function page() {
  // The wide screen's row and the narrower one's menu each have the form.
  // Each gets its own words back, in their parts; the signed-out page's form has others.
  const buttons = [new Button('Sign out'), new Button('Sign out of the ', 'sign-in', ' page too')];
  const doc = new (class extends EventTarget {
    querySelectorAll(sel: string) {
      return sel === 'form[action^="/sign-out"] button' ? buttons : [];
    }
  })();
  const win = new EventTarget();
  wireSignOut(doc as never, win as never);
  /** @returns whether the browser goes on to send the form */
  const submit = (action: string) => {
    const event = new Event('submit', { cancelable: true });
    Object.defineProperty(event, 'target', { value: { getAttribute: () => action } });
    doc.dispatchEvent(event);
    return !event.defaultPrevented;
  };
  const shown = (persisted: boolean) => win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  return { buttons, submit, shown, state: () => buttons.map((b) => `${b.textContent}|${b.attributes.get('aria-disabled') ?? ''}`) };
}
const READY = ['Sign out|', 'Sign out of the sign-in page too|'];
const PRESSED = ['Signing out...|true', 'Signing out...|true'];

describe('the Sign out button', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('sends the first press, says "Signing out...", and takes no other', () => {
    const p = page();
    expect(p.submit('/sign-out')).toBe(true);
    expect(p.state()).toEqual(PRESSED);
    expect([p.submit('/sign-out'), p.submit('/sign-out')]).toEqual([false, false]);
  });

  it('does the same for the signed-out page’s button', () => {
    const p = page();
    expect(p.submit('/sign-out?sign-in-page')).toBe(true);
    expect(p.state()).toEqual(PRESSED);
    expect(p.submit('/sign-out?sign-in-page')).toBe(false);
  });

  it('leaves every other form alone, before and after', () => {
    const p = page();
    expect(p.submit('/prefs')).toBe(true);
    expect(p.state()).toEqual(READY);
    p.submit('/sign-out');
    expect(p.submit('/prefs')).toBe(true);
  });

  it('works again when the page comes back as it was left; an ordinary first showing changes nothing', () => {
    const p = page();
    p.submit('/sign-out');
    p.shown(false);
    expect(p.state()).toEqual(PRESSED);
    p.shown(true);
    expect(p.state()).toEqual(READY);
    expect(p.buttons[1]!.childNodes).toEqual(['Sign out of the ', 'sign-in', ' page too']);
    expect(p.submit('/sign-out')).toBe(true);
    expect(p.state()).toEqual(PRESSED);
  });

  it('works again after ten seconds on the same page, counted from the last press sent', () => {
    const p = page();
    p.submit('/sign-out');
    vi.advanceTimersByTime(9_000);
    p.shown(true);
    p.submit('/sign-out');
    vi.advanceTimersByTime(9_999);
    expect(p.state()).toEqual(PRESSED);
    vi.advanceTimersByTime(1);
    expect(p.state()).toEqual(READY);
    expect(p.submit('/sign-out')).toBe(true);
  });

  it('is wired on every page', async () => {
    const doc = Object.assign(new EventTarget(), { querySelectorAll: () => [], querySelector: () => null });
    const listened = vi.spyOn(doc, 'addEventListener');
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', new EventTarget());
    vi.resetModules();
    await import('../public/scripts/account-menu.js');
    expect(listened.mock.calls.filter(([type]) => type === 'submit')).toHaveLength(2);
  });
});
