// ============================================================================
// Which workload may call which service, by its mesh name.
//
// The mesh proxy beside this service puts the name of the workload that opened
// the connection into l5d-client-id, from its certificate, in place of anything
// a client sent (caller.ts). Every service lists the workloads that may call it
// (SERVICE_CALLERS); a call that carries any other name, several names or none
// is refused PERMISSION_DENIED before it takes a place (grpc/server.ts), and
// again by the caller gate (caller.ts). A service not listed is served to none.
//
//   web       the site, both of its deployments: every service its pages read,
//             and the two whose calls it forwards for the machine clients,
//             LinkCheckService and NewsletterService
//   tunnel    the edge (cloudflared): none. It is named so that a call from it
//             is told apart in the log
//   verifier  the membership verifier: MembershipVerifierService
//
// Health answers a call with no name too, and only a call with no name or the
// site's: a probe has none.
//
// The name grants nothing by itself: the token is checked as before. The names
// come from the environment (auth/config.ts), with no default. Outside
// production CALLER_NAMES=off drops the check, for a run with no mesh.
// ============================================================================

export type Workload = 'web' | 'tunnel' | 'verifier';
/** The mesh names of each workload. */
export type CallerNames = Readonly<Record<Workload, readonly string[]>>;
/** The names to check calls against, or the check switched off by name: never left out. */
export type CallerCheck = CallerNames | 'unchecked';

const HEALTH = 'grpc.health.v1.Health';
export const SERVICE_CALLERS: Readonly<Record<string, readonly Workload[]>> = Object.freeze({
  [HEALTH]: ['web'],
  'nwfl.mensa.v1.EventService': ['web'],
  'nwfl.mensa.v1.ContentService': ['web'],
  'nwfl.mensa.v1.MembershipService': ['web'],
  'nwfl.mensa.v1.RedactionPolicyService': ['web'],
  'nwfl.mensa.v1.ApprovalRuleService': ['web'],
  'nwfl.mensa.v1.SearchService': ['web'],
  'nwfl.mensa.v1.LinkCheckService': ['web'],
  'nwfl.mensa.v1.NewsletterService': ['web'],
  'nwfl.mensa.v1.MembershipVerifierService': ['verifier'],
});

/** Why a call was refused, for the log: whose name it carried, by kind, never the name itself. */
export interface CallerRefusal {
  readonly service: string;
  readonly kind: Workload | 'other' | 'several' | 'none';
  readonly reason: 'not one of the callers of this service' | 'no caller name' | 'several caller names' | 'no such service';
}

/** The workload an l5d-client-id value names: exactly one of ours, compared as written. */
export function workloadOf(header: string | readonly string[] | null | undefined, names: CallerNames): CallerRefusal['kind'] {
  if (header === null || header === undefined || header === '') return 'none';
  if (typeof header !== 'string' || header.includes(',')) return 'several';
  return (Object.keys(names) as Workload[]).find((workload) => names[workload].includes(header)) ?? 'other';
}

/** Undefined when a call to `service` under this header may go on; else why not. */
export function refusedCaller(service: string, header: string | readonly string[] | null | undefined, check: CallerCheck): CallerRefusal | undefined {
  if (check === 'unchecked') return undefined;
  const kind = workloadOf(header, check);
  const callers = Object.hasOwn(SERVICE_CALLERS, service) ? SERVICE_CALLERS[service] : undefined;
  // The path is the caller's own text: only a service of ours is named in the log.
  if (callers === undefined) return { service: 'unknown', kind, reason: 'no such service' };
  if (kind === 'several') return { service, kind, reason: 'several caller names' };
  if (kind === 'none') return service === HEALTH ? undefined : { service, kind, reason: 'no caller name' };
  return kind !== 'other' && callers.includes(kind) ? undefined : { service, kind, reason: 'not one of the callers of this service' };
}
