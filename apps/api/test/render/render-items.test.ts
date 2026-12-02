// ============================================================================
// NEWS-RENDER R0's acceptance items against the real Typst binary (NWFL_TYPST;
// CI installs the 0.15.1 release by checksum): 3 (no file reach, the
// template's own guard), 4 (no network), 5 (limits), 8 (PDF/UA-1 build and
// structure), 10 (glyph coverage), 11 (long words), 13 (deterministic).
// Every name and value here is made up.
// ============================================================================
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FONTS_DIR, loadCoverage } from '../../src/render/fonts.js';
import { MAX_BOX_TITLE, prepareIssue } from '../../src/render/prepare.js';
import { TEMPLATE } from '../../src/render/render.js';
import { DEFAULT_LIMITS, TYPST_ENV, runTypst, typstArgs } from '../../src/render/typst.js';
import { MASTHEAD_ID, PHOTO_ID, images, para, syntheticEdition, text, tree } from './fixture.js';
import { CREATED, HAVE_TYPST, TYPST, actualTexts, catalogue, inspect, nodes, realRender, scratchDir, squeeze } from './inspect.js';

type Json = Record<string, unknown>;
const scratch = scratchDir();
afterAll(() => scratch.remove());
const pdfOf = async (input: unknown, extra = {}): Promise<Buffer> => {
  const outcome = await realRender(input, images(), scratch.dir, extra);
  if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
  return outcome.pdf;
};
const withPiece = (blocks: Json[]): Json => {
  const e = syntheticEdition();
  ((e['pieces'] as Json[])[0] as Json)['tree'] = tree(...blocks);
  return e;
};

/** A root written by hand (not through prepare.ts), compiled as the renderer does. */
async function compileRaw(data: Json, files: Record<string, Buffer>, template = TEMPLATE, env?: Record<string, string>) {
  const job = mkdtempSync(path.join(scratch.dir, 'raw-'));
  const root = path.join(job, 'root');
  mkdirSync(path.join(root, 'img'), { recursive: true });
  mkdirSync(path.join(job, 'packages'), { mode: 0o555 });
  writeFileSync(path.join(root, 'issue.json'), JSON.stringify(data));
  copyFileSync(template, path.join(root, 'issue.typ'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(root, name), bytes);
  const run = await runTypst({ typst: TYPST as string, args: typstArgs({ root, fonts: FONTS_DIR, packages: path.join(job, 'packages'), creationSeconds: CREATED }), cwd: job, limits: DEFAULT_LIMITS, ...(env ? { env } : {}) });
  rmSync(job, { recursive: true, force: true });
  return { run, pdf: run.code === 0 && run.stdout !== null && run.stdout.length > 0 ? run.stdout : undefined };
}

describe.skipIf(!HAVE_TYPST)('item 3: the template draws only listed uuid images, by a path it builds', () => {
  it('draws nothing for an id of ../issue.json, /etc/passwd, an SVG name, a non-uuid, or a uuid off the list (even with its file present)', async () => {
    const prepared = prepareIssue(syntheticEdition(), { coverage: loadCoverage(), images: images() });
    const offList = '11111111-2222-4333-8444-555555555555';
    const bad = ['../issue.json', '/etc/passwd', 'logo.svg', 'logo', offList, `../img/${PHOTO_ID}`].map((fileId) => ({ type: 'image', fileId, alt: 'x' }));
    const data = { ...prepared.data, pieces: [{ section: 'front', position: 1, size: 'normal', title: 'Images', tree: { blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'before', bold: false, italic: false }] }, ...bad] } }] };
    const files = { [`img/${MASTHEAD_ID}.png`]: images()[0]?.bytes as Buffer, [`img/${offList}.png`]: images()[1]?.bytes as Buffer };
    const { run, pdf } = await compileRaw(data, files);
    expect(run.code).toBe(0);
    expect((await inspect(pdf as Buffer)).images).toBe(1);
  });
});

