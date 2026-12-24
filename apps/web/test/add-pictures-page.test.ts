// public/scripts/add-pictures.js on its page: choosing, sending one after the other, and sending again what did not get
// there. No DOM library is installed, so the few elements it touches are small stand-ins; the browser specs have the real page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOST, wireAddPictures } from '../public/scripts/add-pictures.js';

class El {
  textContent = '';
  hidden = false;
  disabled = false;
  multiple = false;
  value = '';
  type = '';
  className = '';
  action = '/officer-area/pictures/x/add';
  files: File[] = [];
  dataset: Record<string, string> = {};
  children: El[] = [];
  attributes: Record<string, string> = {};
  found: Record<string, El> = {};
  #on: Record<string, ((event: object) => void)[]> = {};
  querySelector = (what: string) => this.found[what] ?? null;
  append = (...more: El[]) => void this.children.push(...more);
  replaceChildren = (...more: El[]) => void (this.children = more);
  setAttribute = (name: string, value: string) => void (this.attributes[name] = value);
  removeAttribute = (name: string) => void delete this.attributes[name];
  getAttribute = (name: string) => this.attributes[name] ?? null;
  addEventListener = (name: string, run: (event: object) => void) => void (this.#on[name] ??= []).push(run);
  fire(name: string) {
    const event = { preventDefault: vi.fn() };
    this.#on[name]?.forEach((run) => run(event));
    return event;
  }
}
/** What the site answers, by the file's name; and what was sent. */
function page(answer: (name: string, nth: number) => [number, object], place: () => Promise<Response> = () => Promise.resolve(Response.json({ state: 'free' }))) {
  const fetched = vi.fn(place);
  vi.stubGlobal('fetch', fetched);
  const [form, input, list, status, button, one, more, many, view] = Array.from({ length: 9 }, () => new El()) as [El, El, El, El, El, El, El, El, El];
  many.attributes['data-many'] = 'Choose your pictures';
  more.attributes['hidden'] = '';
  form.found = { 'input[type="file"]': input, '[data-add-list]': list, '[data-add-status]': status, 'button[type="submit"]': button, '[data-one]': one, '[data-more]': more, '[data-many]': many };
  const sent: string[] = [];
  const seen: { leaving: boolean }[] = [];
  vi.stubGlobal('XMLHttpRequest', class {
    upload: { onprogress?: (event: object) => void; onload?: () => void } = {};
    onloadend = () => {};
    status = 0;
    responseText = '';
    open = () => {};
    setRequestHeader = () => {};
    send(body: FormData) {
      const name = (body.get('picture') as File).name;
      sent.push(name);
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      this.upload.onload?.();
      seen.push({ leaving: view.fire('beforeunload').preventDefault.mock.calls.length > 0 });
      const [status_, json] = answer(name, sent.filter((s) => s === name).length);
      this.status = status_;
      this.responseText = JSON.stringify(json);
      queueMicrotask(() => this.onloadend());
    }
  });
  form.found['[data-add-again]'] = Object.assign(new El(), { hidden: true });
  const signIn = (form.found['[data-add-sign-in]'] = Object.assign(new El(), { hidden: true }));
  const next = (form.found['[data-add-next]'] = Object.assign(new El(), { hidden: true }));
  const doc = { querySelector: () => form, createElement: () => new El(), defaultView: view };
  wireAddPictures(doc as unknown as Document);
  const choose = async (...names: string[]) => {
    input.files = names.map((name) => new File(['x'], name));
    form.fire('submit');
    await vi.waitFor(() => expect(button.disabled).toBe(false));
  };
  const lines = () => list.children.map((row) => row.children.slice(0, 2).map((c) => c.textContent).join(': '));
  const again = () => form.found['[data-add-again]']!;
  return { form, input, list, status, button, one, more, many, view, sent, seen, choose, lines, again, fetched, signIn, next };
}
const ADDED: [number, object] = [201, { state: 'added', text: 'Added.' }];
const SIGN_IN: [number, object] = [401, { state: 'sign_in', text: 'Your sign-in has run out.' }];
afterEach(() => vi.unstubAllGlobals());

describe('the page for sending pictures', () => {
  it('takes several once the script runs, and says so', () => {
    const p = page(() => ADDED);
    expect([p.input.multiple, p.many.textContent, p.one.attributes['hidden'], p.more.attributes['hidden']]).toEqual([true, 'Choose your pictures', '', undefined]);
  });
  it('asks for a picture when none is chosen, and sends nothing', () => {
    const p = page(() => ADDED);
    p.form.fire('submit');
    expect(p.status.textContent).toBe('Choose a picture first, then press Send.');
    expect(p.sent).toEqual([]);
  });
  it('says how many are chosen, as the field has no room for a name at large text', () => {
    const p = page(() => ADDED);
    const said = [2, 1, 0].map((n) => {
      p.input.files = Array.from({ length: n }, () => new File(['x'], 'a.jpg'));
      p.input.fire('change');
      return p.status.textContent;
    });
    expect(said).toEqual(['2 pictures chosen. Press Send.', '1 picture chosen. Press Send.', '']);
  });
  it('sends each, with a line of its own, and warns against leaving only while it sends', async () => {
    const p = page(() => ADDED);
    await p.choose('a.jpg', 'b.jpg');
    expect(p.sent).toEqual(['a.jpg', 'b.jpg']);
    expect(p.lines()).toEqual(['a.jpg: Added.', 'b.jpg: Added.']);
    expect(p.status.textContent).toBe('2 of 2 added.');
    expect(p.again().hidden).toBe(true);
    expect(p.seen).toEqual([{ leaving: true }, { leaving: true }]);
    expect(p.view.fire('beforeunload').preventDefault).not.toHaveBeenCalled();
  });
  it('keeps every line when the rest is sent again, and sends only what is not there yet', async () => {
    let signedIn = false;
    const p = page((name) => (name === 'a.jpg' || signedIn ? ADDED : SIGN_IN));
    await p.choose('a.jpg', 'b.jpg', 'c.jpg');
    expect(p.lines()).toHaveLength(3);
    expect(p.again()).toMatchObject({ hidden: false, textContent: 'Send the other 2 again' });
    signedIn = true;
    p.again().fire('click');
    await vi.waitFor(() => expect(p.lines()).toEqual(['a.jpg: Added.', 'b.jpg: Added.', 'c.jpg: Added.']));
    await vi.waitFor(() => expect(p.button.disabled).toBe(false));
    expect(p.sent.filter((name) => name === 'a.jpg')).toHaveLength(1);
    expect(p.again().hidden).toBe(true);
  });
  it('does not offer again a picture that was refused for what it is', async () => {
    const p = page(() => [400, { state: 'problem', text: 'It was not added: damaged.' }]);
    await p.choose('a.jpg');
    expect(p.again().hidden).toBe(true);
  });
  it('shows the way on once a picture is in the set, now or before, and keeps it', async () => {
    const p = page((name) => (name === 'a.jpg' ? ADDED : name === 'b.jpg' ? [200, { state: 'already', text: 'x' }] : [400, { state: 'problem', text: 'x' }]));
    await p.choose('c.jpg');
    expect(p.next.hidden).toBe(true);
    await p.choose('b.jpg');
    expect(p.next.hidden).toBe(false);
    await p.choose('c.jpg');
    expect(p.next.hidden).toBe(false);
  });
  it('names the one that is left', async () => {
    const p = page((_name, nth) => (nth === 1 ? SIGN_IN : ADDED));
    await p.choose('b.jpg');
    expect(p.again().textContent).toBe('Send b.jpg again');
  });
  it('asks the page itself, whose answer nothing keeps, and sends nothing when there is none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    for (const place of [() => Promise.reject(new TypeError('no network')), () => Promise.resolve(new Response('<!doctype html>', { status: 404 }))]) {
      const p = page(() => ADDED, place);
      p.input.files = [new File(['x'], 'a.jpg')];
      p.form.fire('submit');
      await vi.runAllTimersAsync();
      expect(p.fetched).toHaveBeenCalledWith('/officer-area/pictures/x/add', expect.objectContaining({ headers: { Accept: 'application/json' }, cache: 'no-store' }));
      expect(p.sent).toEqual([]);
      expect(p.again()).toMatchObject({ hidden: false, textContent: 'Send a.jpg again' });
    }
    vi.useRealTimers();
  });
  it('shows how to sign in and keep the chosen pictures when the sign-in has run out, sends none, and all once it is back', async () => {
    let place: object = { state: 'sign_in', text: 'Your sign-in has run out.' };
    const p = page(() => ADDED, () => Promise.resolve(Response.json(place, { status: 401 })));
    expect(p.signIn.hidden).toBe(true);
    await p.choose('a.jpg', 'b.jpg');
    expect(p.sent).toEqual([]);
    expect(p.signIn.hidden).toBe(false);
    expect(p.status.textContent).toBe('0 of 2 added. 2 need another look: see the list below.');
    place = { state: 'free' };
    p.again().fire('click');
    expect(p.signIn.hidden).toBe(true);
    await vi.waitFor(() => expect(p.lines()).toEqual(['a.jpg: Added.', 'b.jpg: Added.']));
  });
  it('offers again what only the moment refused', async () => {
    const p = page((_name, nth) => (nth === 1 ? [503, { state: 'again', text: 'It was not added: try again in a minute.' }] : ADDED));
    await p.choose('a.jpg');
    expect(p.again()).toMatchObject({ hidden: false, textContent: 'Send a.jpg again' });
  });
  it('takes ten at a time, and says how many are left to choose', async () => {
    const p = page(() => ADDED);
    await p.choose(...Array.from({ length: MOST + 2 }, (_unused, n) => `${n}.jpg`));
    expect(p.sent).toHaveLength(MOST);
    await vi.waitFor(() => expect(p.status.textContent).toContain('You chose 12. Choose the other 2 now and press Send again.'));
  });
  it('leaves a page alone that has no such form', () => {
    expect(() => wireAddPictures({ querySelector: () => null } as unknown as Document)).not.toThrow();
  });
});
