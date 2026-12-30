/** Helpers for checks that use `@gigadrive/sdk` as customers get it. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export const run = promisify(execFile);
export const root = path.resolve(import.meta.dirname, '..');

/** Packs the built SDK and unpacks it into `node_modules` of `work`, without its dependencies. Returns its folder. */
export const installPackedSdk = async (work) => {
  const installed = path.join(work, 'node_modules/@gigadrive/sdk');
  await mkdir(installed, { recursive: true });
  await run('pnpm', ['pack', '--pack-destination', work], { cwd: path.join(root, 'packages/sdk') });
  const tarball = (await readdir(work)).find((name) => name.endsWith('.tgz'));
  assert(tarball, 'pnpm pack wrote no tarball');
  await run('tar', ['-xzf', path.join(work, tarball), '-C', installed, '--strip-components=1']);
  return installed;
};

/** Type-checks a file of `work` with both ways in which customers resolve packages. */
export const checkTypes = async (work, file, lib, ...options) => {
  const check = async (module, moduleResolution) => {
    const flags = ['--noEmit', '--strict', '--target', 'es2022', '--lib', lib, '--module', module];
    const args = [...flags, '--moduleResolution', moduleResolution, ...options, file];
    await run(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), ...args], { cwd: work });
    console.log(`${file} with ${moduleResolution}: passed`);
  };
  await Promise.all([check('es2022', 'bundler'), check('nodenext', 'nodenext')]);
};

/** Waits for all checks, so that cleaning up does not disturb the others, and fails with the first failure. */
export const all = async (checks) => {
  const failed = (await Promise.allSettled(checks)).find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
};
