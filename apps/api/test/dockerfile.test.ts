// The image contract, read from the Dockerfile itself: every base pinned by
// digest, the runtime stage non-root by number, and dumb-init as PID 1 so
// SIGTERM reaches the graceful drain. CI's image job proves the same at run
// time (non-root user, read-only root filesystem, /healthz answering).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(path.join(REPO, 'Dockerfile'), 'utf8');
const lines = dockerfile.split('\n').filter((line) => !line.trimStart().startsWith('#'));

const args = new Map(
  lines.flatMap((line) => {
    const match = /^ARG\s+(\w+)=(\S+)/.exec(line);
    return match ? [[match[1] as string, match[2] as string] as const] : [];
  }),
);

/** `FROM ${NODE_IMAGE} AS x` -> the image the ARG names. */
function baseImages(): string[] {
  return lines.flatMap((line) => {
    const match = /^FROM\s+(\S+)/.exec(line);
    if (!match) return [];
    const ref = match[1] as string;
    const arg = /^\$\{(\w+)\}$/.exec(ref);
    return [arg ? (args.get(arg[1] as string) ?? ref) : ref];
  });
}

function finalStage(): string[] {
  const starts = lines.flatMap((line, index) => (/^FROM\s/.test(line) ? [index] : []));
  return lines.slice(starts.at(-1));
}

