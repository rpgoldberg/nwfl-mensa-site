// ============================================================================
// scripts/manifest-kind.ts: what the publish job pushed, as the registry holds it by digest
// (`docker buildx imagetools inspect --raw`). fc's repin reads one platform's image, so the job
// prints the manifest's mediaType and fails on an index of more than one platform.
// ============================================================================
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { main, manifestKind } from '../../scripts/manifest-kind.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/manifest-kind.ts');
const D = `sha256:${'a'.repeat(64)}`;
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const DOCKER_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';

const manifest = (mediaType?: string) => ({ schemaVersion: 2, ...(mediaType ? { mediaType } : {}), config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: D, size: 1 }, layers: [] });
const entry = (os: string, architecture: string, attestation = false) => ({
  mediaType: OCI_MANIFEST,
  digest: D,
  size: 1,
  platform: { os, architecture },
  ...(attestation ? { annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': D } } : {}),
});
const index = (mediaType: string | undefined, entries: unknown[]) => ({ schemaVersion: 2, ...(mediaType ? { mediaType } : {}), manifests: entries });

describe('manifestKind', () => {
  it('passes a single-platform manifest, OCI or Docker, and names its mediaType', () => {
    expect(manifestKind(JSON.stringify(manifest(DOCKER_MANIFEST)))).toEqual({ ok: true, line: `mediaType ${DOCKER_MANIFEST}: a single-platform manifest` });
    expect(manifestKind(JSON.stringify(manifest(OCI_MANIFEST)))).toEqual({ ok: true, line: `mediaType ${OCI_MANIFEST}: a single-platform manifest` });
  });

  it('reads an OCI manifest or index that leaves out its optional mediaType by its shape', () => {
    expect(manifestKind(JSON.stringify(manifest()))).toEqual({ ok: true, line: `mediaType ${OCI_MANIFEST} (by shape): a single-platform manifest` });
    expect(manifestKind(JSON.stringify(index(undefined, [entry('linux', 'amd64')])))).toEqual({ ok: true, line: `mediaType ${OCI_INDEX} (by shape): an index of 1 platform (linux/amd64)` });
  });

  it('passes an index of one platform, not counting attestation manifests', () => {
    expect(manifestKind(JSON.stringify(index(OCI_INDEX, [entry('linux', 'amd64'), entry('unknown', 'unknown', true)])))).toEqual({ ok: true, line: `mediaType ${OCI_INDEX}: an index of 1 platform (linux/amd64)` });
    expect(manifestKind(JSON.stringify(index(DOCKER_LIST, [entry('linux', 'amd64')])))).toEqual({ ok: true, line: `mediaType ${DOCKER_LIST}: an index of 1 platform (linux/amd64)` });
  });

  it('fails an index of more than one platform, or of none', () => {
    expect(manifestKind(JSON.stringify(index(OCI_INDEX, [entry('linux', 'amd64'), entry('linux', 'arm64')])))).toEqual({ ok: false, line: `mediaType ${OCI_INDEX}: an index of 2 platforms (linux/amd64, linux/arm64); fc's repin reads one` });
    expect(manifestKind(JSON.stringify(index(DOCKER_LIST, [entry('unknown', 'unknown', true)])))).toEqual({ ok: false, line: `mediaType ${DOCKER_LIST}: an index of 0 platforms (); fc's repin reads one` });
  });

  it('fails what it cannot read: not JSON, another mediaType, neither shape', () => {
    expect(manifestKind('not json')).toEqual({ ok: false, line: 'the registry gave no JSON manifest' });
    expect(manifestKind('[]')).toEqual({ ok: false, line: 'the registry gave no JSON manifest' });
    expect(manifestKind(JSON.stringify({ mediaType: 'application/vnd.docker.distribution.manifest.v1+json' }))).toEqual({ ok: false, line: 'mediaType application/vnd.docker.distribution.manifest.v1+json: not a manifest or index it knows' });
    expect(manifestKind(JSON.stringify({ schemaVersion: 2 }))).toEqual({ ok: false, line: 'mediaType (none): not a manifest or index it knows' });
    expect(manifestKind(JSON.stringify(index(OCI_INDEX, [{ digest: D }, 'x'])))).toEqual({ ok: false, line: `mediaType ${OCI_INDEX}: an index of 0 platforms (); fc's repin reads one` });
  });

  it('prints a passing line to stdout and a failing one to stderr, with the exit code', () => {
    const out: string[] = [];
    const err: string[] = [];
    const sinks = { log: (line: string) => out.push(line), error: (line: string) => err.push(line) };
    expect(main(JSON.stringify(manifest(OCI_MANIFEST)), sinks)).toBe(0);
    expect(main('not json', sinks)).toBe(1);
    expect([out, err]).toEqual([[`mediaType ${OCI_MANIFEST}: a single-platform manifest`], ['manifest-kind: FAILED, the registry gave no JSON manifest']]);
  });

  it('runs as the step runs it: the manifest on stdin, the line on stdout, exit 1 on a failure', () => {
    const run = (input: string) => spawnSync(process.execPath, [SCRIPT], { input, encoding: 'utf8' });
    const ok = run(JSON.stringify(manifest(DOCKER_MANIFEST)));
    expect([ok.status, ok.stdout, ok.stderr]).toEqual([0, `mediaType ${DOCKER_MANIFEST}: a single-platform manifest\n`, '']);
    const bad = run(JSON.stringify(index(OCI_INDEX, [entry('linux', 'amd64'), entry('linux', 'arm64')])));
    expect([bad.status, bad.stdout]).toEqual([1, '']);
    expect(bad.stderr).toBe(`manifest-kind: FAILED, mediaType ${OCI_INDEX}: an index of 2 platforms (linux/amd64, linux/arm64); fc's repin reads one\n`);
  });
});
