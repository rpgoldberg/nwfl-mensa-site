import { expect, it } from 'vitest';
import { openLink } from './picture-links';

it('opens a picture set on its own page, and every other piece in the editor', () => {
  expect(openLink({ id: 'x', kind: 'picture_set' })).toBe('/officer-area/pictures/x');
  expect(openLink({ id: 'x', kind: 'article' })).toBe('/officer-area/news/x');
});
