// A connection is checked out in ONE place, src/db/checkout.ts, which listens for its end; and a pool is made only
// where guardPool takes it. Read from the syntax tree, so a comment is no finding and a renamed variable is one.
// A `connect` of anything else (a socket, say) is a finding too: name it here when there is one.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const API = fileURLToPath(new URL('../..', import.meta.url));
const CHECKOUT = 'src/db/checkout.ts';
const POOLS = ['src/db/pool.ts', 'src/pdf/worker.ts'];

const MADE = ['Pool', 'Client'];

/** Each use of a `connect`, and each pg Pool or Client made, as `<what>:<line>`. */
function found(source: string): string[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const say = (what: string, node: ts.Node): void => void out.push(`${what}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
  const compared = (node: ts.Node): boolean =>
    ts.isBinaryExpression(node.parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.parent.operatorToken.kind);
  const asked = (node: ts.Node): boolean => ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && node.parent.right === node;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'connect' && !compared(node)) say('connect', node);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'connect') say('connect', node);
    if (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText() === 'connect') say('connect', node);
    if (ts.isImportSpecifier(node) && ['connect', 'Pool', 'Client'].includes((node.propertyName ?? node.name).text) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
      const from = (node.parent.parent.parent.moduleSpecifier as ts.StringLiteral).text;
      if (/^(?:pg|pg-pool|node:net|node:tls|net|tls)$/.test(from)) say('import', node);
    }
    // Any use of the driver's classes as a value: made, named anew, extended. `instanceof` only asks.
    if (ts.isPropertyAccessExpression(node) && MADE.includes(node.name.text) && !asked(node)) say(node.name.text, node);
    if (ts.isBindingElement(node) && MADE.includes((node.propertyName ?? node.name).getText())) say((node.propertyName ?? node.name).getText(), node);
    if (ts.isStringLiteralLike(node) && node.text === 'pg-pool') say('pg-pool', node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

const sources = ['src', 'scripts']
  .flatMap((dir) => readdirSync(path.join(API, dir), { recursive: true, encoding: 'utf8' }).map((name) => path.posix.join(dir, name)))
  .filter((name) => /\.[cm]?[jt]s$/.test(name) && !name.endsWith('.test.ts') && !name.startsWith('src/gen/'));

describe('connections are checked out in one place', () => {
  it('finds each way round it', () => {
    for (const [source, what] of [
      ['const c = await pool.connect();', 'connect:1'],
      ['\ndb.connect!().then(f);', 'connect:2'],
      ['await deps.db?.connect?.();', 'connect:1'],
      ["await pool['connect']();", 'connect:1'],
      ['const take = pool.connect.bind(pool);', 'connect:1'],
      ['const { connect } = pool;', 'connect:1'],
      ['const { connect: take } = pool;', 'connect:1'],
      ["import { Client } from 'pg';", 'import:1'],
      ["import { Pool as P } from 'pg';", 'import:1'],
      ['const c = new pg.Client(config);', 'Client:1'],
      ['const p = new pg.Pool(config);', 'Pool:1'],
      ['const { Pool } = pg;', 'Pool:1'],
      ['const { Client: C } = pg;', 'Client:1'],
      ['const { native: { Pool } } = pg;', 'Pool:1'],
      ['const P = pg.Pool;', 'Pool:1'],
      ['class Mine extends pg.Pool {}', 'Pool:1'],
      ["import P from 'pg-pool';", 'pg-pool:1'],
      ["const P = require('pg-pool');", 'pg-pool:1'],
    ] as const) {
      expect(found(source), source).toEqual([what]);
    }
    for (const fine of ['// pool.connect()', 'if (db.connect === undefined) stop();', "import type { Pool } from 'pg';", "import { type Client } from 'pg';", 'await checkout(pool);', 'if (db instanceof pg.Pool) go();', 'function f(pool: pg.Pool) {}']) {
      expect(found(fine), fine).toEqual([]);
    }
  });

  it('in the API\'s sources, only the checkout connects and only the two pools are made', () => {
    // The controls: the sources are read, and the allowed places are where they are said to be.
    expect(sources.length).toBeGreaterThan(100);
    const all = sources.flatMap((name) => found(readFileSync(path.join(API, name), 'utf8')).map((what) => `${name} ${what.split(':')[0] as string}`));
    expect(all.sort()).toEqual([`${CHECKOUT} connect`, ...POOLS.map((name) => `${name} Pool`)].sort());
  });

  it('gives each pool it makes to guardPool', () => {
    for (const name of POOLS) expect(readFileSync(path.join(API, name), 'utf8')).toMatch(/return guardPool\(new pg\.Pool\(/);
  });
});
