// public/scripts/add-pictures.js on its page: choosing, sending one after the other, and sending again what did not get
// there. No DOM library is installed, so the few elements it touches are small stand-ins; the browser specs have the real page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOST, wireAddPictures } from '../public/scripts/add-pictures.js';

class El {
  textContent = '';
  hidden = false;
  disabled = false;
  multiple = false;
  /** As in a file field: emptied, it holds no file any more. */
  set value(_to: string) {
    this.files = [];
  }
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
  const done = (form.found['[data-add-done]'] = Object.assign(new El(), { hidden: true }));
  const doc = { querySelector: () => form, createElement: () => new El(), defaultView: view };
  wireAddPictures(doc as unknown as Document);
  const choose = async (...names: string[]) => {
    // The same file chosen twice has the same date.
    input.files = names.map((name) => new File(['x'], name, { lastModified: 1 }));
    form.fire('submit');
    await vi.waitFor(() => expect(button.disabled).toBe(false));
  };
  const lines = () => list.children.map((row) => row.children.slice(0, 2).map((c) => c.textContent).join(': '));
  const again = () => form.found['[data-add-again]']!;
  return { form, input, list, status, button, one, more, many, view, sent, seen, choose, lines, again, fetched, signIn, next, done };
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
    const said = [MOST + 2, MOST, 2, 1, 0].map((n) => {
      p.input.files = Array.from({ length: n }, () => new File(['x'], 'a.jpg'));
      p.input.fire('change');
      return p.status.textContent;
    });
    expect(said).toEqual(['12 pictures chosen, but only 10 go at a time. Press Send for the first 10.', '10 pictures chosen. Press Send.', '2 pictures chosen. Press Send.', '1 picture chosen. Press Send.', '']);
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
  describe('the way on', () => {
    const IN = (open: boolean, state = 'added'): [number, object] => [200, { state, text: 'x', open }];
    const shown = (p: ReturnType<typeof page>) => [!p.next.hidden && 'next', !p.done.hidden && 'done'].filter(Boolean);
    it('stands there once a picture is in the set, and stays when one is refused for what it is', async () => {
      const p = page((name) => (name === 'bad.jpg' ? [400, { state: 'problem', text: 'x' }] : IN(true)));
      await p.choose('bad.jpg');
      expect(shown(p)).toEqual([]);
      await p.choose('a.jpg');
      expect(shown(p)).toEqual(['next']);
      await p.choose('bad.jpg');
      expect(shown(p)).toEqual(['next']);
    });
    it('is back to the set when no question is open', async () => {
      const p = page((name) => IN(name === 'new.jpg', name === 'new.jpg' ? 'added' : 'already'));
      await p.choose('a.jpg');
      expect(shown(p)).toEqual(['done']);
      await p.choose('new.jpg');
      expect(shown(p)).toEqual(['next']);
    });
    it('is not there while a picture has to be sent again', async () => {
      const p = page((name, nth) => (name === 'b.jpg' && nth === 1 ? [503, { state: 'again', text: 'x' }] : IN(true)));
      await p.choose('a.jpg', 'b.jpg');
      expect([shown(p), p.again().hidden]).toEqual([[], false]);
      p.again().fire('click');
      await vi.waitFor(() => expect(shown(p)).toEqual(['next']));
      expect(p.again().hidden).toBe(true);
    });
    it('is not there while chosen pictures are not sent, or while they go', async () => {
      const seen: unknown[] = [];
      const p: ReturnType<typeof page> = page(() => (seen.push(shown(p)), IN(true)));
      await p.choose('a.jpg');
      p.input.files = [new File(['x'], 'b.jpg')];
      p.input.fire('change');
      expect(shown(p)).toEqual([]);
      p.input.files = [];
      p.input.fire('change');
      expect(shown(p)).toEqual(['next']);
      await p.choose('b.jpg');
      expect(seen).toEqual([[], []]);
    });
    it('keeps an unsent picture in the list, and to be sent, when others are chosen; one chosen again stands there once', async () => {
      let off = true;
      const p = page((name) => (off && name !== 'c.jpg' ? [503, { state: 'again', text: 'Later.' }] : IN(true)));
      await p.choose('a.jpg', 'b.jpg');
      await p.choose('c.jpg');
      expect(p.lines()).toEqual(['a.jpg: Later.', 'b.jpg: Later.', 'c.jpg: x']);
      expect([shown(p), p.again().textContent]).toEqual([[], 'Send the other 2 again']);
      off = false;
      await p.choose('b.jpg');
      expect(p.lines()).toEqual(['a.jpg: Later.', 'b.jpg: x']);
      expect([shown(p), p.again().textContent]).toEqual([[], 'Send a.jpg again']);
      p.again().fire('click');
      await vi.waitFor(() => expect(shown(p)).toEqual(['next']));
    });
  });
  // After every step the sentence, the field and the buttons say the same: what is sent, chosen, left, and where to go.
  describe('tells one story, whatever is pressed', () => {
    const TWELVE = Array.from({ length: MOST + 2 }, (_unused, n) => `${n}.jpg`);
    const OTHERS = ' You chose 12. Choose the other 2 now and press Send again.';
    /** The words of the page, how many files the field holds, what "again" offers, and the way on. */
    type Story = [says: string, field: number, again: string, way: '' | 'next' | 'done'];
    type Step = ['choose' | 'send' | 'again', string[], Story];
    const steps: [string, string[], Step[]][] = [
      ['others chosen, then the unsent one again: the others stay chosen', ['a.jpg'], [
        ['choose', ['a.jpg'], ['1 picture chosen. Press Send.', 1, '', '']],
        ['send', [], ['0 of 1 added. 1 needs another look: see the list below.', 0, 'Send a.jpg again', '']],
        ['choose', ['b.jpg', 'c.jpg'], ['2 pictures chosen. Press Send.', 2, 'Send a.jpg again', '']],
        ['again', [], ['1 of 1 added. 2 pictures chosen. Press Send.', 2, '', '']],
        ['send', [], ['2 of 2 added.', 0, '', 'next']],
      ]],
      ['too many chosen, and one of them unsent', ['3.jpg'], [
        ['choose', TWELVE, ['12 pictures chosen, but only 10 go at a time. Press Send for the first 10.', 12, '', '']],
        ['send', [], [`9 of 10 added. 1 needs another look: see the list below.${OTHERS}`, 0, 'Send 3.jpg again', '']],
        ['again', [], [`1 of 1 added.${OTHERS}`, 0, '', 'next']],
        ['choose', TWELVE.slice(MOST), ['2 pictures chosen. Press Send.', 2, '', '']],
        ['choose', [], [OTHERS.trim(), 0, '', 'next']],
        ['choose', TWELVE.slice(MOST), ['2 pictures chosen. Press Send.', 2, '', '']],
        ['send', [], ['2 of 2 added.', 0, '', 'next']],
      ]],
      ['too many chosen, and the others not wanted', [], [
        ['choose', TWELVE, ['12 pictures chosen, but only 10 go at a time. Press Send for the first 10.', 12, '', '']],
        ['send', [], [`10 of 10 added.${OTHERS}`, 0, '', 'next']],
      ]],
      ['the unsent one stays through a send of others, and Send with nothing chosen changes nothing', ['a.jpg'], [
        ['choose', ['a.jpg'], ['1 picture chosen. Press Send.', 1, '', '']],
        ['send', [], ['0 of 1 added. 1 needs another look: see the list below.', 0, 'Send a.jpg again', '']],
        ['choose', ['b.jpg'], ['1 picture chosen. Press Send.', 1, 'Send a.jpg again', '']],
        ['send', [], ['1 of 1 added.', 0, 'Send a.jpg again', '']],
        ['send', [], ['Choose a picture first, then press Send.', 0, 'Send a.jpg again', '']],
        ['again', [], ['1 of 1 added.', 0, '', 'next']],
      ]],
    ];
    it.each(steps)('%s', async (_name, failsOnce, all) => {
      const p = page((name, nth) => (failsOnce.includes(name) && nth === 1 ? [503, { state: 'again', text: 'Later.' }] : [200, { state: 'added', text: 'Added.', open: true }]));
      const picked: string[] = [];
      for (const [n, [what, names, story]] of all.entries()) {
        if (what === 'choose') {
          p.input.files = names.map((name) => new File(['x'], name));
          p.input.fire('change');
        } else {
          if (what === 'send') picked.push(...p.input.files.slice(0, MOST).map((file) => file.name));
          if (what === 'send') p.form.fire('submit');
          else p.again().fire('click');
          await vi.waitFor(() => expect(p.button.disabled).toBe(false));
          await Promise.resolve();
        }
        const told: Story = [p.status.textContent, p.input.files.length, p.again().hidden ? '' : p.again().textContent, p.next.hidden ? (p.done.hidden ? '' : 'done') : 'next'];
        expect(told, `step ${n + 1}, ${what}`).toEqual(story);
      }
      // Every picture sent for was sent, once, and once more where it had to be.
      expect([...p.sent].sort()).toEqual([...picked, ...failsOnce].sort());
    });
  });
  it.each([
    ['the same one', { name: 'a.jpg', bytes: 'x', date: 1 }, ['a.jpg']],
    ['another name', { name: 'b.jpg', bytes: 'x', date: 1 }, ['a.jpg', 'b.jpg']],
    ['another size', { name: 'a.jpg', bytes: 'xy', date: 1 }, ['a.jpg', 'a.jpg']],
    ['another date', { name: 'a.jpg', bytes: 'x', date: 2 }, ['a.jpg', 'a.jpg']],
  ])('knows an unsent picture that is chosen again by name, size and date: %s', async (_label, { name, bytes, date }, rows) => {
    const p = page(() => [503, { state: 'again', text: 'Later.' }]);
    const send = async (file: File) => {
      p.input.files = [file];
      p.form.fire('submit');
      await vi.waitFor(() => expect(p.button.disabled).toBe(false));
    };
    await send(new File(['x'], 'a.jpg', { lastModified: 1 }));
    await send(new File([bytes], name, { lastModified: date }));
    expect(p.list.children.map((row) => row.children[0]!.textContent)).toEqual(rows);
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
