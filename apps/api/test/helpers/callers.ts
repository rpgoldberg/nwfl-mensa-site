// The mesh names of made-up workloads, in the form the mesh proxy writes them, for the caller checks.
import type { CallerNames } from '../../src/auth/caller-names.js';

const name = (account: string, namespace: string): string => `${account}.${namespace}.serviceaccount.identity.linkerd.demo.mesh.example`;
export const WEB = name('sample-web', 'sample-site');
export const WEB_CANARY = name('sample-web-canary', 'sample-site');
export const TUNNEL = name('sample-tunnel', 'nwfl-edge');
export const CHECKER = name('sample-checker', 'sample-site');
export const STRANGER = name('sample-other', 'sample-site');
export const CALLERS: CallerNames = { web: [WEB, WEB_CANARY], tunnel: [TUNNEL], verifier: [CHECKER] };
/** The same names as the service's environment gives them. */
export const CALLER_ENV = { WEB_CLIENT_IDS: `${WEB}, ${WEB_CANARY}`, EDGE_CLIENT_IDS: TUNNEL, VERIFIER_CLIENT_IDS: CHECKER };
