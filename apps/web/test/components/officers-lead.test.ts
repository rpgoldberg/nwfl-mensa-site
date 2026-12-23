// The officers page promises the email addresses only where it shows at least one. All names are made up.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiUnavailable } from '../../src/lib/api/client';
import Officers from '../../src/pages/officers.astro';

const site = vi.hoisted(() => ({ offices: (() => Promise.resolve([])) as () => Promise<unknown[]>, publicOnly: false }));
vi.mock('../../src/data', async (actual) => ({ ...(await actual<object>()), liveData: () => ({ offices: () => site.offices() }) }));
vi.mock('astro:env/server', async (actual) => ({
  ...(await actual<object>()),
  get PUBLIC_ONLY() {
    return site.publicOnly;
  },
}));

const WITH = 'Who holds each office, and the email address for each one.';
const WITHOUT = 'Who holds each office.';
const office = (slug: string, holders: string[], verified: boolean) => ({ slug, title: slug, holders, alias: verified ? `${slug}@nwflmensa.us` : '', aliasVerified: verified, source: 'submitted' });

const said = async () => {
  const html = await (await (await AstroContainer.create()).renderToResponse(Officers, { request: new Request('http://localhost/officers'), locals: {} })).text();
  return { lead: /<p class="lead">([^<]*)<\/p>/.exec(html)?.[1], description: /<meta name="description" content="([^"]*)"/.exec(html)?.[1], shown: html.includes('mailto:') };
};

beforeEach(() => {
  site.publicOnly = false;
});

it.each([
  ['one address shown', [office('president', ['Alex Sample'], true), office('editor', ['Jo Example'], false)]],
  ['only the one to write to about a vacant seat', [office('president', [], true)]],
])('names the addresses with %s', async (_name, offices) => {
  site.offices = () => Promise.resolve(offices);
  expect(await said()).toEqual({ lead: WITH, description: WITH, shown: true });
});

it.each([
  ['none shown', [office('president', ['Alex Sample'], false)]],
  ['a vacant seat’s own address, which is not shown', [office('editor', [], true)]],
  ['nobody listed', []],
])('leaves them out with %s', async (_name, offices) => {
  site.offices = () => Promise.resolve(offices);
  expect(await said()).toEqual({ lead: WITHOUT, description: WITHOUT, shown: false });
});

it('leaves them out where the list itself is not shown: the API down, or the public-only build', async () => {
  site.offices = () => Promise.reject(new ApiUnavailable('GetRoster'));
  expect(await said()).toEqual({ lead: WITHOUT, description: WITHOUT, shown: false });
  site.publicOnly = true;
  site.offices = () => Promise.resolve([office('president', ['Alex Sample'], true)]);
  expect(await said()).toEqual({ lead: WITHOUT, description: WITHOUT, shown: false });
});
