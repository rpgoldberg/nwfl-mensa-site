// The two calls 0049 gives nobody but its owner. The tests of that file alone run them as the app role, so they are
// granted here, as the file that brings the take-down's api call does for its own (0049's take-down is gone there).
import { MIGRATOR, MIGRATOR_PW, urlFor, withClient } from './pg.js';

export const REMOVALS = ['picture_take_down(uuid, boolean, uuid, text, text[], text)', 'picture_set_clear(uuid, text, text[], text)'] as const;

export const grantRemovals = (db: string): Promise<unknown> => withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), (owner) => owner.query(`GRANT EXECUTE ON FUNCTION ${REMOVALS.join(', ')} TO nwfl`));
