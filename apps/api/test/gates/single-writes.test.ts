// A write goes through inTransaction, so that a caller whose connection was lost hears the truth: "try again" when it was
// undone, "check before you try again" when COMMIT got no answer. A single statement on the pool commits by itself, and
// its lost answer reads as "try again" though it may have been saved. So each statement that may write, on anything but a
// transaction's own client, is named below with why its repeat does no harm. What may write is read from the statement
// (INSERT, UPDATE, DELETE, MERGE) and from the migrations (every function not declared STABLE or IMMUTABLE).
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const API = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');

/** Written on a client that may be a pool's: `<file> <what>`, and why. */
const NAMED: Record<string, string> = {
  'src/content/proofs.ts render_job_let_go': 'lets go of a PDF that is out of date, before its reader is refused it; the next read does it again',
  'src/content/signoff.ts edition_freeze_signoff': 'written on the client its caller gives, which is a transaction\'s: the freeze (editions.ts)',
  'src/ledger/ledger.ts publication_ledger_lock': 'written on the client its caller gives, which is a transaction\'s: inTx, above, opens one for a pool',
  'src/ledger/ledger.ts publication_ledger_original': 'reads an original and audits the reading; a repeat is a second reading, and audited so',
  'src/ledger/ledger.ts publication_ledger_record': 'written on the client its caller gives, which is a transaction\'s: inTx, above, opens one for a pool',
  'src/ledger/ledger.ts publication_ledger_record_file': 'written on the client its caller gives, which is a transaction\'s: inTx, above, opens one for a pool',
  'src/load/links.ts pdf_links_attach': 'written on the client its caller gives, which is a transaction\'s: the load and the links command',
  'src/pdf/regenerate.ts pdf_copy_put': 'the worker\'s, in its own statement; no person is told of it, and a copy is put under the claim and its input hash',
  'src/pdf/regenerate.ts pdf_regen_claim': 'the worker\'s, in its own statement; no person is told of it, and a claim nobody heard of runs out, and the file is claimed again',
  'src/pdf/regenerate.ts pdf_regen_finish': 'written on the client its caller gives, which is a transaction\'s: recordClaimedFile (ledger.ts)',
  'src/pdf/regenerate.ts pdf_regen_original': 'the worker\'s, in its own statement; no person is told of it, and it reads under the claim',
  'src/pdf/regenerate.ts pdf_regen_request_files': 'the worker\'s, in its own statement; no person is told of it, and a file already queued is queued once',
  'src/pdf/store.ts pdf_original_put': 'written on the client its caller gives, which is a transaction\'s: the load',
  'src/redaction/file-marks.ts redaction_mark_add_file': 'written on the client its caller gives, which is a transaction\'s: the load',
  'src/render/finals.ts INSERT INTO': 'written on the client its caller gives, which is a transaction\'s: the freeze, the keeper and RemakeFinals',
  'src/render/proof.ts INSERT INTO': 'written on the client its caller gives, which is a transaction\'s: the freeze (editions.ts)',
  'src/render/render-job.ts render_job_claim': 'the worker\'s, in its own statement; no person is told of it, and a claim nobody heard of runs out, and the job is claimed again',
  'src/render/render-job.ts render_job_finish': 'the worker\'s, in its own statement; no person is told of it, and it ends a job once, under its claim',
  'src/render/render-job.ts render_job_input': 'the worker\'s, in its own statement; no person is told of it, and it reads under the claim',
  'src/search/items.ts search_item_put': 'written on the client its caller gives, which is a transaction\'s: the ledger\'s and the backfill\'s',
  'src/search/pages.ts search_page_put': 'the worker\'s, in its own statement; no person is told of it, and a page is put in place of itself',
  'src/search/pages.ts search_page_sweep': 'the worker\'s, in its own statement; no person is told of it, and what is swept is gone',
};

