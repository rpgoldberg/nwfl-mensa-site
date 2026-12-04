// ============================================================================
// What the publish job pushed, as the registry holds it by digest. CI (.github/workflows/api.yml,
// publish) pipes `docker buildx imagetools inspect --raw <name>@<digest>` into
//
//   node scripts/manifest-kind.ts
//
// It prints the manifest's mediaType and what it is (a single-platform manifest, OCI or Docker, or an
// index and its platforms) and exits 0; it exits 1, saying why on stderr, for an index of more than one
// platform or of none (attestation manifests not counted), or anything it cannot read. fc's repin
// reads one platform's image. test/tooling/manifest-kind.test.ts and workflow.test.ts pin it.
// ============================================================================
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MANIFESTS = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];
const INDEXES = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];

type Map = Record<string, unknown>;
const isMap = (value: unknown): value is Map => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A platform an index entry is an image for; undefined for an attestation manifest or an entry without one. */
function platformOf(entry: unknown): string | undefined {
  if (!isMap(entry) || !isMap(entry['platform'])) return undefined;
  if (isMap(entry['annotations']) && entry['annotations']['vnd.docker.reference.type'] === 'attestation-manifest') return undefined;
  const { os, architecture, variant } = entry['platform'];
  if (typeof os !== 'string' || typeof architecture !== 'string' || os === 'unknown') return undefined;
  return [os, architecture, ...(typeof variant === 'string' ? [variant] : [])].join('/');
}

/** The one line the step prints, and whether the push is one platform's image. */
export function manifestKind(raw: string): { ok: boolean; line: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!isMap(parsed)) return { ok: false, line: 'the registry gave no JSON manifest' };
  // OCI leaves mediaType optional: then the shape says which it is.
  const given = typeof parsed['mediaType'] === 'string' ? parsed['mediaType'] : undefined;
  const shape = Array.isArray(parsed['manifests']) ? INDEXES[0] : isMap(parsed['config']) && Array.isArray(parsed['layers']) ? MANIFESTS[0] : undefined;
  const mediaType = given ?? shape;
  const named = `mediaType ${mediaType ?? '(none)'}${given === undefined && shape !== undefined ? ' (by shape)' : ''}`;
  if (mediaType !== undefined && MANIFESTS.includes(mediaType)) return { ok: true, line: `${named}: a single-platform manifest` };
  if (mediaType === undefined || !INDEXES.includes(mediaType)) return { ok: false, line: `${named}: not a manifest or index it knows` };
  const entries: unknown[] = Array.isArray(parsed['manifests']) ? parsed['manifests'] : [];
  const platforms = entries.map(platformOf).filter((platform): platform is string => platform !== undefined);
  const listed = `an index of ${platforms.length} platform${platforms.length === 1 ? '' : 's'} (${platforms.join(', ')})`;
  return platforms.length === 1 ? { ok: true, line: `${named}: ${listed}` } : { ok: false, line: `${named}: ${listed}; fc's repin reads one` };
}

/** The command: the manifest in, its line out (stdout when it passes, stderr when not), the exit code back. */
export function main(raw: string, { log, error }: { log: (line: string) => void; error: (line: string) => void }): number {
  const { ok, line } = manifestKind(raw);
  if (ok) log(line);
  else error(`manifest-kind: FAILED, ${line}`);
  return ok ? 0 : 1;
}

// The command line itself; the test also runs it as a child process.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(readFileSync(0, 'utf8'), { log: console.log, error: console.error });
}
