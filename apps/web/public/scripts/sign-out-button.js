// Once Sign out is pressed, its button says "Signing out..." and sends nothing more. It is ready again
// when the page is shown from the browser's back cache, and after ten seconds on the same page (the reader may
// have chosen to stay, or the network failed). Without this file each press posts the form, and the server
// gives the same answer (src/lib/auth/sign-out-answers.ts). On every page, through account-menu.js.
// Loaded as a same-origin module (CSP script-src 'self'); no inline script.

const AGAIN_AFTER_MS = 10_000;

/** @param {Pick<Document, 'querySelectorAll' | 'addEventListener'>} doc @param {Pick<Window, 'addEventListener'>} win */
export function wireSignOut(doc, win) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let sent;
  /** The parts of each button's own words, while it says something else. @type {Map<Element, ChildNode[]>} */
  const words = new Map();
  /** @param {boolean} pressed */
  const show = (pressed) => {
    // The header has the form twice, in its row and in the Account menu; /sign-out/again has it too,
    // and /signed-out one of its own, "Sign out of the sign-in page too".
    for (const button of doc.querySelectorAll('form[action^="/sign-out"] button')) {
      if (pressed) {
        words.set(button, [...button.childNodes]);
        button.textContent = 'Signing out...';
      } else button.replaceChildren(...(words.get(button) ?? button.childNodes));
      // Not `disabled`, which would take the focus from the button.
      if (pressed) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
  };
  const ready = () => {
    clearTimeout(sent);
    sent = undefined;
    show(false);
  };
  doc.addEventListener('submit', (event) => {
    if (/** @type {Element} */ (event.target).getAttribute('action')?.startsWith('/sign-out') !== true) return;
    if (sent !== undefined) {
      event.preventDefault();
      return;
    }
    sent = setTimeout(ready, AGAIN_AFTER_MS);
    show(true);
  });
  win.addEventListener('pageshow', (event) => {
    if (event.persisted) ready();
  });
}

if (typeof document !== 'undefined') wireSignOut(document, window);
