// ============================================================================
// The API's two check runs that a ruleset can require (.github/workflows/api.yml): `Lint, typecheck, test`
// and `API protos and images`. A required check that never reports blocks a merge for good, and one
// reported as skipped counts as passed, so both must report on EVERY pull request and be green only when
// the parts ran and passed, or when the decision job says that nothing of the API changed. This file is in
// test/gates, so the api-gate job runs it on every pull request, whatever that touches.
// ============================================================================
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  name?: string;
  id?: string;
  if?: unknown;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: unknown;
}
interface Job {
  name?: string;
  if?: unknown;
  needs?: string | string[];
  outputs?: Record<string, string>;
  steps: Step[];
  'continue-on-error'?: unknown;
}
interface Workflow {
  on: Record<string, Record<string, unknown>>;
  concurrency?: unknown;
  jobs: Record<string, Job>;
}

const WORKFLOWS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../.github/workflows');
const read = (file: string): Workflow => parse(readFileSync(path.join(WORKFLOWS, file), 'utf8')) as Workflow;
const api = read('api.yml');
const job = (key: string): Job => api.jobs[key]!;

/** A part runs unless the run was cancelled or the decision job itself succeeded and said "false". */
const UNLESS_TOLD = "!cancelled() && !(needs.changes.result == 'success' && needs.changes.outputs.api == 'false')";
const expression = (text: string): string => `\${{ ${text} }}`;

const scratch = mkdtempSync(path.join(tmpdir(), 'api-required-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Runs a verdict step's script as the runner does; its exit code, output lines and log. */
function verdict(step: Step, env: Record<string, string>): { code: number | null; nothing: boolean; log: string } {
  const output = path.join(scratch, 'output');
  writeFileSync(output, '');
  const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run!], { encoding: 'utf8', env: { PATH: process.env['PATH'], GITHUB_OUTPUT: output, ...env } });
  return { code: run.status, nothing: readFileSync(output, 'utf8').includes('nothing=true'), log: run.stdout };
}

