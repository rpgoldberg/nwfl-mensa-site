// The public-only build flag (MT-50): a deployment built with PUBLIC_ONLY=true
// has no sign-in at all. One gate in the middleware answers every sign-in
// route with the 404 page, whatever routes the officer area later adds, so a
// public-only deployment cannot reach an OIDC client or a session. The server
// wrapper hands on clean addresses only (server/path.mjs); this reads the path
// by the same rules, never by its own.
import type { MiddlewareHandler } from 'astro';
import { readPath } from '../../server/path.mjs';

/** Sign-in and sign-out, every OIDC route (the callback included), the officer area and the person's own account page (W-SIGNUP). */
export const SIGN_IN_PATHS = ['/sign-in', '/sign-out', '/signed-out', '/auth', '/officer-area', '/account'] as const;

export function isSignInPath(path: string): boolean {
  return SIGN_IN_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Gated: the route that will render, or the clean address of the path (a build renders /about as /about.html); a refused path too. */
function gated(routePattern: string | undefined, pathname: string): boolean {
  const address = readPath(pathname)?.address;
  return isSignInPath(routePattern ?? '') || address === undefined || isSignInPath(address.toLowerCase());
}

export function makeGate(publicOnly: boolean): MiddlewareHandler {
  return (context, next) => (publicOnly && gated(context.routePattern, context.url.pathname) ? context.rewrite('/404') : next());
}