describe.skipIf(!HAVE_TYPST)('S3/N7: the template itself links https: and mailto: only', () => {
  it('draws no link for javascript:, file: or data: even when the data hands them over unchecked', async () => {
    const prepared = prepareIssue(syntheticEdition(), { coverage: loadCoverage(), images: images() });
    const link = (href: string) => ({ type: 'link', href, children: [{ type: 'text', text: `L-${href.slice(0, 4)}`, bold: false, italic: false }] });
    const hrefs = ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://ok.example/', 'mailto:a@example.org'];
    const events = [{ date: '2099-02-03', time: '6 PM', title: 'Games', venue: '', location: '', phone: '', url: 'javascript:alert(2)', urlText: 'javascript:alert(2)' }];
    const data = { ...prepared.data, events, pieces: [{ section: 'front', position: 1, size: 'normal', title: 'Links', tree: { blocks: [{ type: 'paragraph', children: hrefs.map(link) }] } }] };
    const { run, pdf } = await compileRaw(data, { [`img/${MASTHEAD_ID}.png`]: images()[0]?.bytes as Buffer, [`img/${PHOTO_ID}.png`]: images()[1]?.bytes as Buffer });
    expect(run.code).toBe(0);
    expect((await inspect(pdf as Buffer)).links.sort()).toEqual(['https://ok.example/', 'mailto:a@example.org']);
  });
});

