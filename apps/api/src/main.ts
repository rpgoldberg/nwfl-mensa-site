// ============================================================================
// Process entrypoint: configuration, telemetry, the pool, both listeners, and
// the signal path. No logic of its own; everything here is covered through
// startServer() and the modules it wires.
//
// Telemetry starts BEFORE anything logs, so the first line already has a real
// provider behind it.
// ============================================================================
import { readAuthConfig, verifierFrom } from './auth/config.js';
import { readConfig } from './config.js';
import { startFinalsKeeper } from './content/finals.js';
import { calendarSource } from './events/service.js';
import { startPictureClearing } from './pictures/clearing.js';
import { NO_STORE, pictureStoreAt } from './pictures/store.js';
import { NO_PICTURE_STORE } from './render/issue-input.js';
import { createPool, describeTarget } from './db/pool.js';
import { createStructuredLogger } from './platform/logger.js';
import { logTraceExport, logTraceExportCounts, startTelemetry } from './platform/telemetry.js';
import { runBackfill } from './search/backfill.js';
import { copyShas, startCopyWarmer } from './search/copy-shas.js';
import { startServer } from './server.js';
import { refuseToStart, startTenantGate, tenantRows } from './tenant.js';

const config = readConfig();
const auth = readAuthConfig(process.env);
const telemetry = startTelemetry();
const logger = createStructuredLogger({ name: telemetry.state.serviceName, level: config.logLevel });
logTraceExport(telemetry, logger);
const pool = createPool(process.env, (fields, message) => logger.warn(fields, message));

// The database target is logged once here, for operators; no endpoint reports it.
logger.info({ db_target: describeTarget(), service_version: process.env['SERVICE_VERSION'] ?? 'dev' }, 'starting');
// Which token clients are on, by kind only (a key named token_* is redacted). With none, every token is refused.
logger.info({ enabled_clients: auth.clients.map((client) => client.kind), group_prefix: auth.groupPrefix }, 'auth');
// OFFICER-VERIFY: one line naming the mode, read once here (auth/config.ts OFFICER_VERIFY; default off).
logger.info(
  { officer_verify: auth.officerVerify !== null ? 'on' : 'off', chapter_group: auth.officerVerify?.chapterGroup ?? '' },
  auth.officerVerify !== null ? 'officer powers need member standing' : 'officer powers do not need member standing',
);
// One line naming the mode, read once here (auth/config.ts CHECK_ID_REQUIRED; default off).
logger.info(
  { check_id_required: auth.checkIdRequired ? 'on' : 'off' },
  auth.checkIdRequired ? 'an answer of the membership check must name its question' : 'an answer of the membership check may name its question',
);

// Event pictures: with no store, pages show without them and none can be added.
logger.info({ picture_store: config.pictureStore ?? 'none' }, 'picture store');

// The chapter this process serves must be the database's one tenant row (CF-ISO-0, tenant.ts). Checked in
// the background: with the database down the server starts and reports not ready, as before; only a
// positive mismatch (another row, no row, several) logs the reason and exits 1.
const tenantGate = startTenantGate(tenantRows(pool), config.tenant, {
  onRetry: (fields) => logger.warn({ tenant: config.tenant, ...fields }, 'tenant check: the database did not answer; not ready, retrying'),
  onVerified: () => logger.info({ tenant: config.tenant }, 'tenant verified'),
  onMismatch: refuseToStart((message) => logger.error({ tenant: config.tenant }, message)),
});

const pictures = config.pictureStore === undefined ? NO_STORE : pictureStoreAt(config.pictureStore);
const shas = copyShas();
const server = await startServer({
  host: config.host,
  grpcPort: config.grpcPort,
  healthPort: config.healthPort,
  db: pool,
  logger,
  drainTimeoutMs: config.drainTimeoutMs,
  verifier: verifierFrom(auth),
  edgeClientIds: auth.edgeClientIds,
  groupPrefix: auth.groupPrefix,
  officerVerify: auth.officerVerify,
  checkIdRequired: auth.checkIdRequired,
  tenantGate,
  pictures,
  copyShas: shas,
});

// The redacted PDF copies are made by the worker process (src/worker.ts), as its own database role.

// NEWS-RENDER R5b-1: each frozen edition's stored final PDFs kept current (content/finals.ts): queued again for the
// worker when what a copy may print changed. Only once the tenant is verified; errors by name and code only.
const finalsKeeper = startFinalsKeeper({
  db: pool,
  calendar: calendarSource(pool, logger),
  readImage: NO_PICTURE_STORE,
  intervalMs: config.finalsKeeperMs,
  ready: () => tenantGate.verified,
  // S-2: by name, code and the edition's id only.
  onError: (error, editionId) =>
    logger.error({ edition_id: editionId ?? '', error_name: error instanceof Error ? error.name : 'unknown', error_code: (error as { code?: string }).code }, 'the finals keeper failed'),
  onKept: (editionId, kept) => logger.info({ edition_id: editionId, queued: kept.queued, too_large: kept.tooLarge, spent: kept.spent }, 'final PDFs kept current'),
});

// ARCHIVE-SEARCH S1: the news-item rows no change has written since 0032. In the background; it never throws.
void runBackfill(pool, logger);

// ARCH-SCALE: the stored copies hashed ahead of the searches that check them. In the background; it never throws.
const copyWarmer = startCopyWarmer({
  db: pool,
  shas,
  ready: () => tenantGate.verified,
  onError: (code) => logger.warn({ code }, 'hashing the stored copies failed'),
});

// Event pictures: what nobody needs is deleted in the picture store, once a night (pictures/clearing.ts); with no store, nothing.
const pictureClearing = startPictureClearing({ db: pool, logger: logger.child({ component: 'pictures' }), store: pictures, ready: () => tenantGate.verified });

let stopping = false;
const stop = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'stopping');
  // Backstop: if the drain itself wedges, leave anyway, before the kubelet's
  // SIGKILL. unref'd, so it never holds a clean exit open.
  setTimeout(() => process.exit(1), config.drainTimeoutMs + 5_000).unref();
  tenantGate.stop();
  void Promise.all([finalsKeeper.stop(), copyWarmer.stop(), pictureClearing.stop()])
    .then(() => server.close())
    .then(() => pool.end())
    .then(() => telemetry.shutdown())
    .then(() => logTraceExportCounts(telemetry, logger))
    .then(() => process.exit(0));
};

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