/** The database's functions that may write, by their last definition; a trigger's is never called by a statement. */
function writers(): Set<string> {
  const names = new Set<string>();
  const dir = path.join(API, 'migrations');
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()) {
    for (const [, fn, head] of readFileSync(path.join(dir, name), 'utf8').matchAll(/CREATE (?:OR REPLACE )?FUNCTION ([a-z_0-9]+)\s*\((.*?)\bAS \$/gs)) {
      if (/\b(?:STABLE|IMMUTABLE)\b|\bRETURNS trigger\b/.test(head as string)) names.delete(fn as string);
      else names.add(fn as string);
    }
  }
  return names;
}
const WRITERS = writers();

/** What a statement may write with: the words, or the functions it calls. */
function writes(sql: string): string[] {
  const words = [...sql.matchAll(/\b(INSERT INTO|DELETE FROM|MERGE INTO)\b|\bUPDATE\s+(?!OF\b|SKIP\b|NOWAIT\b)[a-z_]+\s+(?:[a-z]+\s+)?SET\b/g)].map((m) => m[1] ?? 'UPDATE');
  const calls = [...sql.matchAll(/(?<!['\w])([a-z_0-9]+)\s*\(/g)].map((m) => m[1] as string).filter((name) => WRITERS.has(name));
  return [...new Set([...words, ...calls])];
}

/** Every `x.query(text)` of the files whose x is no transaction's client (it cannot be released) and whose text may write. */
function outside(files: readonly string[], options: ts.CompilerOptions, host?: ts.CompilerHost): string[] {
  const program = ts.createProgram([...files], options, host);
  const checker = program.getTypeChecker();
  const out: string[] = [];
  /** The text of an expression, with that of each constant it names, two deep. */
  const textOf = (node: ts.Node, depth = 0): string => {
    let text = node.getText();
    const visit = (inner: ts.Node): void => {
      if (ts.isIdentifier(inner) && depth < 2) {
        let symbol = checker.getSymbolAtLocation(inner);
        if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
        const declared = symbol?.valueDeclaration;
        if (declared !== undefined && ts.isVariableDeclaration(declared) && declared.initializer !== undefined && !declared.getSourceFile().isDeclarationFile) text += `\n${textOf(declared.initializer, depth + 1)}`;
      }
      ts.forEachChild(inner, visit);
    };
    visit(node);
    return text;
  };
  for (const name of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'query' && node.arguments[0] !== undefined) {
        const on = checker.getNonNullableType(checker.getTypeAtLocation(node.expression.expression));
        if (on.getProperty('release') === undefined) for (const what of writes(textOf(node.arguments[0]))) out.push(`${path.relative(API, name)} ${what}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(program.getSourceFile(name) as ts.SourceFile);
  }
  return [...new Set(out)].sort();
}

describe('a write outside a transaction', () => {
  it('is found, by its words, by its function and through a constant; a read and a transaction\'s own write are not', () => {
    expect(WRITERS.has('approval_rule_set')).toBe(true);
    expect(WRITERS.has('signoff_tiers')).toBe(false);
    const source = `interface Pool { query(text: string): void } interface Client extends Pool { release(): void }
      declare const db: Pool; declare const tx: Client; declare const deps: { db?: Pool };
      const PUT = \`SELECT search_item_put($1)\`;
      db.query('INSERT INTO office (slug) VALUES ($1)');
      deps.db?.query(\`UPDATE office SET title = $1\`);
      db.query(PUT);
      db.query('SELECT 1 FROM office FOR UPDATE OF office');
      db.query("SELECT has_function_privilege('approval_rule_set(text)', 'EXECUTE')");
      tx.query('DELETE FROM office');`;
    const file = path.join(API, 'src/made-up.ts');
    const host = ts.createCompilerHost({});
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.getSourceFile = (name, ...rest) => (name === file ? ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true) : getSourceFile(name, ...rest));
    host.fileExists = (name) => name === file || fileExists(name);
    expect(outside([file], { strict: true }, host)).toEqual(['src/made-up.ts INSERT INTO', 'src/made-up.ts UPDATE', 'src/made-up.ts search_item_put']);
  }, 60_000);

  it('is one of those named here, each with its reason', () => {
    const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(API, 'tsconfig.json'), (name) => readFileSync(name, 'utf8')).config, ts.sys, API);
    const files = config.fileNames.filter((name) => name.startsWith(`${API}/src/`) && !name.endsWith('.test.ts') && !name.includes('/src/gen/'));
    expect(files.length).toBeGreaterThan(100);
    expect(outside(files, config.options)).toEqual(Object.keys(NAMED).sort());
  }, 180_000);
});

