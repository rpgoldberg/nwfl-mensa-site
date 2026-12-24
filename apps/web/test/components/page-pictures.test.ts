// The pictures on Home, an event's page, About us and Join, rendered by Astro's container from an API on
// loopback; every word is made up. Without a picture, for whatever reason, a page is what it always was.
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventCategory, EventService, EventVisibility, OccurrenceStatus } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { PictureCrop, PicturePlace, PictureService, PictureSize } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import About from '../../src/pages/about.astro';
import EventPage from '../../src/pages/events/[id].astro';
import Home from '../../src/pages/index.astro';
import Join from '../../src/pages/join.astro';

// The site's own texts as the build makes them: here there is no build, and so no store of them.
vi.mock('astro:content', async () => {
  const { createSatteriMarkdownProcessor } = await import('@astrojs/markdown-satteri');
  const { createComponent, unescapeHTML } = await import('astro/runtime/server/index.js');
  const { readFileSync } = await import('node:fs');
  return {
    getEntry: async (_collection: string, id: string) => ({ rendered: { html: (await (await createSatteriMarkdownProcessor()).render(readFileSync(`content/site/${id}.md`, 'utf8'))).code } }),
    render: (entry: { rendered: { html: string } }) => ({ Content: createComponent(() => unescapeHTML(entry.rendered.html) as never) }),
  };
});

const SERIES = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const ids = { [PicturePlace.HOME]: 'a1', [PicturePlace.ABOUT_FIRST]: 'a2', [PicturePlace.ABOUT_SECOND]: 'a3', [PicturePlace.JOIN]: 'a4', [PicturePlace.EVENT]: 'a5' } as Record<number, string>;
const PAGES = { home: [Home, '/', {}], event: [EventPage, `/events/${SERIES}_2026-11-04`, { id: `${SERIES}_2026-11-04` }], about: [About, '/about', {}], join: [Join, '/join', {}] } as const;
type Name = keyof typeof PAGES;

const api = { mode: 'none' as 'none' | 'pictures' | 'down' | 'old', tall: false };
let container: AstroContainer;
let close: () => Promise<void> = async () => {};

beforeAll(async () => {
  const adapter = connectNodeAdapter({
    grpc: true, grpcWeb: false, connect: false,
    routes: (router) => {
      router.service(ContentService, { listPublishedItems: () => ({ items: [] }), getRoster: () => ({ offices: [] }) });
      router.service(EventService, {
        listOccurrences: () => ({ occurrences: [] }),
        listSeries: () => ({ series: [{ id: SERIES, title: 'Wednesday Lunchers', category: EventCategory.LUNCH }] }),
        getOccurrence: () => ({ occurrence: { id: `${SERIES}:2026-11-04`, seriesId: SERIES, title: 'Wednesday Lunchers', visibility: EventVisibility.PUBLIC, status: OccurrenceStatus.SCHEDULED, localDate: { year: 2026, month: 11, day: 4 } } }),
      });
      router.service(PictureService, {
        getPlacedPicture: ({ place }) => {
          if (api.mode === 'down') throw new ConnectError('gone', Code.Unavailable);
          if (api.mode === 'old') throw new ConnectError('no such call', Code.Unimplemented);
          if (api.mode === 'none') return {};
          const [w, h] = api.tall ? [683, 1024] : [1024, 683];
          return { picture: { pictureId: ids[place]!, caption: 'Lunch & laughter', altText: 'Six people "at" a table', takenMonth: { year: 2026, month: 10 }, crop: PictureCrop.TOP_RIGHT, copies: [{ size: PictureSize.WEBP_512, width: Math.round(w / 2), height: Math.round(h / 2) }, { size: PictureSize.WEBP_1024, width: w, height: h }, { size: PictureSize.JPEG_1024, width: w, height: h }] } };
        },
      });
    },
  });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => void adapter(req, res));
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () => new Promise((resolve) => (server.close(() => resolve()), sessions.forEach((s) => s.destroy())));
  process.env['API_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  container = await AstroContainer.create();
});
afterAll(async () => {
  delete process.env['API_URL'];
  await close();
});
let clock = 1_000_000;
beforeEach(() => {
  // Past the pause that a test before left behind.
  vi.spyOn(performance, 'now').mockReturnValue((clock += 60_000));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(api, { mode: 'none', tall: false });
});

const render = async (name: Name, headers: Record<string, string> = {}) => {
  const [page, path, params] = PAGES[name];
  const response = await container.renderToResponse(page, { request: new Request(`http://localhost${path}`, { headers }), locals: {}, params });
  return { status: response.status, html: await response.text() };
};
const figures = (html: string) => [...html.matchAll(/<figure[\s\S]*?<\/figure>/g)].map((m) => m[0]);
const before = (html: string, one: string, two: string) => {
  expect(html.indexOf(one), one).toBeGreaterThan(-1);
  expect(html.indexOf(one)).toBeLessThan(html.indexOf(two));
};

