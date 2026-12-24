// Progressive enhancement for adding event pictures. Without this file the page sends one picture and comes back. With it
// up to ten may be chosen; they go one after the other, each a request of its own as the page's form is, and each has a line
// that says where it is, in the page's own words. Same-origin module (CSP script-src 'self'), loaded by that page alone.

export const MOST = 10;
/**
 * The site takes one picture at a time, so this asks whether the place is free before it sends one, and waits while it is
 * not. It sends nothing without a clear yes. These are how long it waits between two questions, how often it asks, how often
 * it sends when somebody was quicker, and how many questions in a row may stay without an answer.
 */
export const LOOK_MS = 3_000;
export const LOOKS = 40;
export const TRIES = 3;
const SILENT = 3;
const NO_ANSWER = { state: 'again', text: 'The site did not answer, so this picture was not sent. Try again in a minute.' };
const ASKING = { state: 'waiting', text: 'The site does not answer just now. Asking again.' };
const TURN = { state: 'waiting', text: 'Another picture is being sent just now. Waiting for our turn.' };
const BUSY = { state: 'busy', text: 'Another picture is being sent just now. Try again in a minute.' };
const LARGEST = 20 * 1024 * 1024;
const UNKNOWN = { state: 'unknown', text: 'We could not confirm that this picture was added. Look at the set first. Sending it again never adds it twice.' };

/** @typedef {{ state: string, text: string, open?: boolean }} Line `open`: whether a question of the set is open, said of a picture that is in it. */

/**
 * The site's answer as a line. One that is not the page's own (the connection broke, the edge gave up) says nothing of
 * the picture, so nothing is claimed.
 *
 * @param {number} status @param {string} body
 * @returns {Line}
 */
export function wordsFor(status, body) {
  try {
    const said = JSON.parse(body);
    if (status >= 200 && typeof said?.state === 'string' && typeof said.text === 'string') return { state: said.state, text: said.text, ...(typeof said.open === 'boolean' ? { open: said.open } : {}) };
  } catch {
    // Not the page's answer.
  }
  return UNKNOWN;
}

/**
 * @param {readonly File[]} files
 * @param {{ send(file: File, progress: (part: number) => void): Promise<Line>, ask(): Promise<Line>, show(n: number, line: Line): void, say(text: string): void, pause(ms: number): Promise<void> }} page
 * @returns {Promise<string[]>} what became of each
 */
export async function sendAll(files, { send, ask, show, say, pause }) {
  /** @type {string[]} */
  const states = [];
  files.forEach((_file, n) => show(n, { state: 'waiting', text: 'Waiting' }));
  for (const [n, file] of files.entries()) {
    /** @type {Line} */
    let line;
    if (states.includes('sign_in')) line = { state: 'not_sent', text: 'Not sent yet. Sign in again first.' };
    else if (file.size > LARGEST) line = { state: 'problem', text: 'This file is larger than 20 MB, so it was not sent. Send a smaller copy of the picture.' };
    else {
      if (files.length > 1) say(`Sending picture ${n + 1} of ${files.length}.`);
      let looks = 0;
      const wait = async (/** @type {Line} */ why) => {
        looks++;
        show(n, why);
        await pause(LOOK_MS);
      };
      /** Asks until there is something to go by: `free`, or why this picture cannot go now. */
      const turn = async () => {
        for (let silent = 0; ; ) {
          const said = await ask();
          silent = said.state === 'unclear' ? silent + 1 : 0;
          if (silent >= SILENT) return NO_ANSWER;
          if (said.state !== 'busy' && said.state !== 'unclear') return said;
          if (looks >= LOOKS) return BUSY;
          await wait(said.state === 'busy' ? TURN : ASKING);
        }
      };
      for (let tries = 1; ; tries++) {
        line = await turn();
        if (line.state !== 'free') break;
        show(n, { state: 'sending', text: 'Sending, 0 %' });
        line = await send(file, (part) => show(n, { state: 'sending', text: part < 1 ? `Sending, ${Math.floor(part * 100)} %` : 'Being prepared. This can take a minute.' }));
        if (line.state !== 'busy' || tries >= TRIES) break;
        await wait(TURN);
      }
    }
    show(n, line);
    states.push(line.state);
  }
  const added = states.filter((state) => state === 'added').length;
  const before = states.filter((state) => state === 'already').length;
  const rest = states.length - added - before;
  const all = ` of ${states.length}`;
  say(
    [
      added > 0 || before === 0 ? `${added}${all} added.` : '',
      before === 0 ? '' : `${before}${added > 0 ? '' : all} ${before === 1 ? 'was' : 'were'} in the set already.`,
      rest === 0 ? '' : `${rest} ${rest === 1 ? 'needs' : 'need'} another look: see the list below.`,
    ].filter(Boolean).join(' '),
  );
  return states;
}

/**
 * One request, as the form would send it.
 *
 * @param {string} action @param {File} file @param {(part: number) => void} progress
 * @returns {Promise<Line>}
 */
function post(action, file, progress) {
  return new Promise((resolve) => {
    const request = new XMLHttpRequest();
    const form = new FormData();
    form.append('picture', file);
    request.open('POST', action);
    request.setRequestHeader('Accept', 'application/json');
    request.upload.onprogress = (event) => progress(event.lengthComputable ? Math.min(event.loaded / event.total, 0.99) : 0);
    request.upload.onload = () => progress(1);
    request.onloadend = () => resolve(wordsFor(request.status, request.responseText));
    request.send(form);
  });
}

/**
 * The page's answer to whether a picture may come now: `free`, `busy`, or why not. `unclear` when it is not the page's own.
 *
 * @param {string} action
 * @returns {Promise<Line>}
 */
