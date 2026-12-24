// Progressive enhancement for an event picture (src/components/EventPicture.astro). The words that describe it stand
// behind it. Without this file they show, as many as its space holds, wherever the picture cannot. With it they are gone
// once the picture is there, and its space grows to hold them all when it could not be loaded. Loaded as a same-origin
// module (CSP script-src 'self'), only by a page that shows a picture.

/** @param {Pick<Document, 'querySelectorAll'>} doc */
export function wirePictureWords(doc) {
  for (const shot of doc.querySelectorAll('.shot')) {
    const img = /** @type {HTMLImageElement} */ (shot.querySelector('img'));
    const words = /** @type {HTMLElement} */ (shot.querySelector('.shot__words'));
    const say = () => {
      const failed = img.naturalWidth === 0;
      words.hidden = !failed;
      shot.classList.toggle('shot--words', failed);
    };
    img.addEventListener('load', say);
    img.addEventListener('error', say);
    // What happened before this file came. "Complete" with nothing in it is one that failed, or, in Chrome, one further
    // down that was not fetched yet: it is started again and says itself which.
    if (img.complete && img.naturalWidth > 0) say();
    else if (img.complete) img.src = img.getAttribute('src') ?? '';
  }
}

if (typeof document !== 'undefined') wirePictureWords(document);
