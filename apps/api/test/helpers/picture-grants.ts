// The two calls no api makes yet, a take-down and the clearing: the migration gives the app role neither. The tests
// of what they do run them as the app role, so they are granted here as the migration that brings those calls will. Sets
// cannot be opened before that.
import { MIGRATOR, MIGRATOR_PW, urlFor, withClient } from './pg.js';

export const REMOVALS = ['picture_take_down(uuid, boolean, uuid, text, text[], text)', 'picture_set_clear(uuid, text, text[], text)'] as const;

export const grantRemovals = (db: string): Promise<unknown> => withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), (owner) => owner.query(`GRANT EXECUTE ON FUNCTION ${REMOVALS.join(', ')} TO nwfl`));