/** In code after a transaction, in the same function: each use of the pool, `<file> <function> <what is read>`. */
function afterCommit(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const isPool = (node: ts.Node): boolean => /^(deps\.)?db$/.test(node.getText(source));
  const nameOf = (fn: ts.Node): string => {
    const holder = fn.parent;
    const named = ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) ? fn : ts.isPropertyAssignment(holder) || ts.isVariableDeclaration(holder) ? holder : undefined;
    return named?.name?.getText(source) ?? 'a function';
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && /^(inTransaction|tx)$/.test(node.expression.getText(source))) {
      const fn = ts.findAncestor(node, (above) => above !== node && ts.isFunctionLike(above));
      const look = (inner: ts.Node): void => {
        if (inner.pos >= node.end && ts.isCallExpression(inner) && !/^(inTransaction|tx)$/.test(inner.expression.getText(source))) {
          const on = ts.isPropertyAccessExpression(inner.expression) && isPool(inner.expression.expression);
          if (on || inner.arguments.some(isPool)) out.push(`${path.relative(API, name)} ${nameOf(fn as ts.Node)} ${inner.expression.getText(source)}`);
        }
        ts.forEachChild(inner, look);
      };
      if (fn !== undefined) look(fn);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(out)].sort();
}

/** A connection lost there says "it was not made" of a change that was; so each is named, with why no person is told so. */
const READ_AFTER: Record<string, string> = {
  'src/content/editions.ts getEditionIssue editionMessages': 'a read: nothing but the record of the reading is written, and a repeat is a second reading, audited so',
  'src/content/editions.ts getEditionIssue latestFinals': 'a read: nothing but the record of the reading is written, and a repeat is a second reading, audited so',
  'src/content/editions.ts getEditionIssue latestProofs': 'a read: nothing but the record of the reading is written, and a repeat is a second reading, audited so',
  'src/ledger/ledger.ts inTx fn': 'not after it but instead of it: the client its caller gives',
  'src/membership/service.ts submitSignup db.query': 'the transaction before it ended the call, or wrote nothing',
  'src/membership/service.ts submitSignup maySignUpAgain': 'the transaction before it ended the call, or wrote nothing',
  'src/membership/service.ts submitSignup openSignup': 'the transaction before it ended the call, or wrote nothing',
  'src/pictures/clearing.ts clearNight db.query': 'the nightly clearing\'s: no person is told of it, and a night that ends early leaves its work to the next',
};

describe('a read after the change is made', () => {
  it('is found by the pool it uses; one inside the transaction, or before it, is not', () => {
    const made = `const handlers = {
      save: async () => { await before(db); await inTransaction(db, async (client) => { await answer(client); }); return answer(db, 1); },
      put: async () => { const row = await tx((client) => one(client)); return deps.db.query(row); },
      good: async () => { await db.query('SELECT 1'); return inTransaction(db, async (client) => answer(client)); },
    };`;
    expect(afterCommit(path.join(API, 'src/made-up.ts'), made)).toEqual(['src/made-up.ts put deps.db.query', 'src/made-up.ts save answer']);
  });

  it('is one of those named here, each with its reason', () => {
    const src = path.join(API, 'src');
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.startsWith('gen/')).map((name) => path.join(src, name));
    expect(files.flatMap((name) => afterCommit(name, readFileSync(name, 'utf8'))).sort()).toEqual(Object.keys(READ_AFTER).sort());
  });
});
