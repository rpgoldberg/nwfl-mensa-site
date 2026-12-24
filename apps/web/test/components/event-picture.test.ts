// A picture on a page: at the site's public address unless an officer's preview says otherwise. Made up.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { expect, it } from 'vitest';
import EventPicture from '../../src/components/EventPicture.astro';

const copies = (w: number, h: number) => [{ size: '512', width: w, height: h }, { size: '1024', width: w * 2, height: h * 2 }, { size: '1024-jpeg', width: w * 2, height: h * 2 }];
const picture = (w = 512, h = 384) => ({ id: 'p1', caption: 'Lunch', alt: 'Four people eat', month: 'October 2026', crop: 'top-left', membersOnly: false, copies: copies(w, h) });
const draw = async (props: object, headers: Record<string, string> = {}) => (await AstroContainer.create()).renderToString(EventPicture, { props: { picture: picture(), sizes: '20rem', ...props }, request: new Request('http://localhost/', { headers }) });

it('reads the public address, or the one it is given', async () => {
  const page = await draw({});
  expect(page).toContain('srcset="/pictures/p1/512 512w, /pictures/p1/1024 1024w"');
  expect(page).toContain('src="/pictures/p1/1024-jpeg" alt="Four people eat" width="1024" height="768"');
  expect(page).not.toContain('officer-area');
  const preview = await draw({ copies: '/officer-area/pictures/s/p1' });
  expect(preview.replaceAll('/officer-area/pictures/s/p1/', '/pictures/p1/'), 'and nothing else differs').toBe(page);
});
it('takes the smallest copy alone for a reader who saves data', async () => {
  const page = await draw({}, { 'Save-Data': 'on' });
  expect(page).toContain('srcset="/pictures/p1/512 512w"');
  expect(page).not.toContain('1024');
});
it('keeps a tall one narrow, and crops where it is asked to', async () => {
  expect(await draw({ picture: picture(384, 512) })).toContain('class="shot shot--tall"');
  expect(await draw({ picture: picture(200, 512) })).toContain('shot--taller');
  expect(await draw({ crop: true, first: true, when: 'From an earlier lunch' })).toMatch(/shot--crop crop-top-left[\s\S]*From an earlier lunch/);
});
