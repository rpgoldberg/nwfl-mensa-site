// An issue's figures: a table to a screen reader however the page's style shows it, on a phone in blocks.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { expect, it } from 'vitest';
import FigureTable from '../../src/components/FigureTable.astro';

it('names its caption, its columns and each row, with the roles in the markup', async () => {
  const container = await AstroContainer.create();
  const html = await container.renderToString(FigureTable, { props: { caption: 'Made-up period', column: 'Count', rows: [['New members', '5'], ['Total <members>', '104']] } });
  expect(html).toContain('<caption>Made-up period</caption>');
  expect(html).toMatch(/<table[^>]* role="table"/);
  expect([...html.matchAll(/role="columnheader"[^>]*>([^<]*)</g)].map((m) => m[1])).toEqual(['Item', 'Count']);
  expect([...html.matchAll(/role="rowheader"[^>]*>([^<]*)<\/th><td role="cell"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]])).toEqual([['New members', '5'], ['Total &lt;members&gt;', '104']]);
  // A part of a table without a role is one a screen reader may lose once it is shown in blocks.
  expect(html.match(/<(tr|th|td)\b(?![^>]* role=)[^>]*>/g)).toBeNull();
});
