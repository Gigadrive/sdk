/**
 * Checks `@gigadrive/sdk/flags` as customers get it: packs the built SDK, unpacks it without its dependencies and
 * reads flags from a local stand-in for the API, in a cold Node.js process (`import` and `require`), in an edge
 * runtime and in a Next.js server. Also checks that a browser gets no part of it.
 * Run `pnpm build` first.
 */
import { EdgeVM } from '@edge-runtime/vm';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { all, checkTypes, installPackedSdk, root, run } from './packed-sdk.mjs';

const CLIENT = { id: 'function-1', secret: 'function-secret' };
const KEY = 'gdnet_flags_example';

/** Answers like the API of Gigadrive Network, for one environment with one flag that `ann` gets. */
const startApi = async () => {
  const calls = [];
  const variations = [
    { id: 'on', value: true },
    { id: 'off', value: false },
  ];
  const flag = {
    ...{ key: 'new-checkout', id: 'flag-1', state: 'on', type: 'boolean', unit: 'user', variations },
    ...{ offVariation: 'off', defaultVariation: 'off', deny: [], testGrants: [], rules: [], rollout: null },
    allow: [{ id: 'team', units: ['ann'], variation: 'on' }],
  };
  const serve = (revision) => {
    const snapshot = JSON.stringify({ version: 1, scope: 'env-1', epoch: 1, revision, segments: [], flags: [flag] });
    const digest = createHash('sha256').update(snapshot).digest('hex');
    const scope = { organizationId: 'org-1', applicationId: 'app-1', environmentId: 'env-1' };
    const body = { version: 1, ...scope, epoch: 1, revision, digest, expiresAt: '2099-01-01T00:00:00.000Z', snapshot };
    return { etag: `"${digest}.${'0'.repeat(32)}"`, body };
  };
  const { etag, body } = serve(3);
  const server = createServer((request, response) => {
    const { authorization, 'if-none-match': tag } = request.headers;
    const call = `${request.method} ${request.url}`;
    calls.push(call);
    const answer = (status, value, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(value && JSON.stringify(value));
    };
    const basic = `Basic ${Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString('base64')}`;
    if (call === 'POST /oauth2/token') {
      if (authorization !== basic) return answer(401, { error: 'invalid_client', error_description: 'No' });
      return answer(200, { access_token: 'token-1', token_type: 'Bearer', expires_in: 300 });
    }
    if (call !== 'GET /flags/snapshot?version=1') return answer(404, { error: 'Not found' });
    if (authorization !== 'Bearer token-1' && authorization !== `Bearer ${KEY}`) {
      return answer(401, { error: 'No', code: 'invalid_key' });
    }
    return tag === etag ? answer(304, undefined, { etag }) : answer(200, body, { etag });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() };
};

const suite = `
const check = async (createFlags, options) => {
  const problems = [];
  const flags = createFlags({ ...options, onError: (error) => problems.push(error.code) });
  const ann = { units: { user: 'ann' } };
  const [first, ben, pinned] = await Promise.all([
    flags.decide('new-checkout', false, ann),
    flags.boolean('new-checkout', false, { units: { user: 'ben' } }),
    flags.forRequest(ann),
  ]);
  const missing = await pinned.string('no-such-flag', 'plain');
  return JSON.stringify([first.value, first.reason, first.revision, first.freshness, ben, missing, problems]);
};`;
const EXPECTED = '[true,"allowed",3,"live",false,"plain",[]]';

const files = {
  'consumer.cjs': `${suite}
check(require('@gigadrive/sdk/flags').createFlags).then(console.log);`,
  'consumer.mjs': `import { createFlags } from '@gigadrive/sdk/flags';
${suite}
console.log(await check(createFlags));`,
  'edge.js': `import { createFlags } from '@gigadrive/sdk/flags';
${suite}
globalThis.result = check(createFlags, OPTIONS);`,
  'browser.js': `import { createFlags } from '@gigadrive/sdk/flags';
try { createFlags({ key: 'secret' }); } catch (error) { globalThis.message = error.message; }`,
  'flags-types.ts': `import { createFlags, type FlagResult, type Flags } from '@gigadrive/sdk/flags';
const flags: Flags = createFlags({ onError: ({ code }) => console.log(code), waitUntil: (work) => void work });
export const read = async (): Promise<FlagResult<string>> => {
  const context = { units: { user: 'u', organization: 'o' }, attributes: { plan: 'pro', seats: 3 } };
  const enabled: boolean = await flags.boolean('a', false, context);
  // @ts-expect-error A string flag needs a string as its fallback.
  await flags.string('a', enabled);
  // @ts-expect-error Flags are decided for users and organizations.
  await flags.boolean('a', false, { units: { team: 't' } });
  const request = await flags.forRequest(context);
  return request.decide('theme', 'light');
};`,
};

const nextApp = {
  'package.json': JSON.stringify({ name: 'flags-next-example', private: true }),
  'lib/flags.js': `import { createFlags } from '@gigadrive/sdk/flags';
import { after } from 'next/server';
export const flags = createFlags({ waitUntil: after });`,
  'app/layout.js': `export default function Layout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}`,
  'app/page.js': `import { connection } from 'next/server';
import { flags } from '../lib/flags';
export default async function Page() {
  await connection();
  const { value, reason } = await flags.decide('new-checkout', false, { units: { user: 'ann' } });
  return <p>{\`checkout \${value} \${reason}\`}</p>;
}`,
  'app/api/route.js': `import { flags } from '../../lib/flags';
export async function GET(request) {
  const user = new URL(request.url).searchParams.get('user');
  return Response.json(await flags.boolean('new-checkout', false, { units: { user } }));
}`,
};

const writeAll = (folder, contents) =>
  Promise.all(
    Object.entries(contents).map(async ([name, content]) => {
      const file = path.join(folder, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    })
  );

const work = await mkdtemp(path.join(tmpdir(), 'flags-client-'));
const api = await startApi();
// Only what a check needs, so that credentials of whoever runs this never matter.
const system = { PATH: process.env.PATH, HOME: work, NEXT_TELEMETRY_DISABLED: '1' };
const environments = {
  Function: {
    ...{ GIGADRIVE_DEPLOYMENT_ID: 'deployment-1', GIGADRIVE_API_BASE_URL: api.url },
    ...{ GIGADRIVE_CLIENT_ID: CLIENT.id, GIGADRIVE_CLIENT_SECRET: CLIENT.secret },
  },
  key: { GIGADRIVE_FLAG_KEY: KEY, GIGADRIVE_API_BASE_URL: api.url },
};

try {
  const installed = await installPackedSdk(work);
  await writeAll(work, files);
  for (const file of ['index.js', 'index.mjs']) {
    const code = await readFile(path.join(installed, 'dist', file), 'utf8');
    assert.doesNotMatch(code, /GIGADRIVE_FLAG_KEY|flags\/snapshot/, `${file} contains the flags client`);
  }

  /** A cold start. The process also has to end by itself, which a timer in the background would prevent. */
  const node = async (file, credential) => {
    const env = { ...system, ...environments[credential] };
    const { stdout, stderr } = await run(process.execPath, [file], { cwd: work, env, timeout: 20_000 });
    assert.deepEqual([stdout.trim(), stderr], [EXPECTED, '']);
    console.log(`${file} with the credential of a ${credential}: passed`);
  };
  // One after the other, to see the requests of each.
  for (const file of ['consumer.mjs', 'consumer.cjs']) {
    for (const [credential, calls] of [
      ['Function', ['POST /oauth2/token', 'GET /flags/snapshot?version=1']],
      ['key', ['GET /flags/snapshot?version=1']],
    ]) {
      api.calls.length = 0;
      await node(file, credential);
      assert.deepEqual(api.calls, calls);
    }
  }

  const bundle = async (entry, options) => {
    const { outputFiles } = await build({
      ...{ absWorkingDir: work, entryPoints: [entry], bundle: true, write: false, format: 'iife' },
      ...options,
    });
    return outputFiles[0].text;
  };
  const edge = async () => {
    // Edge runtimes of Next.js and Vercel name both conditions.
    const code = await bundle('edge.js', {
      platform: 'browser',
      conditions: ['edge-light', 'browser'],
      define: { OPTIONS: JSON.stringify({ key: KEY, baseUrl: api.url }) },
    });
    const vm = new EdgeVM();
    // Edge functions of Vercel have neither, while this one has everything that Node.js has.
    vm.evaluate('delete globalThis.WeakRef; delete globalThis.FinalizationRegistry;');
    vm.evaluate(code);
    assert.equal(await vm.context.result, EXPECTED);
    console.log('edge runtime: passed');
  };
  const browser = async () => {
    const code = await bundle('browser.js', { platform: 'browser' });
    assert.doesNotMatch(code, /oauth2|snapshot|authorization/i, 'A browser bundle contains the flags client');
    const vm = new EdgeVM();
    vm.evaluate(code);
    assert.match(vm.context.message, /works only on a server/);
    console.log('browser bundle: passed');
  };
  const next = async () => {
    const app = path.join(work, 'next');
    await writeAll(app, nextApp);
    await cp(installed, path.join(app, 'node_modules/@gigadrive/sdk'), { recursive: true });
    // Copies nothing of Next.js: its folder in the store has the packages that it needs next to it.
    const store = path.dirname(await realpath(path.join(root, 'packages/network-config/node_modules/next')));
    for (const name of await readdir(store)) {
      if (!name.startsWith('.')) await symlink(path.join(store, name), path.join(app, 'node_modules', name));
    }
    const cli = path.join(store, 'next/dist/bin/next');
    // Without credentials, as in a build. A folder of links needs webpack, because Turbopack stays inside the app.
    await run(process.execPath, [cli, 'build', '--webpack'], { cwd: app, env: system, timeout: 180_000 });
    const env = { ...system, ...environments.Function };
    const server = spawn(process.execPath, [cli, 'start', '--port', '0', '--hostname', '127.0.0.1'], { cwd: app, env });
    try {
      let output = '';
      server.stderr.on('data', (data) => (output += data));
      const url = await new Promise((resolve, reject) => {
        const failed = () => reject(new Error(`next start did not become ready:\n${output}`));
        const timer = setTimeout(failed, 30_000);
        server.on('exit', failed);
        server.stdout.on('data', (data) => {
          output += data;
          const found = /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0];
          if (!found || !output.includes('Ready')) return;
          clearTimeout(timer);
          resolve(found);
        });
      });
      const text = async (route) => (await fetch(`${url}${route}`)).text();
      assert.match(await text('/'), /checkout true allowed/);
      assert.deepEqual([await text('/api?user=ann'), await text('/api?user=ben')], ['true', 'false']);
      console.log('Next.js server: passed');
    } finally {
      server.kill();
    }
  };
  await all([edge(), browser(), next(), checkTypes(work, 'flags-types.ts', 'es2022,dom')]);
} catch (error) {
  // tsc and Next.js report on stdout.
  if (error?.stdout) console.error(error.stdout);
  throw error;
} finally {
  api.close();
  await rm(work, { recursive: true, force: true });
}
