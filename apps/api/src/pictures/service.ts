// PictureService, whole: the rule (rule.ts), the officers' calls (officers.ts) and the readers' (reader.ts).
import type { ConnectRouter } from '@connectrpc/connect';
import { PictureService } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { officerHandlers } from './officers.js';
import { type ReaderDeps, readerHandlers } from './reader.js';
import { ruleHandlers } from './rule.js';

export const pictureRoutes = (deps: ReaderDeps) => (router: ConnectRouter): void => {
  router.service(PictureService, { ...ruleHandlers(deps), ...officerHandlers(deps), ...readerHandlers(deps) });
};
