// The edit page for a save posted with no session: it cannot know whose text it is, so it names the item
// alone and the page's script goes on under the key the tab already has.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { expect, it } from 'vitest';
import EditPage from '../../src/pages/officer-area/news/[id].astro';

const ID = 'c0000000-0000-4000-8000-000000000001';

it('names the item, and no key of anybody’s', async () => {
  const container = await AstroContainer.create();
  const form = new FormData();
  for (const [name, value] of Object.entries({ title: 'My report', summary: '', visibility: 'public', markup: 'Two words' })) form.set(name, value);
  const url = `https://localhost/officer-area/news/${ID}`;
  const response = await container.renderToResponse(EditPage, { params: { id: ID }, request: new Request(url, { method: 'POST', body: form, headers: { origin: 'https://localhost' } }) });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('Two words</textarea>');
  expect(html).toContain(`data-draft-item="${ID}"`);
  expect(html).not.toContain('data-draft-key');
});
