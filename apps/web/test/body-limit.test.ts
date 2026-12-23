// Every body Astro reads is capped at 64 KiB (astro.config.mjs), for every address. One file under src alone may read a body past
// Astro, with limits of its own: src/lib/editor/picture-upload.ts, for an officer's picture. This holds the rest to it.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const ALLOWED = 'src/lib/editor/picture-upload.ts';
/** Node's request, by its type or by the way from the answer to it (server/answer.mjs). Comments do not count. */
const PAST_ASTRO = /\bIncomingMessage\b|\.req\b|\[\s*['"`]req['"`]\s*\]|\{[^{}]*\breq\b[^{}]*\}\s*=\s*(?:await\s+)?currentAnswer/;
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
const readsPast = (text: string) => PAST_ASTRO.test(code(text));
const files = readdirSync(`${root}src`, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(?:ts|astro|mjs|js)$/.test(f) && !/\.test\.ts$/.test(f) && !f.startsWith('gen/')).map((f) => `src/${f}`);

describe('the limit on what a request may send', () => {
  it('is 64 KiB for everything Astro reads', () => {
    const config = code(readFileSync(`${root}astro.config.mjs`, 'utf8'));
    expect(config.match(/bodySizeLimit:\s*([^,}\s][^,}]*)/g)).toEqual(['bodySizeLimit: 64 * 1024 ']);
  });

  it('is passed by one file alone, and by one page through it', () => {
    expect(files.length).toBeGreaterThan(150);
    expect(files.filter((f) => readsPast(readFileSync(root + f, 'utf8')))).toEqual([ALLOWED]);
    const users = files.filter((f) => f !== ALLOWED && /from\s+['"][^'"]*\/picture-upload['"]/.test(readFileSync(root + f, 'utf8')));
    expect(users).toEqual(['src/lib/editor/add-picture.ts']);
    expect(files.filter((f) => /from\s+['"][^'"]*\/add-picture['"]/.test(readFileSync(root + f, 'utf8')))).toEqual(['src/pages/officer-area/pictures/[id]/add.astro']);
  });

  it.each([
    'const { req } = currentAnswer()!;',
    'currentAnswer()?.req.on("data", take)',
    "import type { IncomingMessage } from 'node:http';",
    'const r = (answer as never)["req"];',
  ])('sees a file that would: %s', (line) => {
    expect(readsPast(line)).toBe(true);
  });
  it('does not take a word in a comment, or an answer that is only written, for one', () => {
    for (const line of ['// answer.req is Node’s', '/* IncomingMessage */', 'serve({ answer: currentAnswer() }, request);']) expect(readsPast(line)).toBe(false);
  });
});
