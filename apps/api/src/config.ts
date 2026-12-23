// ============================================================================
// Process configuration from the environment, validated before anything binds.
//
//   GRPC_PORT     50051  gRPC only, h2c; Linkerd adds mTLS on the mesh hop.
//   HEALTH_PORT    8081  plain HTTP: /healthz (liveness), /readyz (Postgres).
//   HOST        0.0.0.0
//   LOG_LEVEL      info
//   DRAIN_TIMEOUT_MS 20000  how long in-flight calls may finish after SIGTERM;
//                           keep it under the pod's terminationGracePeriod.
//   FINALS_KEEPER_MS 60000  how often the API checks that each frozen edition's
//                        stored final PDFs still print what may be printed, and
//                        queues them again when not (NEWS-RENDER R5b-1); 1 s to 1 h.
//   TENANT    nwflorida  the chapter this deployment serves (tenant.ts),
//                        checked against the tenant row at startup.
//   PICTURE_STORE_ADDRESS   where the picture store answers, http:// with a host
//                        and a port (the mesh adds mTLS); none by default: the
//                        site then shows no picture and takes none.
//   LINK_ORIGIN  https://nwflorida.us  what a PDF copy's links point to
//                        (src/pdf/link-annots.ts linkOrigin); a bad one, or
//                        localhost in production, stops the server and the
//                        worker here at boot (LINKS L3 fix 1, N5).
// ============================================================================
import { LOG_LEVELS, type LogLevel } from './platform/logger.js';
import { linkOrigin } from './pdf/link-annots.js';
import { parseTenant } from './tenant.js';

export interface ServiceConfig {
  host: string;
  grpcPort: number;
  healthPort: number;
  logLevel: LogLevel;
  drainTimeoutMs: number;
  /** FINALS_KEEPER_MS (content/finals.ts startFinalsKeeper). */
  finalsKeeperMs: number;
  /** TENANT (tenant.ts). */
  tenant: string;
  /** LINK_ORIGIN, checked (link-annots.ts linkOrigin). */
  linkOrigin: string;
  /** PICTURE_STORE_ADDRESS (pictures/store.ts); undefined: no store. */
  pictureStore: string | undefined;
}

type Env = Record<string, string | undefined>;

function port(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${name} must be a port number between 1 and 65535`);
  }
  return value;
}

/** `http://host:port` and nothing else; empty counts as none. */
function pictureStoreAddress(env: Env): string | undefined {
  const raw = env['PICTURE_STORE_ADDRESS'] ?? '';
  if (raw === '') return undefined;
  if (!/^http:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?:[1-9][0-9]{0,4}$/.test(raw) || !URL.canParse(raw)) throw new Error('PICTURE_STORE_ADDRESS must be http://, a host and a port, with no path');
  return raw;
}

export function readConfig(env: Env = process.env): ServiceConfig {
  const grpcPort = port(env, 'GRPC_PORT', 50051);
  const healthPort = port(env, 'HEALTH_PORT', 8081);
  if (grpcPort === healthPort) throw new Error('GRPC_PORT and HEALTH_PORT must differ');

  const logLevel = (env['LOG_LEVEL'] ?? 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const drainTimeoutMs = Number(env['DRAIN_TIMEOUT_MS'] ?? '20000');
  if (!Number.isInteger(drainTimeoutMs) || drainTimeoutMs < 0) {
    throw new Error('DRAIN_TIMEOUT_MS must be a whole number of milliseconds');
  }

  const keeperRaw = env['FINALS_KEEPER_MS'] ?? '60000';
  const finalsKeeperMs = Number(keeperRaw);
  if (!/^\d+$/.test(keeperRaw) || finalsKeeperMs < 1000 || finalsKeeperMs > 3_600_000) {
    throw new Error('FINALS_KEEPER_MS must be a whole number of milliseconds from 1000 to 3600000');
  }

  return { host: env['HOST'] ?? '0.0.0.0', grpcPort, healthPort, logLevel, drainTimeoutMs, finalsKeeperMs, tenant: parseTenant(env['TENANT']), linkOrigin: linkOrigin(env), pictureStore: pictureStoreAddress(env) };
}
