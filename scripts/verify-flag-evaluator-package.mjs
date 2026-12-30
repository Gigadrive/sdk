/**
 * Checks `@gigadrive/sdk/flags/evaluator` as customers get it: packs the built SDK, unpacks it without
 * its dependencies and runs the golden fixtures through `import`, `require` and a web runtime.
 * Run `pnpm build` first.
 */
import { EdgeVM } from '@edge-runtime/vm';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { all, checkTypes, installPackedSdk, run } from './packed-sdk.mjs';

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
const runFixtures = async (evaluator, buckets, ...versions) => {
  const same = (actual, expected, name) => {
    const inOrder = (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
        : value;
    const sorted = (value) => JSON.stringify(value, inOrder);
    if (sorted(actual) !== sorted(expected)) throw new Error(name + ': ' + sorted(actual) + ' is not ' + sorted(expected));
  };
  for (const { name, bucket, messageHex, sha256, ...input } of buckets.vectors) {
    same(await evaluator.flagBucket(input), bucket, name);
  }
  let count = buckets.vectors.length;
  for (const [decisions, invalid] of versions) {
    for (const { name, edits, expected, ...input } of decisions.cases) {
      const result = evaluator.parseFlagSnapshot(edited(decisions, edits));
      if (!result.ok) throw new Error(name + ': ' + result.issue.path + ' ' + result.issue.message);
      same(await evaluator.evaluateFlag({ ...input, snapshot: result.snapshot }), expected, name);
      count++;
    }
    for (const { name, edits, code, path } of invalid.cases) {
      // This evaluator also reads version 2, which has its own cases.
      if (invalid.version === 1 && edits.some(({ value }) => value === 2)) continue;
      const { ok, issue } = evaluator.parseFlagSnapshot(edited(decisions, edits));
      if (ok) throw new Error(name + ' was accepted');
      same({ code: issue.code, path: issue.path }, { code, path }, name);
      count++;
    }
  }
  return count;
};`;
const FIXTURES = '@gigadrive/sdk/fixtures/flags';
const importFixtures = (options = '') =>
  Object.entries({
    buckets: 'v1/buckets',
    decisions: 'v1/decisions',
    invalid: 'v1/invalid-snapshots',
    decisions2: 'v2/decisions',
    invalid2: 'v2/invalid-snapshots',
  })
    .map(([name, file]) => `import ${name} from '${FIXTURES}/${file}.json'${options};`)
    .join('\n');
const consumers = {
  'consumer.cjs': `${suite}
const versions = ['v1', 'v2'].map((version) => [
  require('${FIXTURES}/' + version + '/decisions.json'),
  require('${FIXTURES}/' + version + '/invalid-snapshots.json'),
]);
runFixtures(require('@gigadrive/sdk/flags/evaluator'), require('${FIXTURES}/v1/buckets.json'), ...versions).then(console.log);`,
  'consumer.mjs': `import * as evaluator from '@gigadrive/sdk/flags/evaluator';
${importFixtures(" with { type: 'json' }")}
${suite}
console.log(await runFixtures(evaluator, buckets, [decisions, invalid], [decisions2, invalid2]));`,
  // Node.js 18 has no global Web Crypto.
  'without-web-crypto.cjs': `delete globalThis.crypto;
if (globalThis.crypto) throw new Error('Web Crypto is still there');`,
  'edge.js': `import * as evaluator from '@gigadrive/sdk/flags/evaluator';
${importFixtures()}
${suite}
globalThis.result = runFixtures(evaluator, buckets, [decisions, invalid], [decisions2, invalid2]);`,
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
  const size: number = (await evaluateFlag({ ...input, fallback: 5 })).value;
  const { value: config } = await evaluateFlag({ ...input, fallback: { size } });
  // @ts-expect-error The value is shared, so nobody may change it.
  config.size = 1;
  return evaluateFlag({ ...input, fallback: value === true });
};`,
};

try {
  const installed = await installPackedSdk(work);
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
  await all([
    node('consumer.mjs'),
    node('consumer.cjs'),
    node('consumer.mjs', '--require=./without-web-crypto.cjs'),
    node('consumer.cjs', '--require=./without-web-crypto.cjs'),
    edge(),
    checkTypes(work, 'types.ts', 'es2022'),
  ]);
} catch (error) {
  // tsc reports on stdout.
  if (error?.stdout) console.error(error.stdout);
  throw error;
} finally {
  await rm(work, { recursive: true, force: true });
}
