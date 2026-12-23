// Which workload may call which service, by its mesh name: every service served is listed, any other name, several
// names or none is refused with its reason, and the names never reach the log.
import { describe, expect, it } from 'vitest';
import { CALLERS, CHECKER, STRANGER, TUNNEL, WEB, WEB_CANARY } from '../../test/helpers/callers.js';
import { SERVED_SERVICES } from '../grpc/routes.js';
import { SERVICE_CALLERS, refusedCaller, workloadOf } from './caller-names.js';

const HEALTH = 'grpc.health.v1.Health';
const VERIFIER = 'nwfl.mensa.v1.MembershipVerifierService';
const EVENTS = 'nwfl.mensa.v1.EventService';

describe('the callers of each service', () => {
  it('lists every service served, and no other', () => {
    expect(Object.keys(SERVICE_CALLERS).sort()).toEqual(SERVED_SERVICES.map((service) => service.typeName).sort());
  });

  it.each(SERVED_SERVICES.map((service) => service.typeName))('%s: its one caller, and no other', (service) => {
    const own = service === VERIFIER ? [CHECKER] : [WEB, WEB_CANARY];
    for (const name of [WEB, WEB_CANARY, CHECKER, TUNNEL, STRANGER]) {
      expect(refusedCaller(service, name, CALLERS) === undefined, name).toBe(own.includes(name));
    }
  });
});

describe('refusedCaller', () => {
  it.each([
    ['another service\'s caller', CHECKER, 'verifier', 'not one of the callers of this service'],
    ['the tunnel', TUNNEL, 'tunnel', 'not one of the callers of this service'],
    ['a name of nobody\'s', STRANGER, 'other', 'not one of the callers of this service'],
    ['a capital letter', WEB.toUpperCase(), 'other', 'not one of the callers of this service'],
    ['a name with a tail', `${WEB}.example`, 'other', 'not one of the callers of this service'],
    ['two names in one header', `${WEB}, ${STRANGER}`, 'several', 'several caller names'],
    ['two headers', [WEB, WEB], 'several', 'several caller names'],
    ['no header', undefined, 'none', 'no caller name'],
    ['no header, as the interceptor reads it', null, 'none', 'no caller name'],
    ['an empty header', '', 'none', 'no caller name'],
  ])('refuses %s, and says why without the name', (_label, header, kind, reason) => {
    const refused = refusedCaller(EVENTS, header, CALLERS);
    expect(refused).toEqual({ service: EVENTS, kind, reason });
    expect(JSON.stringify(refused)).not.toContain('serviceaccount');
  });

  it('answers a health check with no name, and not one with two or another\'s', () => {
    expect(refusedCaller(HEALTH, undefined, CALLERS)).toBeUndefined();
    expect(refusedCaller(HEALTH, '', CALLERS)).toBeUndefined();
    expect(refusedCaller(HEALTH, `${WEB}, ${WEB}`, CALLERS)?.kind).toBe('several');
    expect(refusedCaller(HEALTH, STRANGER, CALLERS)?.kind).toBe('other');
  });

  it.each(['nwfl.mensa.v1.NoSuchService', 'unknown', 'constructor', '__proto__'])('refuses %s, a service not listed, without repeating it', (service) => {
    expect(refusedCaller(service, WEB, CALLERS)).toEqual({ service: 'unknown', kind: 'web', reason: 'no such service' });
  });

  it('checks nothing when switched off', () => {
    for (const name of [STRANGER, undefined, `${WEB}, ${WEB}`]) expect(refusedCaller(EVENTS, name, 'unchecked')).toBeUndefined();
  });

  it('tells the workloads apart', () => {
    expect([WEB, WEB_CANARY, TUNNEL, CHECKER, STRANGER].map((name) => workloadOf(name, CALLERS))).toEqual(['web', 'web', 'tunnel', 'verifier', 'other']);
  });
});
