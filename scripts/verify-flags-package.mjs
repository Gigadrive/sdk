/**
 * Checks `@gigadrive/sdk/flags` as customers get it: packs the built SDK, unpacks it without its dependencies and
 * reads flags from a local stand-in for the API, in a cold Node.js process (`import` and `require`), in an edge
 * runtime and in a Next.js server. Also checks that a browser gets no part of it, and only the values that
 * `@gigadrive/sdk/flags/react` is given or that the API has for a client key.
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
import { text } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { all, checkTypes, installPackedSdk, root, run } from './packed-sdk.mjs';

const CLIENT = { id: 'function-1', secret: 'function-secret' };
const KEY = 'gdnet_flags_example';
const PUBLIC_KEY = 'gdnet_pub_example';

/** Two users of one organization. The IDs are easy to find in whatever a browser gets. */
const [ANN, BEN, TEAM] = ['user-ann-4711', 'user-ben-4712', 'team-acme-4713'];

/** Answers like the API of Gigadrive Network, for one environment with three flags. */
const startApi = async () => {
  const calls = [];
  const variations = [
    { id: 'on', value: true },
    { id: 'off', value: false },
  ];
  const flag = {
    ...{ key: 'new-checkout', id: 'flag-1', state: 'on', type: 'boolean', unit: 'user', variations },
    ...{ offVariation: 'off', defaultVariation: 'off', deny: [], testGrants: [], rules: [], rollout: null },
    allow: [{ id: 'team', units: ['ann', ANN], variation: 'on' }],
  };
  const themes = [
    { id: 'on', value: 'dark' },
    { id: 'off', value: 'light' },
  ];
  const flags = [
    flag,
    {
      ...{ ...flag, key: 'team-theme', id: 'flag-2', type: 'string', unit: 'organization', variations: themes },
      allow: [{ id: 'pilot', units: [TEAM], variation: 'on' }],
    },
    { ...flag, key: 'internal-pricing', id: 'flag-3' },
  ];
  const serve = (revision) => {
    const snapshot = JSON.stringify({ version: 1, scope: 'env-1', epoch: 1, revision, segments: [], flags });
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
    if (call === 'POST /flags/client') {
      return void text(request).then((sent) => {
        assert.deepEqual(JSON.parse(sent), { clientKey: PUBLIC_KEY, units: { user: ANN }, attributes: {} });
        answer(200, { values: { 'new-checkout': true, theme: 'dark' } });
      });
    }
    if (call !== 'GET /flags/snapshot?version=2') return answer(404, { error: 'Not found' });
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

/** Decides all shared cases of version 2 with the client of OpenFeature. */
const openFeatureSuite = `
const { createHash } = createRequire(import.meta.url)('node:crypto');
const edited = (snapshot, edits) => {
  const value = structuredClone(snapshot);
  for (const { path, value: next } of edits) path.slice(0, -1).reduce((node, key) => node[key], value)[path.at(-1)] = next;
  return JSON.stringify(value);
};
const methods = { boolean: 'getBooleanDetails', string: 'getStringDetails', number: 'getNumberDetails', object: 'getObjectDetails' };
const codes = { unknown_flag: 'FLAG_NOT_FOUND', archived_flag: 'FLAG_NOT_FOUND', type_mismatch: 'TYPE_MISMATCH' };
for (const [index, { name, edits, key, fallback, context, expected }] of decisions.cases.entries()) {
  const snapshot = edited(decisions.snapshot, edits);
  const digest = createHash('sha256').update(snapshot).digest('hex');
  const scope = { organizationId: 'org-1', environmentId: 'scope-test', epoch: 1, revision: 7 };
  const body = { version: 2, ...scope, digest, expiresAt: '2099-01-01T00:00:00.000Z', snapshot };
  const flags = createFlags({ key: 'key-' + index, fetch: async () => Response.json(body) });
  await OpenFeature.setProviderAndWait(createOpenFeatureProvider(flags));
  const input = { ...context.attributes, targetingKey: context.units?.user };
  const actual = await OpenFeature.getClient()[methods[typeof fallback]](key, fallback, input);
  assert.deepEqual(
    [actual.value, actual.variant ?? null, actual.errorCode, actual.flagMetadata.reason],
    [expected.value, expected.variation, codes[expected.reason], expected.reason],
    name
  );
}
await OpenFeature.close();
console.log('passed');`;

/** What a server and a browser do with `@gigadrive/sdk/flags/react`. */
const reactSuite = `
const page = (values) => React.createElement(FlagsProvider, { values }, React.createElement(Page));
function Page() {
  return React.createElement('p', null, \`\${useFlag('new-checkout', false)} \${useFlag('theme', 'light')}\`);
}
console.log(renderToString(page({ 'new-checkout': true, theme: 'dark' })) + renderToString(page(null)));`;
const REACT_EXPECTED = '<p>true dark</p><p>false light</p>';

const files = {
  'without-react.cjs': `require('@gigadrive/sdk/flags/react');`,
  'without-openfeature.cjs': `require('@gigadrive/sdk/flags/openfeature');`,
  'openfeature.mjs': `import { OpenFeature } from '@openfeature/server-sdk';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createFlags } from '@gigadrive/sdk/flags';
import { createOpenFeatureProvider } from '@gigadrive/sdk/flags/openfeature';
import decisions from '@gigadrive/sdk/fixtures/flags/v2/decisions.json' with { type: 'json' };
${openFeatureSuite}`,
  'openfeature.cjs': `const { OpenFeature } = require('@openfeature/server-sdk');
const assert = require('node:assert/strict');
const { createFlags } = require('@gigadrive/sdk/flags');
const { createOpenFeatureProvider } = require('@gigadrive/sdk/flags/openfeature');
const decisions = require('@gigadrive/sdk/fixtures/flags/v2/decisions.json');
const createRequire = () => require;
(async () => {
${openFeatureSuite.replaceAll('import.meta.url', '')}
})();`,
  'openfeature-types.ts': `import { OpenFeature } from '@openfeature/server-sdk';
import { createFlags } from '@gigadrive/sdk/flags';
import { createOpenFeatureProvider } from '@gigadrive/sdk/flags/openfeature';
export const provider = createOpenFeatureProvider(createFlags(), {
  units: ({ targetingKey, team }) => ({ user: targetingKey, organization: team }),
});
export const start = () => OpenFeature.setProviderAndWait(provider);`,
  'react.cjs': `const React = require('react');
const { renderToString } = require('react-dom/server');
const { FlagsProvider } = require('@gigadrive/sdk/flags/react');
const { useFlag } = require('@gigadrive/sdk/flags/react');
${reactSuite}`,
  // The hook comes from the CommonJS file, and the provider from the ES module.
  'react.mjs': `import React from 'react';
import { createRequire } from 'node:module';
import { renderToString } from 'react-dom/server';
import { FlagsProvider } from '@gigadrive/sdk/flags/react';
const { useFlag } = createRequire(import.meta.url)('@gigadrive/sdk/flags/react');
${reactSuite}`,
  'react-browser.js': `import { useFlag } from '@gigadrive/sdk/flags/react';
globalThis.useFlag = useFlag;`,
  'client.js': `import { createBrowserFlags } from '@gigadrive/sdk/flags/client';
globalThis.result = (async () => {
  const flags = createBrowserFlags({ clientKey: '${PUBLIC_KEY}', user: '${ANN}', baseUrl: BASE_URL });
  await flags.ready();
  const values = [flags.get('new-checkout', false), flags.get('theme', 'light'), flags.get('hidden', 'plain')];
  flags.close();
  return JSON.stringify(values);
})();`,
  'client-types.ts': `import { createBrowserFlags, type BrowserFlags } from '@gigadrive/sdk/flags/client';
import { FlagsProvider, useFlagsReady } from '@gigadrive/sdk/flags/react';
const flags: BrowserFlags = createBrowserFlags({ clientKey: 'k', user: null, attributes: { plan: 'pro' } });
const isNew: boolean = flags.get('new-checkout', false);
// @ts-expect-error A string flag needs a string as its fallback.
const theme: string = flags.get('theme', isNew);
flags.identify({ user: theme, organization: undefined });
export const page = () => FlagsProvider({ user: 'u', children: String(useFlagsReady()) });
// @ts-expect-error Either the server has decided the flags, or the browser asks for them.
FlagsProvider({ values: {}, user: 'u' });`,
  'react-types.ts': `import { createFlags, type Flags, type FlagsOptions, type RequestFlags } from '@gigadrive/sdk/flags';
import { FlagsProvider, useFlag, type ClientFlagValues } from '@gigadrive/sdk/flags/react';
import { createElement, type ReactElement } from 'react';
const flags = createFlags({ clientFlags: { 'new-checkout': false, theme: 'light' } });
export const render = async () => {
  const request = await flags.forRequest({ units: { user: 'u' } });
  const values: { readonly 'new-checkout': boolean; readonly theme: string } = await request.forClient();
  // @ts-expect-error This flag stays on the server.
  void values['internal-pricing'];
  const { theme } = values;
  const config = { size: 5, search: { limit: 1, tags: [''], note: null } } as const;
  const more = await (await createFlags({ clientFlags: config }).forRequest()).forClient();
  const known: [number, number, readonly string[]] = [more.size, more.search.limit, more.search.tags];
  // @ts-expect-error Anything can be where the fallback has null.
  void more.search.note.length;
  void known;
  const [tag]: readonly string[] = (await request.json('search', { tags: ['a', 'b'] })).tags;
  const loose: { tags: string[]; limits: Record<string, number> } = { tags: [], limits: { free: 1 } };
  const served = await request.json('search', loose);
  // @ts-expect-error The fallback can be empty, and then nothing checks the entries.
  void served.tags[0]?.trim();
  // @ts-expect-error Only the fields that the fallback has are checked.
  void served.limits.pro?.toFixed();
  const vague: { payload: unknown; limits: { base: number; [id: number]: number } } = { payload: null, limits: { base: 1 } };
  const answer = await request.json('search', vague);
  const base: number = answer.limits.base;
  // @ts-expect-error The payload can be anything, also null.
  void answer.payload.id;
  // @ts-expect-error The fallback does not show this entry.
  void answer.limits[42]?.toFixed();
  void base;
  const open: { meta: object; label: string | undefined } = { meta: [], label: undefined };
  const free = await request.json('search', open);
  // @ts-expect-error The example can be an empty list, so this can be a list.
  void free.meta.field;
  // @ts-expect-error Nothing checks a field without an example, and it can be missing.
  const label: string | number | boolean | null | object = free.label;
  void label;
  const mixed = await request.json('search', { same: [{ a: 'x', b: 1 }, { a: 'y', b: 2 }], items: [{ label: '' }, { limit: 0 }] });
  const same: readonly { readonly a: string; readonly b: number }[] = mixed.same;
  const [item] = mixed.items;
  // @ts-expect-error An entry that fits the second example can have a label of any type.
  if ('label' in item) item.label.trim();
  const nested = await request.json('search', { rows: [[{ label: '' }], [{ limit: 0 }]] });
  const [[cell]] = nested.rows;
  // @ts-expect-error The same for the lists of a list.
  if ('label' in cell) cell.label.trim();
  const lists = {} as { search: { label: string }; theme: string } | { search: { limit: number } };
  const listed = await (await createFlags({ clientFlags: lists }).forRequest()).forClient();
  // @ts-expect-error The value was checked for one of the two examples.
  if ('label' in listed.search) listed.search.label.trim();
  // @ts-expect-error Only one of the two lists has this flag.
  listed.theme.trim();
  const listedTheme: string | undefined = listed.theme;
  void listedTheme;
  const some = { pageSize: 5 } as Record<string, string> | { pageSize: number };
  const { pageSize } = await (await createFlags({ clientFlags: some }).forRequest()).forClient();
  // @ts-expect-error The list that names the flag says that it is a number.
  pageSize?.trim();
  const wide: { payload: {} } = { payload: 'light' };
  const { payload } = await request.json('search', wide);
  // @ts-expect-error This type also takes a text.
  void ('color' in payload);
  void same;
  // A component of the app that takes the values of any flags.
  const unsure: { limit: unknown; rows: { label?: string }[] } = { limit: 10, rows: [] };
  FlagsProvider({ values: await (await createFlags({ clientFlags: { search: unsure } }).forRequest()).forClient() });
  const Shell = (props: { values: ClientFlagValues }) => FlagsProvider({ values: props.values });
  void Shell({ values });
  void tag;
  const either: { theme: boolean | string } = { theme: 'light' };
  // @ts-expect-error It can also be a boolean.
  void (await (await createFlags({ clientFlags: either }).forRequest()).forClient()).theme.trim();
  const looseTheme: { theme: string | object } = { theme: 'light' };
  // @ts-expect-error It can also be a string.
  void ('color' in (await (await createFlags({ clientFlags: looseTheme }).forRequest()).forClient()).theme);
  const anyFlags: Flags = flags;
  const anyRequest: RequestFlags = await anyFlags.forRequest();
  const isOn: boolean = (await anyRequest.forClient())['new-checkout'] === true;
  // @ts-expect-error Without the list, a value can also be a boolean.
  void (await anyRequest.forClient())['new-checkout'].trim();
  const configured = (options?: FlagsOptions) => createFlags(options);
  // @ts-expect-error Nobody knows whether these options list the flag.
  void (await (await configured().forRequest()).forClient())['new-checkout'].toString();
  // @ts-expect-error Naming the flags does not list them.
  createFlags<{ theme: string }>({});
  // @ts-expect-error Without a list, there are no values.
  void (await (await createFlags().forRequest()).forClient()).theme;
  // Older types of React 18 only take a component that returns an element.
  const element: ReactElement = FlagsProvider({ values: null, children: String(isOn) });
  void element;
  // @ts-expect-error A decision has more than its value.
  createElement(FlagsProvider, { values: { theme: await request.decide('theme', theme) } });
  return createElement(FlagsProvider, { values });
};
export function Page(): string {
  const isNew: boolean = useFlag('new-checkout', false);
  // @ts-expect-error A string flag needs a string as its fallback.
  const theme: string = useFlag('theme', isNew);
  const { limit }: { readonly limit: number } = useFlag('search', { limit: useFlag('page-size', 5) });
  void limit;
  return theme;
}`,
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
export const flags = createFlags({
  waitUntil: after,
  clientFlags: { 'new-checkout': false, 'team-theme': 'light' },
});`,
  // Two users of one organization, and somebody who is not signed in.
  'lib/session.js': `import { cookies } from 'next/headers';
import { flags } from './flags';
const teams = { '${ANN}': '${TEAM}', '${BEN}': '${TEAM}' };
export const requestFlags = async () => {
  const user = (await cookies()).get('user')?.value;
  return flags.forRequest({ units: user ? { user, organization: teams[user] } : {} });
};`,
  'app/shop/page.js': `import { FlagsProvider } from '@gigadrive/sdk/flags/react';
import { requestFlags } from '../../lib/session';
import { buy } from './actions';
import { Checkout } from './checkout';
export default async function Shop() {
  const request = await requestFlags();
  const price = (await request.boolean('internal-pricing', false)) ? 9 : 10;
  return <FlagsProvider values={await request.forClient()}><Checkout price={price} buy={buy} /></FlagsProvider>;
}`,
  'app/shop/checkout.js': `'use client';
import { useFlag } from '@gigadrive/sdk/flags/react';
export function Checkout({ price, buy }) {
  const isNew = useFlag('new-checkout', false);
  const theme = useFlag('team-theme', 'light');
  return <form action={buy}><button>{\`\${isNew ? 'new' : 'old'} \${theme} \${price}\`}</button></form>;
}`,
  // The browser says nothing about the flag here. Whoever sends the form is decided again.
  'app/shop/actions.js': `'use server';
import { redirect } from 'next/navigation';
import { requestFlags } from '../../lib/session';
export async function buy() {
  const isNew = await (await requestFlags()).boolean('new-checkout', false);
  redirect(isNew ? '/shop?paid=new' : '/shop?paid=old');
}`,
  // Built once for everybody, with the key that a build on Gigadrive Network sets.
  'app/live/page.js': `'use client';
import { FlagsProvider, useFlagsReady } from '@gigadrive/sdk/flags/react';
const Ready = () => String(useFlagsReady());
export default function Live() {
  return <FlagsProvider user="ann"><p>{'ready '}<Ready /></p></FlagsProvider>;
}`,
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

  // The rest of the SDK needs no React, and says so when somebody uses this part without it.
  const withoutReact = run(process.execPath, ['without-react.cjs'], { cwd: work, env: system });
  await assert.rejects(withoutReact, /Cannot find module 'react'[^]*sdk\/dist\/flags\/react\.js/);
  const withoutOpenFeature = run(process.execPath, ['without-openfeature.cjs'], { cwd: work, env: system });
  await assert.rejects(
    withoutOpenFeature,
    /Cannot find module '@openfeature\/server-sdk'[^]*sdk\/dist\/flags\/openfeature\.js/
  );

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
      ['Function', ['POST /oauth2/token', 'GET /flags/snapshot?version=2']],
      ['key', ['GET /flags/snapshot?version=2']],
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
  const client = async () => {
    const code = await bundle('client.js', { platform: 'browser', define: { BASE_URL: JSON.stringify(api.url) } });
    assert.doesNotMatch(code, /oauth2|snapshot|authorization|GIGADRIVE_|react/i, 'The client contains something else');
    const { outputFiles } = await build({
      ...{ absWorkingDir: work, stdin: { contents: `export * from '@gigadrive/sdk/flags/client'`, resolveDir: work } },
      ...{ bundle: true, minify: true, write: false, format: 'esm' },
    });
    // It is in every page that uses it.
    const bytes = gzipSync(outputFiles[0].contents).length;
    assert(bytes < 4_096, `The browser client has ${bytes} bytes`);
    const vm = new EdgeVM();
    vm.evaluate(code);
    assert.equal(await vm.context.result, '[true,"dark","plain"]');
    console.log(`browser client, ${bytes} bytes: passed`);
  };
  /** Many people at once, each with a page of their own, and nothing in it but the values. */
  const shop = async (app, url) => {
    const visit = (user, options) =>
      fetch(`${url}/shop`, {
        redirect: 'manual',
        ...options,
        headers: { ...options?.headers, cookie: `user=${user}` },
      });
    const pages = { [ANN]: 'new dark 9', [BEN]: 'old dark 10', nobody: 'old light 10' };
    const secrets = [ANN, BEN, TEAM, KEY, CLIENT.id, CLIENT.secret, 'token-1', 'env-1', 'org-1', 'flag-1', 'allowed'];
    const secret = new RegExp([...secrets, 'internal-pricing', 'variation', 'snapshot'].join('|'));
    const visits = Array.from({ length: 60 }, (_, index) => Object.entries(pages)[index % 3]);
    await Promise.all(
      visits.map(async ([user, expected], index) => {
        // Every other one asks for the data that a navigation in the browser loads instead of HTML.
        const isNavigation = index % 2 === 1;
        const response = await visit(user, isNavigation ? { headers: { rsc: '1' }, redirect: 'follow' } : {});
        const content = await response.text();
        assert.match(response.headers.get('content-type'), isNavigation ? /^text\/x-component/ : /^text\/html/);
        if (!isNavigation) assert.equal(/<button>([^<]*)/.exec(content)?.[1], expected);
        const [checkout, theme] = expected.split(' ');
        const values = `{"new-checkout":${checkout === 'new'},"team-theme":"${theme}"}`;
        assert(content.replaceAll('\\"', '"').includes(`"values":${values}`), `${user} got other values`);
        assert.doesNotMatch(content, secret);
        assert.match(response.headers.get('cache-control'), /no-store/);
      })
    );
    const action = /name="(\$ACTION_ID_[^"]+)"/.exec(await (await visit(ANN)).text())?.[1];
    assert(action, 'The page has no form');
    for (const [user, paid] of [
      [ANN, 'new'],
      [BEN, 'old'],
    ]) {
      const body = new FormData();
      body.set(action, '');
      const response = await visit(user, { method: 'POST', body });
      assert.equal(response.headers.get('location'), `/shop?paid=${paid}`);
    }
    const assets = path.join(app, '.next/static');
    const scripts = (await readdir(assets, { recursive: true })).filter((name) => name.endsWith('.js'));
    const code = (await Promise.all(scripts.map((name) => readFile(path.join(assets, name), 'utf8')))).join('\n');
    assert.match(code, /new-checkout/);
    assert.match(code, new RegExp(PUBLIC_KEY));
    assert.doesNotMatch(code, /internal-pricing|flags\/snapshot|oauth2|GIGADRIVE_|team-acme|user-ann/);
  };
  const react = async () => {
    // React comes with the folder of another package of this repository.
    for (const name of ['react', 'react-dom']) {
      const target = await realpath(path.join(root, 'packages/sdk/node_modules', name));
      await symlink(target, path.join(work, 'node_modules', name));
    }
    await mkdir(path.join(work, 'node_modules/@types'));
    const types = await realpath(path.join(root, 'packages/sdk/node_modules/@types/react'));
    await symlink(types, path.join(work, 'node_modules/@types/react'));
    for (const file of ['react.cjs', 'react.mjs']) {
      const { stdout, stderr } = await run(process.execPath, [file], { cwd: work, env: system });
      assert.deepEqual([stdout.trim(), stderr], [REACT_EXPECTED, '']);
      const built = await readFile(path.join(installed, 'dist/flags', file.replace('cjs', 'js')), 'utf8');
      assert.match(built, /^("use strict";\s*)?"use client";/);
    }
    const code = await bundle('react-browser.js', { platform: 'browser', external: ['react'] });
    // The build of an app replaces the only variable by the client key, which is no secret.
    const own = code.replaceAll('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', '');
    assert.doesNotMatch(own, /oauth2|snapshot|authorization|GIGADRIVE_/i, 'The hooks contain a part of the server');
    await checkTypes(work, 'react-types.ts', 'es2022,dom');
    await checkTypes(work, 'client-types.ts', 'es2022,dom');
    console.log('React: passed');
  };
  const openFeature = async () => {
    await mkdir(path.join(work, 'node_modules/@openfeature'));
    const target = await realpath(path.join(root, 'packages/sdk/node_modules/@openfeature/server-sdk'));
    await symlink(target, path.join(work, 'node_modules/@openfeature/server-sdk'));
    for (const file of ['openfeature.mjs', 'openfeature.cjs']) {
      const { stdout, stderr } = await run(process.execPath, [file], { cwd: work, env: system });
      assert.deepEqual([stdout.trim(), stderr], ['passed', '']);
    }
    // The types of OpenFeature need those of Node.js, which are not installed here.
    await checkTypes(work, 'openfeature-types.ts', 'es2022,dom', '--skipLibCheck');
    console.log('OpenFeature: passed');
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
    await run(process.execPath, [cli, 'build', '--webpack'], {
      ...{ cwd: app, timeout: 180_000 },
      env: { ...system, NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY: PUBLIC_KEY },
    });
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
      assert.match(await text('/live'), /ready (<!-- -->)?false/);
      console.log('Next.js server: passed');
      await shop(app, url);
      console.log('Next.js client components: passed');
    } finally {
      server.kill();
    }
  };
  await all([
    edge(),
    browser(),
    client(),
    next(),
    react(),
    openFeature(),
    checkTypes(work, 'flags-types.ts', 'es2022,dom'),
  ]);
} catch (error) {
  // tsc and Next.js report on stdout.
  if (error?.stdout) console.error(error.stdout);
  throw error;
} finally {
  api.close();
  await rm(work, { recursive: true, force: true });
}