describe('the API workflow, as a ruleset can require it', () => {
  it('starts on every pull request to develop and main, and on every push to develop, main and release/api-*', () => {
    expect(api.on).toEqual({
      push: { branches: ['develop', 'main', 'release/api-*'] },
      pull_request: { types: ['opened', 'synchronize', 'reopened'], branches: ['api-required-scratch'] },
    });
    expect(api.concurrency).toBeUndefined();
  });

  it('decides from git and the base commit, with the whole history and no action but the checkout', () => {
    const { steps, outputs, if: when, needs } = job('changes');
    expect([when, needs]).toEqual([undefined, undefined]);
    expect(outputs).toEqual({ api: '${{ steps.decide.outputs.api }}' });
    expect(steps).toHaveLength(2);
    expect(steps[0]!.with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
    expect(steps[1]).toMatchObject({ id: 'decide', env: { BASE: '${{ github.event.pull_request.base.sha }}' }, run: 'timeout 60 node scripts/api-changed.ts "$GITHUB_EVENT_NAME" "${BASE}x" >> "$GITHUB_OUTPUT"' });
    for (const step of steps) expect(step['continue-on-error']).toBeUndefined();
  });

  it('runs each part unless the decision job succeeded and said that nothing changed', () => {
    for (const key of ['lint', 'shard', 'proto']) expect([job(key).needs, job(key).if], key).toEqual(['changes', expression(UNLESS_TOLD)]);
    for (const key of ['image', 'migrate-image']) expect([job(key).needs, job(key).if], key).toEqual([['changes', 'test'], expression(`${UNLESS_TOLD} && needs.test.result == 'success'`)]);
    for (const [key, { 'continue-on-error': quiet }] of Object.entries(api.jobs)) expect(quiet, key).toBeUndefined();
  });

  const RESULTS = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const { key, name, parts } of [
    { key: 'test', name: 'Lint, typecheck, test', parts: { LINT: 'lint', SHARDS: 'shard' } },
    { key: 'built', name: 'API protos and images', parts: { TEST: 'test', PROTO: 'proto', IMAGE: 'image', MIGRATE: 'migrate-image' } },
  ]) {
    describe(name, () => {
      const { steps, if: when, needs } = job(key);
      const names = Object.keys(parts);
      const all = (result: string): Record<string, string> => Object.fromEntries(names.map((part) => [part, result]));

      it('always reports, after the decision and every part, under a name no other job has', () => {
        expect(job(key).name).toBe(name);
        expect(when).toBe('always()');
        expect(needs).toEqual(['changes', ...Object.values(parts)]);
        expect(steps[0]!.env).toEqual({ DECISION: '${{ needs.changes.result }}', API: '${{ needs.changes.outputs.api }}', ...Object.fromEntries(Object.entries(parts).map(([part, of]) => [part, `\${{ needs.${of}.result }}`])) });
        const holders = readdirSync(WORKFLOWS)
          .filter((file) => /\.ya?ml$/.test(file))
          .flatMap((file) => Object.entries(read(file).jobs).filter(([own, other]) => (other.name ?? own) === name).map(([own]) => `${file}:${own}`));
        expect(holders).toContain(`api.yml:${key}`);
        if (key === 'built') expect(holders).toHaveLength(1);
      });

      it('goes on when every part succeeded, whatever became of the decision', () => {
        for (const DECISION of RESULTS) for (const API of ['true', 'false', '']) expect(verdict(steps[0]!, { DECISION, API, ...all('success') }), `${DECISION} ${API}`).toMatchObject({ code: 0, nothing: false });
      });

      it('is green with a plain line when the parts were rightly skipped', () => {
        // The test job is not skipped then: it reports green itself.
        const skipped = { ...all('skipped'), ...(key === 'built' ? { TEST: 'success' } : {}) };
        const right = verdict(steps[0]!, { DECISION: 'success', API: 'false', ...skipped });
        expect(right).toMatchObject({ code: 0, nothing: true });
        expect(right.log).toContain('nothing of the API changed');
        for (const DECISION of RESULTS) for (const API of ['true', 'false', '', 'False']) if (DECISION !== 'success' || API !== 'false') expect(verdict(steps[0]!, { DECISION, API, ...skipped }).code, `${DECISION} ${API}`).toBe(1);
      });

      it('is red for any part that failed, was cancelled, skipped alone or left no result', () => {
        for (const part of names) {
          for (const bad of RESULTS.slice(1)) {
            for (const API of ['true', 'false', '']) expect(verdict(steps[0]!, { DECISION: 'success', API, ...all('success'), [part]: bad }).code, `${part} ${bad} ${API}`).toBe(1);
          }
          for (const bad of ['failure', 'cancelled', '']) expect(verdict(steps[0]!, { DECISION: 'success', API: 'false', ...all('skipped'), [part]: bad }).code, `${part} ${bad}, the rest skipped`).toBe(1);
        }
      });

      it('lets a later step be left out only for "nothing changed"', () => {
        expect(steps[0]!.if).toBeUndefined();
        for (const step of steps.slice(1)) expect(step.if, step.name).toBe("steps.verdict.outputs.nothing != 'true'");
        for (const step of steps) expect(step['continue-on-error'], step.name).toBeUndefined();
      });
    });
  }

  it('publishes only after every part succeeded, said outright: a status function in its condition turns the implicit check off', () => {
    expect(job('publish').needs).toEqual(['test', 'proto', 'image', 'migrate-image']);
    expect(job('publish').if).toBe(
      "github.event_name == 'push' && (github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/main') && !cancelled() && needs.test.result == 'success' && needs.proto.result == 'success' && needs.image.result == 'success' && needs.migrate-image.result == 'success'",
    );
  });

  it('the image job\u2019s name is its own: the link checker\u2019s says whose image it is', () => {
    expect(job('image').name).toBe('Build and run the image');
    expect(read('linkcheck.yml').jobs['image']!.name).toBe('Build and run the link checker image');
  });
});