async function askPage(action) {
  try {
    const answer = await fetch(action, { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const { state, text } = await answer.json();
    if (typeof state === 'string') return { state, text: typeof text === 'string' ? text : '' };
  } catch {
    // No network, or another page.
  }
  return { state: 'unclear', text: '' };
}

/** @param {Document} doc */
export function wireAddPictures(doc) {
  const form = /** @type {HTMLFormElement | null} */ (doc.querySelector('[data-add-pictures]'));
  const input = /** @type {HTMLInputElement | null} */ (form?.querySelector('input[type="file"]') ?? null);
  const list = /** @type {HTMLElement | null} */ (form?.querySelector('[data-add-list]') ?? null);
  const status = form?.querySelector('[data-add-status]');
  const button = /** @type {HTMLButtonElement | null} */ (form?.querySelector('button[type="submit"]') ?? null);
  const again = /** @type {HTMLButtonElement | null} */ (form?.querySelector('[data-add-again]') ?? null);
  const signIn = /** @type {HTMLElement | null} */ (form?.querySelector('[data-add-sign-in]') ?? null);
  const next = /** @type {HTMLElement | null} */ (form?.querySelector('[data-add-next]') ?? null);
  const done = /** @type {HTMLElement | null} */ (form?.querySelector('[data-add-done]') ?? null);
  if (!form || !input || !list || !status || !button || !again || !signIn || !next || !done) return;
  input.multiple = true;
  const label = form.querySelector('[data-many]');
  if (label) label.textContent = label.getAttribute('data-many');
  form.querySelector('[data-one]')?.setAttribute('hidden', '');
  form.querySelector('[data-more]')?.removeAttribute('hidden');

  let sending = false;
  doc.defaultView?.addEventListener('beforeunload', (event) => {
    if (sending) event.preventDefault();
  });

  /** @typedef {{ file: File, row: HTMLElement, text: HTMLElement }} Row */
  /** Those that may still get there: not in the set, and not refused for what they are. @type {Row[]} */
  let left = [];
  /** Whether a question of the set is open; not known, and no way on, before a picture is in it. @type {boolean | undefined} */
  let open = !next.hidden ? true : !done.hidden ? false : undefined;
  /** What became of the last pictures sent, in words. */
  let result = '';
  /** How many were chosen at the last Send: beyond the ten that went, the officer has to choose them again. */
  let picked = 0;
  const chosen = () => input.files?.length ?? 0;
  /** The sentence and the way on, from where things stand: called after every step, so that they never tell two stories. */
  const tell = () => {
    const now = chosen();
    const said = now > MOST
      ? `${now} pictures chosen, but only ${MOST} go at a time. Press Send for the first ${MOST}.`
      : now > 0
        ? `${now} ${now === 1 ? 'picture' : 'pictures'} chosen. Press Send.`
        : picked > MOST
          ? `You chose ${picked}. Choose the other ${picked - MOST} now and press Send again.`
          : '';
    if (!sending) status.textContent = [result, said].filter(Boolean).join(' ');
    // Going on would lose a picture this page can still send. One that has to be chosen again is lost already.
    const waiting = sending || left.length > 0 || now > 0;
    next.hidden = waiting || open !== true;
    done.hidden = waiting || open !== false;
  };

  /** Sends these and leaves the lines of the others as they are. @param {Row[]} rows */
  const start = async (rows) => {
    sending = true;
    button.disabled = true;
    input.disabled = true;
    again.hidden = true;
    signIn.hidden = true;
    tell();
    const states = await sendAll(rows.map(({ file }) => file), {
      send: async (file, progress) => {
        const line = await post(form.action, file, progress);
        open = line.open ?? open;
        return line;
      },
      ask: () => askPage(form.action),
      show: (n, line) => {
        const at = rows[n];
        if (!at) return;
        at.row.dataset['state'] = line.state;
        at.text.textContent = line.text;
      },
      say: (text) => {
        result = text;
        status.textContent = text;
      },
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    left = [...left.filter((row) => !rows.includes(row)), ...rows.filter((_row, n) => !['added', 'already', 'problem'].includes(states[n] ?? ''))];
    again.hidden = left.length === 0;
    signIn.hidden = !states.includes('sign_in');
    again.textContent = left.length === 1 ? `Send ${left[0]?.file.name} again` : `Send the other ${left.length} again`;
    sending = false;
    button.disabled = false;
    input.disabled = false;
  };
  // What was chosen meanwhile stays chosen: only Send takes it out of the field.
  again.addEventListener('click', () => void start(left).then(tell));
  // At large text on a phone the field has no room for a file's name beside its button.
  input.addEventListener('change', () => {
    result = '';
    tell();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const files = [...(input.files ?? [])];
    if (files.length === 0) {
      status.textContent = 'Choose a picture first, then press Send.';
      return;
    }
    const rows = files.slice(0, MOST).map((file) => {
      const row = doc.createElement('li');
      const name = doc.createElement('strong');
      const text = doc.createElement('span');
      name.textContent = file.name;
      row.append(name, text);
      return { file, row, text };
    });
    list.hidden = false;
    // One that is not sent yet stays, unless it was chosen again.
    left = left.filter(({ file }) => !rows.some((row) => row.file.name === file.name && row.file.size === file.size && row.file.lastModified === file.lastModified));
    list.replaceChildren(...[...left, ...rows].map(({ row }) => row));
    picked = files.length;
    void start(rows).then(() => {
      input.value = '';
      tell();
    });
  });
}

if (typeof document !== 'undefined') wireAddPictures(document);
