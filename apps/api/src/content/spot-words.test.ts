// COMPOSE C2-6: the list of saved choices says where a choice really prints. One office's documents are kept at their
// usual place and every other office's go to the front: the usual place still has documents, so "after the documents" is
// still a place, and the minutes kept there are not "first there".
import { describe, expect, it } from 'vitest';
import type { ChoiceRow } from '../render/issue-input.js';
import { type Change, spotsOf, whereOf, withChoice } from './preferences.js';

describe('COMPOSE C2: a kind with one office still at its usual place', () => {
  it('is still a place to go after, and is still named by what was put after it', () => {
    let rows: ChoiceRow[] = [];
    const put = (change: Change, id: string): void => {
      const done = withChoice(rows, change, id);
      if (!done.ok) throw new Error(done.why);
      rows = done.rows;
    };
    put({ kind: 'minutes', office_id: 'o1', section: 'end', size: 'normal', where: { at: 'kind', kind: 'document' } }, 'minutes');
    put({ kind: 'document', office_id: 'o2', section: 'end', size: 'small', where: { at: 'usual' } }, 'one-office');
    put({ kind: 'document', office_id: null, section: 'front', size: 'normal', where: { at: 'first' } }, 'the-rest');
    const minutes = rows.find((row) => row.id === 'minutes') as ChoiceRow;
    expect(whereOf(rows, minutes)).toEqual({ at: 'kind', kind: 'document' });
    expect(spotsOf(rows, minutes, 'end')).toContainEqual({ at: 'kind', kind: 'document' });
  });
});