describe('a page without a picture', () => {
  it.each(Object.keys(PAGES) as Name[])('%s is the same, byte for byte, when there is none, when the API fails, and when it does not know the call', async (name) => {
    const none = await render(name);
    expect(none.status).toBe(200);
    expect(none.html).not.toMatch(/figure|\/pictures\/|picture/i);
    for (const mode of ['down', 'old'] as const) {
      vi.mocked(performance.now).mockReturnValue((clock += 60_000));
      api.mode = mode;
      expect(await render(name), mode).toEqual(none);
    }
  });

  it('has nothing where the picture would be, and the whole text', async () => {
    expect((await render('home')).html).toMatch(/See all events<\/a><\/p>\s*<\/section>\s*<section class="card issue/);
    expect((await render('event')).html).toMatch(/<\/dl>\s*<p class="btns">/);
    const { getEntry } = await import('astro:content');
    for (const name of ['about', 'join'] as const) expect((await render(name)).html, name).toContain(`<div class="prose" data-source="static">${(await getEntry('site', name))!.rendered!.html}</div>`);
  });
});

describe('a page with its picture', () => {
  beforeEach(() => void (api.mode = 'pictures'));

  it('is otherwise the same page', async () => {
    for (const name of Object.keys(PAGES) as Name[]) {
      const { html } = await render(name);
      api.mode = 'none';
      const plain = (await render(name)).html;
      api.mode = 'pictures';
      expect(figures(html).reduce((rest, figure) => rest.replace(figure, ''), html).replace(/\s+/g, ' ').replace(/> </g, '><'), name).toBe(plain.replace(/\s+/g, ' ').replace(/> </g, '><'));
    }
  });

  it('Home: under "Coming up", cropped around its point', async () => {
    const { html } = await render('home');
    expect(figures(html)).toHaveLength(1);
    const [figure] = figures(html);
    before(html, 'See all events', '/pictures/a1/');
    before(html, '/pictures/a1/', 'Join Mensa');
    expect(figure).toMatch(/class="[^"]*shot--crop[^"]*crop-top-right/);
    expect(figure).toContain('srcset="/pictures/a1/512 512w, /pictures/a1/1024 1024w"');
    expect(figure).toMatch(/<source type="image\/webp"[^>]* sizes="[^"]+"/);
    expect(figure).toMatch(/<img src="\/pictures\/a1\/1024-jpeg" alt="Six people (?:&#34;|&quot;)at(?:&#34;|&quot;) a table" width="1024" height="683" loading="lazy"/);
    expect(figure).toMatch(/<figcaption>\s*Lunch &amp; laughter\s*<\/figcaption>/);
    // One script by its name, for the words behind the picture; no other, and no style or handler of its own.
    const words = '<script type="module" src="/scripts/picture-words.js"></script>';
    expect(figure!.split(words)).toHaveLength(2);
    expect(figure!.replace(words, '')).not.toMatch(/<script|\sstyle=|\son[a-z]+=/i);
    expect(figure).toMatch(/<span class="shot__words" aria-hidden="true"[^>]*>Six people (?:&#34;|&quot;)at(?:&#34;|&quot;) a table<\/span>/);
  });

  it("an event's page: under the facts, with the words that say when", async () => {
    const { html } = await render('event');
    before(html, '</dl>', '/pictures/a5/');
    before(html, '/pictures/a5/', 'Add to my calendar');
    expect(figures(html)[0]!.replace(/\s+/g, ' ')).toMatch(/<figcaption> ?<span class="shot__when">From an earlier lunch, October 2026<\/span> ?Lunch &amp; laughter ?<\/figcaption>/);
    expect(figures(html)[0]).not.toContain('crop');
  });

  it('About us: two, one after the introduction and one before Gifted Youth; the first is not lazy', async () => {
    const { html } = await render('about');
    before(html, 'everyone is welcome to visit.', '/pictures/a2/');
    before(html, '/pictures/a2/', 'Our history</h2>');
    before(html, 'Our history</h2>', '/pictures/a3/');
    before(html, '/pictures/a3/', 'Gifted Youth</h2>');
    expect(figures(html).map((figure) => figure.includes('loading="lazy"'))).toEqual([false, true]);
  });

  it('Join: one, before "Visit us first"', async () => {
    const { html } = await render('join');
    before(html, 'Admission for gifted youth', '/pictures/a4/');
    before(html, '/pictures/a4/', 'Visit us first</h2>');
  });

  it('offers a reader who saves data the smallest copy and no other', async () => {
    const [figure] = figures((await render('home', { 'save-data': 'on' })).html);
    expect(new Set([...figure!.matchAll(/\/pictures\/[^" ]+/g)].map((m) => m[0]))).toEqual(new Set(['/pictures/a1/512']));
    expect(figure).toMatch(/width="512" height="342"/);
    expect(figures((await render('home', { 'save-data': 'off' })).html)[0]).toContain('/1024');
  });

  it('keeps a tall picture from filling the screen', async () => {
    api.tall = true;
    const { html } = await render('join');
    expect(figures(html)[0]).toMatch(/class="[^"]*shot--tall/);
    expect(figures(html)[0]).toMatch(/width="683" height="1024"/);
  });
});
