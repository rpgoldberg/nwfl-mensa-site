import { describe, expect, it } from 'vitest';
import { readConfig } from './config.js';

describe('readConfig', () => {
  it('defaults to gRPC on 50051 and health on 8081, all interfaces', () => {
    expect(readConfig({})).toEqual({
      host: '0.0.0.0',
      grpcPort: 50051,
      healthPort: 8081,
      logLevel: 'info',
      drainTimeoutMs: 20_000,
      finalsKeeperMs: 60_000,
      tenant: 'nwflorida',
      linkOrigin: 'https://nwflorida.us',
    });
  });

  it('reads FINALS_KEEPER_MS (NEWS-RENDER R5b-1): how often the stored finals are checked, 1 s to 1 h', () => {
    expect(readConfig({ FINALS_KEEPER_MS: '1000' }).finalsKeeperMs).toBe(1000);
    expect(readConfig({ FINALS_KEEPER_MS: '3600000' }).finalsKeeperMs).toBe(3_600_000);
    for (const bad of ['999', '3600001', '1.5', 'often', '']) expect(() => readConfig({ FINALS_KEEPER_MS: bad }), bad).toThrow(/FINALS_KEEPER_MS/);
    // Fix round 1, N-3: digits only (Number() would read these as numbers in range).
    for (const odd of [' 60000', '60000 ', '1e4', '0x3e8', '0b1111101000', '60000.0', '+60000']) expect(() => readConfig({ FINALS_KEEPER_MS: odd }), odd).toThrow(/FINALS_KEEPER_MS/);
  });

  it('reads LINK_ORIGIN at boot (LINKS L3 fix 1, N5): a bad one stops the server; production takes no localhost', () => {
    expect(readConfig({ LINK_ORIGIN: 'https://nwflmensa.us' }).linkOrigin).toBe('https://nwflmensa.us');
    expect(readConfig({ LINK_ORIGIN: 'https://localhost:4321' }).linkOrigin).toBe('https://localhost:4321');
    for (const bad of ['http://nwflorida.us', 'https://nwflorida.us/out', '']) expect(() => readConfig({ LINK_ORIGIN: bad }), bad).toThrow(/LINK_ORIGIN/);
    expect(() => readConfig({ NODE_ENV: 'production', LINK_ORIGIN: 'https://localhost:4321' })).toThrow(/LINK_ORIGIN/);
    expect(readConfig({ NODE_ENV: 'production' }).linkOrigin).toBe('https://nwflorida.us');
  });

  it('reads the chapter it serves from TENANT (CF-ISO-0), and refuses a malformed one', () => {
    expect(readConfig({ TENANT: 'mensa-other' }).tenant).toBe('mensa-other');
    expect(() => readConfig({ TENANT: 'Bad Tenant' })).toThrow(/TENANT/);
  });

  it('reads overrides', () => {
    expect(
      readConfig({ HOST: '127.0.0.1', GRPC_PORT: '6000', HEALTH_PORT: '6001', LOG_LEVEL: 'debug', DRAIN_TIMEOUT_MS: '500' }),
    ).toEqual({ host: '127.0.0.1', grpcPort: 6000, healthPort: 6001, logLevel: 'debug', drainTimeoutMs: 500, finalsKeeperMs: 60_000, tenant: 'nwflorida', linkOrigin: 'https://nwflorida.us' });
  });

  it.each([
    [{ GRPC_PORT: 'abc' }, /GRPC_PORT/],
    [{ GRPC_PORT: '70000' }, /GRPC_PORT/],
    [{ HEALTH_PORT: '0' }, /HEALTH_PORT/],
    [{ GRPC_PORT: '7000', HEALTH_PORT: '7000' }, /must differ/],
    [{ LOG_LEVEL: 'loud' }, /LOG_LEVEL/],
    [{ DRAIN_TIMEOUT_MS: '-5' }, /DRAIN_TIMEOUT_MS/],
  ])('refuses %o', (env, message) => {
    expect(() => readConfig(env)).toThrow(message);
  });
});
