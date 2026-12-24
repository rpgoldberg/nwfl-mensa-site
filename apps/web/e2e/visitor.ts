// The site counts searches per visitor, by the edge's CF-Connecting-IP, and every request without one in a single shared
// bucket. A spec that searches says `test.use(OWN_VISITOR)`: each of its tests is a visitor of its own then (an IPv6 /64
// in the documentation range, from the test's id, project and retry), so the tests never use up each other's searches or
// the shared bucket.
import type { TestInfo } from '@playwright/test';

export function visitorFor(info: Pick<TestInfo, 'testId' | 'retry'> & { project: { name: string } }): string {
  let h = 0;
  for (const c of `${info.testId} ${info.project.name} ${info.retry}`) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return `2001:db8:${(h >>> 16).toString(16)}:${(h & 0xffff).toString(16)}::1`;
}

export const OWN_VISITOR = {
  // eslint-disable-next-line no-empty-pattern -- Playwright reads a fixture's needs from this destructuring; this one needs none.
  extraHTTPHeaders: async ({}, use: (headers: Record<string, string>) => Promise<void>, info: TestInfo) => use({ 'CF-Connecting-IP': visitorFor(info) }),
};
