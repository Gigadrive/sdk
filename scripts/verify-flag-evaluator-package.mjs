/**
 * Checks `@gigadrive/sdk/flags/evaluator` as customers get it: packs the built SDK, unpacks it without
 * its dependencies and runs the golden fixtures through `import`, `require` and a web runtime.
 * Run `pnpm build` first.
 */
import { EdgeVM } from '@edge-runtime/vm';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const work = await mkdtemp(path.join(tmpdir(), 'flag-evaluator-'));

// Runs in every runtime, so it can only use what all of them have.
const suite = `
const edited = (decisions, edits) => {
  const value = JSON.parse(JSON.stringify(decisions.snapshot));
  for (const edit of edits) {
    const parent = edit.path.slice(0, -1).reduce((node, key) => node[key], value);
    if (edit.remove) delete parent[edit.path.at(-1)];
    else parent[edit.path.at(-1)] = edit.value;
  }
  return JSON.stringify(value);
};
const runFixtures = async (evaluator, buckets, decisions, invalid) => {
  const same = (actual, expected, name) => {
    const sorted = (value) => JSON.stringify(value, value && typeof value === 'object' ? Object.keys(value).sort() : undefined);
    if (sorted(actual) !== sorted(expected)) throw new Error(name + ': ' + sorted(actual) + ' is not ' + sorted(expected));
  };
  for (const { name, bucket, messageHex, sha256, ...input } of buckets.vectors) {
    same(await evaluator.flagBucket(input), bucket, name);
  }
  for (const { name, edits, expected, ...input } of decisions.cases) {
    const result = evaluator.parseFlagSnapshot(edited(decisions, edits));
    if (!result.ok) throw new Error(name + ': ' + result.issue.path + ' ' + result.issue.message);
    same(await evaluator.evaluateFlag({ ...input, snapshot: result.snapshot }), expected, name);
  }
  for (const { name, edits, code, path } of invalid.cases) {
    const { ok, issue } = evaluator.parseFlagSnapshot(edited(decisions, edits));
    if (ok) throw new Error(name + ' was accepted');
    same({ code: issue.code, path: issue.path }, { code, path }, name);
  }
  return buckets.vectors.length + decisions.cases.length + invalid.cases.length;
};`;
const FIXTURES = '@gigadrive/sdk/fixtures/flags/v1';
const consumers = {
  'consumer.cjs': `${suite}
runFixtures(require('@gigadrive/sdk/flags/evaluator'), require('${FIXTURES}/buckets.json'), require('${FIXTURES}/decisions.json'), require('${FIXTURES}/invalid-snapshots.json'))
  .then(console.log);`,
  'consumer.mjs': `import * as evaluator from '@gigadrive/sdk/flags/evaluator';
import buckets from '${FIXTURES}/buckets.json' with { type: 'json' };
import decisions from '${FIXTURES}/decisions.json' with { type: 'json' };
import invalid from '${FIXTURES}/invalid-snapshots.json' with { type: 'json' };
${suite}
console.log(await runFixtures(evaluator, buckets, decisions, invalid));`,
  // Node.js 18 has no global Web Crypto.
  'without-web-crypto.cjs': `delete globalThis.crypto;
if (globalThis.crypto) throw new Error('Web Crypto is still there');`,
  'edge.js': `import * as evaluator from '@gigadrive/sdk/flags/evaluator';
import buckets from '${FIXTURES}/buckets.json';
import decisions from '${FIXTURES}/decisions.json';
import invalid from '${FIXTURES}/invalid-snapshots.json';
${suite}
globalThis.result = runFixtures(evaluator, buckets, decisions, invalid);`,
  'types.ts': `import { evaluateFlag, parseFlagSnapshot, type FlagDecision, type FlagSnapshot } from '@gigadrive/sdk/flags/evaluator';
export const decide = async (json: string): Promise<FlagDecision<boolean> | undefined> => {
  const result = parseFlagSnapshot(json);
  if (!result.ok) return undefined;
  const input = { snapshot: result.snapshot, key: 'k', context: { units: { user: 'u' } }, now: 0 };
  const text: string = (await evaluateFlag({ ...input, fallback: 'x' })).value;
  // @ts-expect-error A string flag has no boolean value.
  const wrong: boolean = (await evaluateFlag({ ...input, fallback: 'x' })).value;
  const raw: FlagSnapshot = result.snapshot;
  // @ts-expect-error Only a decoded snapshot can be evaluated.
  await evaluateFlag({ ...input, snapshot: raw, fallback: text === String(wrong) });
  const either: boolean | string = Math.random() < 0.5 ? text : wrong;
  const { value }: FlagDecision<boolean | string> = await evaluateFlag({ ...input, fallback: either });
  return evaluateFlag({ ...input, fallback: value === true });
};`,
};