describe('Dockerfile', () => {
  it('pins every external base image by sha256 digest', () => {
    const stages = new Set(lines.flatMap((line) => /^FROM\s+\S+\s+AS\s+(\S+)/i.exec(line)?.[1] ?? []));
    const external = baseImages().filter((image) => !stages.has(image));
    expect(external.length).toBeGreaterThan(0);
    for (const image of external) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('runs the final stage as a numeric, non-root user', () => {
    const user = finalStage().flatMap((line) => /^USER\s+(\S+)/.exec(line)?.[1] ?? []).at(-1);
    expect(user).toMatch(/^[1-9]\d*:[1-9]\d*$/);
  });

  it('makes dumb-init PID 1, so SIGTERM reaches the drain', () => {
    expect(finalStage().find((line) => line.startsWith('ENTRYPOINT'))).toBe('ENTRYPOINT ["dumb-init", "--"]');
  });

  it('pins the Dockerfile frontend by version and digest', () => {
    expect(dockerfile.split('\n')[0]).toMatch(/^# syntax=docker\/dockerfile:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });

  it('sets the mode of everything the runtime stage copies, so a umask 077 checkout still runs', () => {
    const copies = finalStage().filter((line) => line.startsWith('COPY'));
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) expect(copy, copy).toMatch(/--chown=root:root /);
    // The folders are made readable and searchable where they are built, by
    // chmod: the BuildKit on GitHub's runners applied COPY --chmod=u=rwX,go=rX
    // without the X on subfolders (dist/auth came out 644, so the runtime user
    // could not load dist/auth/config.js). A single file takes an octal mode.
    expect(dockerfile).not.toMatch(/--chmod=[^0-9\s]/);
    expect(lines).toContain('RUN npm run build && chmod -R u=rwX,go=rX dist');
    expect(lines.some((line) => line.startsWith('RUN npm ci --omit=dev ') && line.endsWith(' && chmod -R u=rwX,go=rX node_modules'))).toBe(true);
    expect(finalStage()).toContain('COPY --chown=root:root --chmod=0644 package.json ./');
  });

  // REDACT R3b: pdf.js's optional canvas (about 71 MB) is never used (text only, no rendering), and
  // @cantoo/pdf-lib's CommonJS build, sources and UMD bundles are never loaded (Node takes es/).
  it('omits optional packages and the pdf-lib files nothing loads from the production install', () => {
    const deps = lines.find((line) => line.startsWith('RUN npm ci --omit=dev '));
    expect(deps).toBe(
      'RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force && ' +
        'cd node_modules/@cantoo/pdf-lib && rm -rf cjs src ts3.4 dist/*.js dist/*.map && cd /app && chmod -R u=rwX,go=rX node_modules',
    );
  });

  it('claims no licence: there is no LICENSE decision yet', () => {
    expect(dockerfile).not.toMatch(/licen[cs]e/i);
  });

  it('makes node execute-only (0711) in the runtime stage, so every node process is non-dumpable: a child of the same uid cannot read its environment or memory (fix round 3, S6)', () => {
    expect(finalStage()).toContain('COPY --from=deps --chown=root:root --chmod=0711 /usr/local/bin/node /usr/local/bin/node');
  });

  it('runs on a Debian base with no node of its own, node copied in once with its mode: no layer copies all of it again to change its mode (fix round 4, N4)', () => {
    const from = /^FROM\s+\$\{(\w+)\}\s+AS\s+production$/.exec(finalStage()[0] as string)?.[1];
    expect(from).toBe('DEBIAN_IMAGE');
    expect(args.get('DEBIAN_IMAGE')).toMatch(/^debian:\d+\.\d+-slim@sha256:[0-9a-f]{64}$/);
    expect(finalStage().join('\n')).not.toMatch(/chmod\s+\S*\s*\/usr\/local\/bin\/node/);
  });

  // NEWS-RENDER R0 (item 25): Typst built from a pinned tag, its commit checked, with cargo auditable, so
  // the binary names its crates (syft, Grype); the runtime gets the binary, the template and the fonts.
  describe('the Typst stage', () => {
    const stage = (name: string): string[] => {
      const start = lines.findIndex((line) => new RegExp(`^FROM\\s+\\S+\\s+AS\\s+${name}$`).test(line));
      const next = lines.findIndex((line, i) => i > start && /^FROM\s/.test(line));
      return lines.slice(start, next < 0 ? undefined : next);
    };

    it('builds Typst from a tag and the commit it must be, with cargo auditable, on a digest-pinned Rust image', () => {
      expect(args.get('TYPST_TAG')).toBe('v0.15.1');
      expect(args.get('TYPST_COMMIT')).toBe('9dfd3a08500b7896045f907433cf7b4b02434fad');
      expect(args.get('CARGO_AUDITABLE_VERSION')).toMatch(/^\d+\.\d+\.\d+$/);
      expect(args.get('RUST_IMAGE')).toMatch(/^rust:\d+\.\d+\.\d+-slim-trixie@sha256:[0-9a-f]{64}$/);
      const typst = stage('typst').join('\n');
      expect(stage('typst')[0]).toBe('FROM ${RUST_IMAGE} AS typst');
      expect(typst).toContain('cargo install cargo-auditable --locked --version "${CARGO_AUDITABLE_VERSION}"');
      expect(typst).toContain('git clone --depth 1 --branch "${TYPST_TAG}" https://github.com/typst/typst.git /typst');
      expect(typst).toContain('test "$(git -C /typst rev-parse HEAD)" = "${TYPST_COMMIT}"');
      expect(typst).toMatch(/cargo auditable build --release --locked -p typst-cli --no-default-features/);
    });

    it('builds by default with Typst\u2019s own release profile, the binary CI ships; a 2 GB builder overrides it by build argument (S13)', () => {
      const typst = stage('typst');
      expect(typst).toEqual(expect.arrayContaining(['ARG CARGO_BUILD_JOBS=2', 'ARG CODEGEN_UNITS=1', 'ARG LTO=thin']));
      expect(typst.join(' ').replace(/\s*\\\s+/g, ' ')).toContain('CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS}" CARGO_PROFILE_RELEASE_STRIP=symbols CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CODEGEN_UNITS}" CARGO_PROFILE_RELEASE_LTO="${LTO}" cargo auditable build');
    });

    it('copies the binary into the runtime execute-and-read only, with the libssl it links and no CA store', () => {
      expect(finalStage()).toContain('COPY --from=typst --chown=root:root --chmod=0755 /typst/target/release/typst /usr/local/bin/typst');
      const apt = finalStage().find((line) => line.includes('apt-get install')) ?? '';
      expect(apt).toMatch(/\blibssl3t64\b/);
      // Without a CA store Typst's TLS setup fails before any connection (item 4).
      expect(dockerfile).not.toMatch(/ca-certificates/);
    });

    it('copies the template and the fonts, their modes set where they are built', () => {
      expect(lines).toContain('COPY render ./render');
      expect(lines).toContain('RUN chmod -R u=rwX,go=rX render');
      expect(finalStage()).toContain('COPY --from=builder --chown=root:root /app/render ./render');
    });
  });

  it('declares no VOLUME, so a read-only root filesystem needs no writable mount', () => {
    expect(lines.some((line) => /^VOLUME\s/.test(line))).toBe(false);
  });
});