describe.skipIf(!HAVE_TYPST)('N8: Unicode tag characters', () => {
  it('leave nothing in the PDF text layer', async () => {
    const outcome = await realRender(withPiece([para(text('QQA flag \u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} QQZ'))]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    const seen = await inspect(outcome.pdf);
    expect(seen.text + (await actualTexts(outcome.pdf)).join('')).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
    expect(squeeze(seen.text)).toContain('QQAflag\u{1f3f4}QQZ');
  });
});

describe.skipIf(!HAVE_TYPST)('item 4: no network', () => {
  const probe = path.join(scratch.dir, 'probe.typ');
  writeFileSync(probe, '#import "@preview/example:0.1.0": *\n#set document(title: "probe")\n#set text(lang: "en")\nprobe\n');

  it('a template importing a @preview package exits non-zero, the package path and cache empty and read-only', async () => {
    const { run, pdf } = await compileRaw({}, {}, probe);
    expect(run.code).not.toBe(0);
    expect(run.errors).toBeGreaterThan(0);
    expect(pdf).toBeUndefined();
  });

  it('Typst sends its package download through the proxy variables, so the closed local port is the only place it can reach', async () => {
    const seen: string[] = [];
    const server = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        seen.push(chunk.toString('latin1').split('\r\n')[0] as string);
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const proxy = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      const { run } = await compileRaw({}, {}, probe, { ...TYPST_ENV, HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy });
      expect(run.code).not.toBe(0);
    } finally {
      server.close();
    }
    // With no CA store, Typst's TLS setup fails before any connection (the API image ships none);
    // with one (CI's runner), its one attempt is a CONNECT to the proxy variable it was given.
    expect(seen).toEqual(existsSync('/etc/ssl/certs') ? ['CONNECT packages.typst.org:443 HTTP/1.1'] : []);
  });

  it('typed as text, an #import prints literally (the corpus holds it in every field)', async () => {
    const pdf = await pdfOf(withPiece([para(text('QQA #import "@preview/cetz:0.3.0": * QQZ'))]));
    expect(squeeze((await inspect(pdf)).text)).toContain('QQA#import"@preview/cetz:0.3.0":*QQZ');
  });
});

describe.skipIf(!HAVE_TYPST)('item 5: limits', () => {
  it('refuses a 10,000-event edition as over the memory cap, inside the wall time (it needs about 580 MB)', async () => {
    const e = syntheticEdition();
    e['events'] = Array.from({ length: 10_000 }, (_, i) => ({ date: `2099-02-${String((i % 28) + 1).padStart(2, '0')}`, time: '6:00 PM', title: `Event ${i}`, venue: 'Hall', location: 'Niceville', phone: '', url: '' }));
    const started = Date.now();
    const outcome = await realRender(e, images(), scratch.dir);
    const ms = Date.now() - started;
    expect(outcome, `${ms} ms`).toMatchObject({ kind: 'refused', code: 'limit' });
    expect(ms).toBeLessThan(DEFAULT_LIMITS.timeoutMs);
  }, 60_000);

  it('renders a 100,000-character piece inside the caps', async () => {
    const words = Array.from({ length: 12_500 }, (_, i) => `word${i % 1000}`).join(' ').slice(0, 100_000);
    const started = Date.now();
    const outcome = await realRender(withPiece([para(text(words))]), images(), scratch.dir);
    expect(outcome.kind, `${Date.now() - started} ms`).toBe('pdf');
  }, 60_000);

  it('refuses as limit when Typst runs out of address space, as timeout past the wall time, as output past the cap', async () => {
    expect(await realRender(syntheticEdition(), images(), scratch.dir, { limits: { ...DEFAULT_LIMITS, maxMemoryBytes: 16 * 1024 * 1024 } })).toMatchObject({ kind: 'refused', code: 'limit' });
    // A clock that stands still: preparing takes none of the 5 ms (S1 counts it), so Typst gets them all and is stopped.
    expect(await realRender(syntheticEdition(), images(), scratch.dir, { limits: { ...DEFAULT_LIMITS, timeoutMs: 5 }, clock: () => 0 })).toMatchObject({ kind: 'refused', code: 'timeout' });
    expect(await realRender(syntheticEdition(), images(), scratch.dir, { limits: { ...DEFAULT_LIMITS, maxOutputBytes: 10_000 } })).toMatchObject({ kind: 'refused', code: 'output' });
  });
});

describe.skipIf(!HAVE_TYPST)('item 8: PDF/UA-1, and its structure', () => {
  it('builds under --pdf-standard ua-1 with one H1, an H2 per titled box, tables with header cells, figures with their stored alt, en-US, every font embedded', async () => {
    const pdf = await pdfOf(syntheticEdition());
    const seen = await inspect(pdf);
    const cat = await catalogue(pdf);
    expect(cat.uaPart).toBe('1');
    expect(cat.lang).toBe('en-US');
    expect(cat.fonts.length).toBeGreaterThan(0);
    for (const font of cat.fonts) expect(font, font.name).toMatchObject({ embedded: true });
    expect(nodes(seen.structure, 'H1')).toHaveLength(1);
    // Executive Committee, 4 pieces, the treasurer, the membership figures (R3a), the event summary, 2 calendars, the puzzle, the ballot.
    expect(nodes(seen.structure, 'H2')).toHaveLength(12);
    const tables = nodes(seen.structure, 'Table');
    expect(tables).toHaveLength(5);
    for (const table of tables) expect(nodes([table], 'TH').length).toBeGreaterThan(0);
    expect(nodes(seen.structure, 'Figure').map((f) => f.alt).sort()).toEqual(['A blue square standing in for a photograph', 'Pensa Mensa'].sort());
    expect(String(seen.info['Title'])).toBe('Pensa Mensa, February-March 2099, Volume 99, Issue 1');
  });
});

describe.skipIf(!HAVE_TYPST)('item 9 (the size half, as far as R0 has text): the floor and the body size', () => {
  it('prints nothing under 9 pt, and body text at 11 pt', async () => {
    const seen = await inspect(await pdfOf(syntheticEdition()));
    const sizes = seen.items.filter((item) => item.str.trim() !== '').map((item) => item.size);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(9 - 0.01);
    const body = seen.items.find((item) => item.str.startsWith('We met at'));
    expect(body?.size).toBeCloseTo(11, 2);
  });
});

describe.skipIf(!HAVE_TYPST)('item 10: glyph coverage', () => {
  it('prints a character no font has (U+6F22) as a visible marker and warns glyph-missing, naming it', async () => {
    const outcome = await realRender(withPiece([para(text('QQA kanji 漢 QQZ'))]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    expect(outcome.warnings).toEqual([{ code: 'glyph-missing', count: 1, detail: 'U+6F22' }]);
    expect(squeeze((await inspect(outcome.pdf)).text)).toContain('QQAkanji[U+6F22]QQZ');
  });

  it('draws U+1F600, U+2713 and U+1F989 through the fallback fonts, and they extract exactly (A5)', async () => {
    const outcome = await realRender(withPiece([para(text('QQA smile \u{1f600} check ✓ owl \u{1f989} QQZ'))]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    expect(outcome.warnings).toEqual([]);
    expect(squeeze((await inspect(outcome.pdf)).text)).toContain('QQAsmile\u{1f600}check✓owl\u{1f989}QQZ');
  });

  it('sees only the vendored families: the environment turns off the fonts built into Typst (S8)', async () => {
    const families = async (env: Record<string, string>) => {
      const run = await runTypst({ typst: TYPST as string, args: ['fonts', '--font-path', FONTS_DIR, '--ignore-system-fonts'], cwd: scratch.dir, limits: DEFAULT_LIMITS, env });
      return (run.stdout ?? Buffer.alloc(0)).toString('utf8').trim().split('\n').sort();
    };
    expect(await families({ ...TYPST_ENV })).toEqual(['Atkinson Hyperlegible', 'DejaVu Sans', 'Lexend', 'Noto Emoji']);
    // The control: without it, a build with embedded fonts (it has the option) lists more; the image's build has
    // no embedded fonts and no option, and lists the same four.
    const without: Record<string, string> = Object.fromEntries(Object.entries(TYPST_ENV).filter(([name]) => name !== 'TYPST_IGNORE_EMBEDDED_FONTS'));
    const help = await runTypst({ typst: TYPST as string, args: ['fonts', '--help'], cwd: scratch.dir, limits: DEFAULT_LIMITS, env: { ...TYPST_ENV } });
    const embeds = (help.stdout ?? Buffer.alloc(0)).toString('utf8').includes('--ignore-embedded-fonts');
    const listed = await families(without);
    expect(listed).toEqual(expect.arrayContaining(['Atkinson Hyperlegible', 'DejaVu Sans', 'Lexend', 'Noto Emoji']));
    expect(listed.length > 4).toBe(embeds);
  });

  it('embeds only the vendored fonts: Typst loads no other (S8)', async () => {
    const outcome = await realRender(withPiece([para(text('Latin, עב, \u{1f600}, ✓')), { type: 'heading', level: 2, children: [text('A heading')] }]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    const names = (await catalogue(outcome.pdf)).fonts.map((font) => font.name.replace(/^[A-Z]{6}\+/, ''));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^(AtkinsonHyperlegible|Lexend|DejaVuSans|NotoEmoji)/);
  });

  it('logs no text of a forced Typst error: counts and template locations only (S4)', async () => {
    const outcome = await realRender(withPiece([para(text('Kestrel Ambry 漢'))]), images(), scratch.dir, { coverage: { missing: () => [] } });
    expect(outcome).toMatchObject({ kind: 'refused', code: 'typst' });
    const detail = (outcome as { detail?: string }).detail ?? '';
    // This error has no location in Typst's short format; a located one adds "issue.typ:line:col error".
    expect(detail).toMatch(/^\d+ errors?, \d+ warnings?(: (issue\.typ:\d+:\d+ (error|warning)(; )?)+)?$/);
    expect(JSON.stringify(outcome)).not.toMatch(/Kestrel|Ambry|漢/);
  });

  it('builds every character the coverage calls drawn, in every face the template uses', async () => {
    const coverage = loadCoverage();
    const drawn: string[] = [];
    for (let cp = 0x20; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (/\p{Cn}|\p{Co}|\p{Cc}|\p{Bidi_Control}/u.test(ch)) continue;
      if (coverage.missing(ch).length === 0) drawn.push(ch);
    }
    expect(drawn.length).toBeGreaterThan(342);
    const all = drawn.join(' ');
    const e = withPiece([para(text(all)), para(text(all, { bold: true })), para(text(all, { italic: true })), para(text(all, { bold: true, italic: true })), { type: 'heading', level: 2, children: [text(all)] }]);
    // The box titles (Lexend, the heading face), in pieces of the title cap (S4).
    for (let at = 0; at < 2000; at += MAX_BOX_TITLE) (e['pieces'] as Json[]).push({ section: 'column', position: 1, size: 'normal', title: all.slice(at, at + MAX_BOX_TITLE), tree: tree(para(text('x'))) });
    const outcome = await realRender(e, images(), scratch.dir);
    expect(outcome.kind, JSON.stringify({ ...outcome, pdf: undefined })).toBe('pdf');
    expect(outcome.warnings.filter((w) => w.code === 'glyph-missing')).toEqual([]);
  }, 60_000);
});

describe.skipIf(!HAVE_TYPST)('FIX-R0-2 item 4: titles at their caps, counted in characters as the database counts them', () => {
  const emoji = '\u{1F600}';
  const titled = (edition: number, piece: number): Json => {
    const e = withPiece([para(text('x'))]);
    (e['edition'] as Json)['title'] = emoji.repeat(edition);
    (e['pieces'] as Json[])[0] = { ...((e['pieces'] as Json[])[0] as Json), title: emoji.repeat(piece) };
    return e;
  };
  it('renders a 120-emoji edition title and a 200-emoji piece title; 121 or 201 is refused as input', async () => {
    const outcome = await realRender(titled(120, 200), images(), scratch.dir);
    expect(outcome.kind, JSON.stringify({ ...outcome, pdf: undefined })).toBe('pdf');
    expect(await realRender(titled(121, 200), images(), scratch.dir)).toEqual({ kind: 'refused', code: 'input', warnings: [], detail: 'issue-render input refused at $.edition.title' });
    expect(await realRender(titled(120, 201), images(), scratch.dir)).toEqual({ kind: 'refused', code: 'input', warnings: [], detail: 'issue-render input refused at $.pieces[0].title' });
  }, 60_000);
});

describe.skipIf(!HAVE_TYPST)('S5: what stands where a part is not shown', () => {
  const body = [
    para(text('QQA before '), { type: 'link', href: 'javascript:alert(1)', children: [text('hidden')] }, text(' after QQZ')),
    { type: 'unknown-block', children: [] },
    { type: 'members', children: [para(text('QQM members words QQN'))] },
  ];
  it('says what the web reader says in the members copy: "(not shown)" inline, "Part of this text is not shown." for a block', async () => {
    const outcome = await realRender(withPiece(body), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    const flat = squeeze((await inspect(outcome.pdf)).text);
    expect(flat).toContain('QQAbefore(notshown)afterQQZ');
    expect(flat).toContain('Partofthistextisnotshown.');
    expect(flat).toContain('QQMmemberswordsQQN');
    expect(flat).not.toContain('Members-onlypassage');
  });

  it('says the same in the public copy for what is not shown, and keeps the members-only placeholder for the members passage alone', async () => {
    const publicText = async (blocks: Json[]): Promise<string> => {
      const pub = withPiece(blocks);
      pub['audience'] = 'public';
      // R3a (D5): a public input carries no figures (issue-input.ts never gives them; prepare.ts refuses them).
      pub['treasurer'] = null;
      pub['membership'] = null;
      const outcome = await realRender(pub, images(), scratch.dir);
      if (outcome.kind !== 'pdf') throw new Error(outcome.code);
      return squeeze((await inspect(outcome.pdf)).text);
    };
    const placeholders = (flat: string): number => flat.split('Members-onlypassage,inthemembers\u2019copy.').length - 1;
    const flat = await publicText(body);
    expect(flat).not.toContain('QQM');
    // A redacted node is not in the members copy either: saying it is would be false.
    expect(flat).toContain('QQAbefore(notshown)afterQQZ');
    expect(flat).toContain('Partofthistextisnotshown.');
    expect(placeholders(flat) - placeholders(await publicText([para(text('plain'))]))).toBe(1);
  });
});

describe.skipIf(!HAVE_TYPST)('S3: nesting at the tree normaliser\u2019s depth', () => {
  const quotes = (n: number, inner: Json): Json => {
    let b = inner;
    for (let i = 0; i < n; i++) b = { type: 'quote', children: [b] };
    return b;
  };
  it('renders 23 nested quotes (the normaliser\u2019s depth 24) with every word, flattened past 12 with a warning', async () => {
    const outcome = await realRender(withPiece([quotes(23, para(text('QQA deep quote QQZ')))]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(`${outcome.code} ${outcome.detail ?? ''}`);
    expect(outcome.warnings).toEqual([{ code: 'quote-depth', count: 11 }]);
    expect(squeeze((await inspect(outcome.pdf)).text)).toContain('QQAdeepquoteQQZ');
  });

  it('renders quotes and lists mixed to the same depth', async () => {
    let b: Json = para(text('QQA mixed QQZ'));
    for (let i = 0; i < 15; i++) b = i % 2 === 0 ? { type: 'quote', children: [b] } : { type: 'list', ordered: false, items: [[b]] };
    const outcome = await realRender(withPiece([b]), images(), scratch.dir);
    if (outcome.kind !== 'pdf') throw new Error(`${outcome.code} ${outcome.detail ?? ''}`);
    expect(squeeze((await inspect(outcome.pdf)).text)).toContain('QQAmixedQQZ');
  });
});

describe.skipIf(!HAVE_TYPST)('item 11: long words', () => {
  it('wraps a 2,000-character word and a 300-character URL inside their boxes: every character extracts, and no glyph lies outside the page', async () => {
    const word = `W${'x'.repeat(1998)}Y`;
    const url = `https://example.org/${'a'.repeat(280)}`;
    const e = withPiece([para(text(`QQA ${word} QQZ`)), para({ type: 'link', href: url, children: [text(`QQB ${url} QQC`)] })]);
    (e['events'] as Json[])[0] = { ...((e['events'] as Json[])[0] as Json), title: word, url };
    const pdf = await pdfOf(e);
    const seen = await inspect(pdf);
    // No character is added: no U+200B or any other break character, in the text or in the ActualText Typst gives a
    // cluster (where pdf.js does not look, so a ZWSP joined to a letter lands there: the ZWSP mutant turns this red).
    expect(seen.text).not.toMatch(/[\u200b\u00ad\u2060]/);
    expect((await actualTexts(pdf)).join('')).not.toMatch(/[\u200b\u00ad\u2060]/);
    const flat = squeeze(seen.text);
    expect(flat).toContain(`QQA${word}QQZ`);
    expect(flat).toContain(`QQB${url}QQC`);
    // The event title prints in the summary and the calendar.
    expect(flat.split(word).length - 1).toBe(3);
    expect(seen.links).toContain(url);
    for (const item of seen.items) {
      if (item.str.trim() === '') continue;
      expect(item.x, item.str).toBeGreaterThanOrEqual(0);
      expect(item.x + item.width, item.str).toBeLessThanOrEqual(seen.size.width);
      expect(item.y, item.str).toBeGreaterThanOrEqual(0);
      expect(item.y + item.height, item.str).toBeLessThanOrEqual(seen.size.height);
    }
  }, 60_000);
});

describe.skipIf(!HAVE_TYPST)('item 13: deterministic', () => {
  it('gives byte-identical PDFs for the same edition and audience, rendered apart in time, dated the fixed creation time', async () => {
    const first = await pdfOf(syntheticEdition());
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const second = await pdfOf(syntheticEdition());
    expect(second.equals(first)).toBe(true);
    const seen = await inspect(first);
    expect(String(seen.info['CreationDate'])).toMatch(/^D:20990101000000/);
  });
});