try {
  const installed = path.join(work, 'node_modules/@gigadrive/sdk');
  await mkdir(installed, { recursive: true });
  await run('pnpm', ['pack', '--pack-destination', work], { cwd: path.join(root, 'packages/sdk') });
  const tarball = (await readdir(work)).find((name) => name.endsWith('.tgz'));
  assert(tarball, 'pnpm pack wrote no tarball');
  await run('tar', ['-xzf', path.join(work, tarball), '-C', installed, '--strip-components=1']);
  await Promise.all(Object.entries(consumers).map(([name, code]) => writeFile(path.join(work, name), code)));

  // Universal bundle: no static import, and the only Node.js built-in is behind the guarded import().
  const dist = (file) => readFile(path.join(installed, 'dist', file), 'utf8');
  for (const file of ['flags/evaluator.mjs', 'flags/evaluator.js']) {
    const code = await dist(file);
    assert.doesNotMatch(code, /^import\s|\brequire\(/m, `${file} loads a module at the top level`);
    assert.deepEqual(code.match(/import\([^)]*\)/g)?.length, 1, `${file} has more than one dynamic import`);
    assert.match(
      code,
      /import\(\s*\/\* webpackIgnore: true \*\/\s*['"]node:crypto['"]/,
      `${file} imports another module`
    );
  }
  for (const file of ['index.js', 'index.mjs']) {
    assert.doesNotMatch(await dist(file), /evaluateFlag|parseFlagSnapshot/, `${file} contains the evaluator`);
  }

  const node = async (name, ...args) => {
    const { stdout } = await run(process.execPath, [...args, name], { cwd: work });
    console.log(`${[name, ...args].join(' ')}: ${stdout.trim()} fixtures passed`);
  };
  const edge = async () => {
    // No `external`: a customer's bundler needs no special configuration.
    const { outputFiles } = await build({
      absWorkingDir: work,
      entryPoints: ['edge.js'],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
    });
    const vm = new EdgeVM();
    vm.evaluate(outputFiles[0].text);
    console.log(`edge runtime: ${await vm.context.result} fixtures passed`);
  };
  const types = async (module, moduleResolution) => {
    const flags = ['--noEmit', '--strict', '--target', 'es2022', '--lib', 'es2022'];
    await run(
      process.execPath,
      [
        path.join(root, 'node_modules/typescript/bin/tsc'),
        ...flags,
        '--module',
        module,
        '--moduleResolution',
        moduleResolution,
        'types.ts',
      ],
      { cwd: work }
    );
    console.log(`types with ${moduleResolution}: passed`);
  };
  // Wait for all of them, so that cleaning up does not disturb the others.
  const results = await Promise.allSettled([
    node('consumer.mjs'),
    node('consumer.cjs'),
    node('consumer.mjs', '--require=./without-web-crypto.cjs'),
    node('consumer.cjs', '--require=./without-web-crypto.cjs'),
    edge(),
    types('es2022', 'bundler'),
    types('nodenext', 'nodenext'),
  ]);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
} catch (error) {
  // tsc reports on stdout.
  if (error?.stdout) console.error(error.stdout);
  throw error;
} finally {
  await rm(work, { recursive: true, force: true });
}
