// EDITOR E3: a save posted with no session comes back as the page with the text kept, and nothing is
// counted for it: the length line is there, empty, and the page's script fills it in the browser.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const counted = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../src/lib/editor/writer', async (actual) => {
  const writer = await actual<typeof import('../../src/lib/editor/writer')>();
  return { ...writer, lengthText: (markup: string) => (counted.calls++, writer.lengthText(markup)) };
});

const { default: EditPage } = await import('../../src/pages/officer-area/news/[id].astro');

const ID = 'c0000000-0000-4000-8000-000000000001';

async function save(): Promise<string> {
  const container = await AstroContainer.create();
  const form = new FormData();
  for (const [name, value] of Object.entries({ title: 'My report', summary: '', visibility: 'public', markup: 'Two words' })) form.set(name, value);
  const url = `https://localhost/officer-area/news/${ID}`;
  const response = await container.renderToResponse(EditPage, { params: { id: ID }, request: new Request(url, { method: 'POST', body: form, headers: { origin: 'https://localhost' } }) });
  expect(response.status).toBe(200);
  return response.text();
}

describe('the edit page for a save posted with no session', () => {
  beforeEach(() => {
    counted.calls = 0;
  });

  it('gives the text back and counts nothing', async () => {
    const html = await save();
    expect(html).toContain('Your sign-in timed out. Your text is still here.');
    expect(html).toContain('Two words</textarea>');
    expect(html).toMatch(/<p class="hint" id="markup-length" data-length[^>]*><\/p>/);
    expect(counted.calls).toBe(0);
  });
});
