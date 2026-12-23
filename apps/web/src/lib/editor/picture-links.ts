// The addresses of the officers' picture pages.
const HOME = '/officer-area/pictures';
export const PICTURE_LINKS = {
  list: HOME,
  create: `${HOME}/new`,
  rule: `${HOME}/rule`,
  set: (id: string) => `${HOME}/${id}`,
  add: (id: string) => `${HOME}/${id}/add`,
  preview: (id: string) => `${HOME}/${id}/preview`,
} as const;

/** Said beside every way to add a picture. */
export const KEEP_COPY = 'Keep your own copy. We do not keep the original.';
/** Said on every page while the sets are closed; a draft can still be prepared. */
export const SETS_CLOSED = 'Pictures cannot be sent for approval yet. You can prepare them now.';
