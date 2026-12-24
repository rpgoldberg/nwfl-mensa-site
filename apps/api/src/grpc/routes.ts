// ============================================================================
// Every service the gRPC port serves, in one place. A service left out here
// answers UNIMPLEMENTED (grpc/server.ts). Read handlers take the audience from
// the verified caller only (auth/caller.ts), so the routes need no auth
// configuration of their own.
// ============================================================================
import type { DescService } from '@bufbuild/protobuf';
import type { ConnectRouter } from '@connectrpc/connect';
import { approvalRoutes } from '../approval/service.js';
import type { OfficerVerify } from '../auth/config.js';
import { linkCheckRoutes } from '../content/link-check.js';
import { contentRoutes } from '../content/service.js';
import { ApprovalRuleService } from '../gen/nwfl/mensa/v1/approval_pb.js';
import { Health } from '../gen/grpc/health/v1/health_pb.js';
import { ContentService } from '../gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../gen/nwfl/mensa/v1/event_pb.js';
import { LinkCheckService } from '../gen/nwfl/mensa/v1/link_check_pb.js';
import type { Db } from '../db/pool.js';
import { eventRoutes } from '../events/service.js';
import { membershipRoutes } from '../membership/service.js';
import { verifierRoutes } from '../membership/verifier.js';
import { newsletterRoutes } from '../newsletter/service.js';
import { MembershipService } from '../gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService } from '../gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { NewsletterService } from '../gen/nwfl/mensa/v1/newsletter_pb.js';
import { PictureService } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { RedactionPolicyService } from '../gen/nwfl/mensa/v1/redaction_pb.js';
import { SearchService } from '../gen/nwfl/mensa/v1/search_pb.js';
import { pictureRoutes } from '../pictures/service.js';
import { NO_STORE, type PictureStore } from '../pictures/store.js';
import type { StructuredLogger } from '../platform/logger.js';
import type { Readiness } from '../readiness.js';
import { redactionRoutes } from '../redaction/service.js';
import type { SearchLimits } from '../search/limits.js';
import type { CopyShas } from '../search/copy-shas.js';
import { liveCurrency, searchRoutes } from '../search/service.js';
import { healthRoutes } from './health.js';

/** Every service apiRoutes registers. The canary sweeps the reads of each, and the server starts with no other (server.ts). */
export const SERVED_SERVICES: readonly DescService[] = Object.freeze([
  Health,
  EventService,
  ContentService,
  NewsletterService,
  MembershipVerifierService,
  LinkCheckService,
  MembershipService,
  RedactionPolicyService,
  ApprovalRuleService,
  SearchService,
  PictureService,
]);

export interface ApiDeps {
  db: Db;
  logger: StructuredLogger;
  readiness: Readiness;
  /** The clock "today" is read from. Tests pin it. */
  now?: () => Date;
  /** The search limits to run with; production's (search/limits.ts) when not given. Tests lift the rate. */
  search?: Partial<SearchLimits>;
  /** What is remembered of the stored copies' hashes (search/copy-shas.ts); the search's own when not given. */
  copyShas?: CopyShas;
  /** OFFICER_VERIFY (auth/config.ts): on, with the chapter's own local group; null or absent is off. */
  officerVerify?: OfficerVerify | null;
  /** CHECK_ID_REQUIRED (auth/config.ts); off when absent. */
  checkIdRequired?: boolean;
  /** The picture store; without one, pages show without pictures and none can be added. */
  pictures?: PictureStore;
}

export function apiRoutes(deps: ApiDeps): (router: ConnectRouter) => void {
  const now = deps.now ?? ((): Date => new Date());
  const routes = [
    healthRoutes(deps.readiness),
    eventRoutes({ db: deps.db, logger: deps.logger.child({ component: 'events' }), now }),
    contentRoutes({ db: deps.db, logger: deps.logger.child({ component: 'content' }), now }),
    newsletterRoutes({ db: deps.db, logger: deps.logger.child({ component: 'newsletter' }) }),
    membershipRoutes({ db: deps.db, now, officerVerify: deps.officerVerify ?? null, checkIdRequired: deps.checkIdRequired === true }),
    verifierRoutes({ db: deps.db, logger: deps.logger.child({ component: 'verifier' }), now, officerVerify: deps.officerVerify ?? null, checkIdRequired: deps.checkIdRequired === true }),
    linkCheckRoutes({ db: deps.db, logger: deps.logger.child({ component: 'linkcheck' }), now }),
    redactionRoutes({ db: deps.db }),
    approvalRoutes({ db: deps.db }),
    pictureRoutes({ db: deps.db, logger: deps.logger.child({ component: 'pictures' }), store: deps.pictures ?? NO_STORE }),
    searchRoutes({ db: deps.db, logger: deps.logger.child({ component: 'search' }), ...(deps.search === undefined ? {} : { limits: deps.search }), ...(deps.copyShas === undefined ? {} : { current: liveCurrency(deps.copyShas) }) }),
  ];
  return (router) => routes.forEach((register) => register(router));
}
