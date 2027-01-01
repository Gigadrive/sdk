# @gigadrive/sdk

The official TypeScript SDK for the [Gigadrive Network](https://gigadrive.de) cloud
platform — organizations, applications, deployments, storage with resumable file
uploads, and an OpenAI-compatible AI Gateway.

Works in Node.js 18+, browsers, and edge runtimes (anything with `fetch`).

## Installation

```bash
npm install @gigadrive/sdk
# or: pnpm add @gigadrive/sdk
```

## Quick start

```ts
import { GigadriveClient } from '@gigadrive/sdk';

// Credentials are auto-detected from the environment (see below),
// or pass them explicitly.
const client = new GigadriveClient({
  clientId: process.env.GIGADRIVE_CLIENT_ID,
  clientSecret: process.env.GIGADRIVE_CLIENT_SECRET,
});

const { items: organizations } = await client.organizations.list();
const { items: applications } = await client.applications.list();
```

## Organizations and product entitlements

Organizations are the top-level account containers for Gigadrive products.
Beyond listing orgs, the SDK can create organizations, inspect members, and
check product entitlements (read-only; the SDK does not activate or change plans):

```ts
// Create an organization (user-backed token + platform:organizations:write)
const org = await client.organizations.create({ name: 'Acme Corp' });

// Fetch one organization and its members
const details = await client.organizations.get(org.id);
const { items: members } = await client.organizations.members.list(org.id);

// Inspect product access / entitlements (read-only)
const { items: products } = await client.organizations.products.list(org.id);
const office = await client.organizations.products.get(org.id, 'office');
const check = await client.organizations.products.checkEntitlement(org.id, 'office');

console.log(details.name, members.length, office.hasAccess, check.hasAccess, products.length);
```

## Authentication

Authentication is handled for you — tokens are fetched, cached, and refreshed
behind the scenes. Provide credentials via the constructor or environment
variables (constructor values take precedence):

| Method                       | Constructor                       | Environment                                       |
| ---------------------------- | --------------------------------- | ------------------------------------------------- |
| API key (machine-to-machine) | `clientId` + `clientSecret`       | `GIGADRIVE_CLIENT_ID` + `GIGADRIVE_CLIENT_SECRET` |
| Pre-obtained bearer token    | `bearerToken`                     | `GIGADRIVE_BEARER_TOKEN`                          |
| Refresh token                | `clientId` + `refreshToken`       | `GIGADRIVE_CLIENT_ID` + `GIGADRIVE_REFRESH_TOKEN` |
| Authorization code + PKCE    | `clientId` + `onAuthorizationUrl` | —                                                 |

Context-bound storage calls also resolve an application UUID from
`applicationId` in the constructor or `GIGADRIVE_APPLICATION_ID`. Gigadrive
injects the latter with workload credentials, so deployed server code normally
needs no SDK configuration.

```ts
// Custom fetch / base URL (e.g. for tests or non-standard runtimes)
const client = new GigadriveClient({ bearerToken: 'eyJ...', fetch: myFetch });
```

## Deploy a ZIP archive

ZIP uploads default to Preview. Pass `target: 'preview'` to select it explicitly
or `target: 'production'` to build with Production variables. Omit `target` when
using `gitSource`.

For Production the application must have no Git connection. Use the same
signed-in owner or admin account with `network:deployments:trigger` and
`network:deployments:write` throughout the upload. A denied request rejects
without retrying in Preview.

This Node.js example uploads a small ZIP as a single part using a user token.

```ts
import { GigadriveClient } from '@gigadrive/sdk';
import { readFile } from 'node:fs/promises';

const client = new GigadriveClient({ bearerToken: process.env.GIGADRIVE_BEARER_TOKEN });
const zip = await readFile('project.zip');
const { id } = await client.deployments.create({
  applicationId: 'app-id',
  target: 'production',
});
const { uploadId } = await client.deployments.startUpload(id);
const { url } = await client.deployments.getPresignedUrl(id, uploadId, 1);
const part = await client.deployments.uploadPart(url, zip, 1);
await client.deployments.completeUpload(id, uploadId, [part]);
```

## Sticky sessions

Deployed MicroVM functions can mint a routing URL that keeps the same opaque
application key on one function instance. Workload credentials are injected by
the platform, so no SDK configuration is required inside a deployment:

```ts
import { GigadriveClient } from '@gigadrive/sdk';

const gigadrive = new GigadriveClient();
const { url, expiresAt } = await gigadrive.stickySessions.createUrl({
  key: gameId,
  endpoint: '/socket',
  expiresInSeconds: 14_400,
});

const socket = new WebSocket(url);
```

The URL is routing authority, not user authentication. Applications still own
authorization and room membership. State remains in one MicroVM's memory, URLs
expire, and deploys do not migrate that in-memory state to a new version.

## File storage

Bucket `name` is the canonical REST and IaC identifier. Names are immutable,
lowercase, URL-safe, and unique within an environment. The returned bucket
`slug` remains the global CDN/S3 identifier and should not be passed to these
REST helpers.

Declare buckets for each deployment environment under `services.storage` in
`gigadrive.yaml`. Mapping keys are the canonical bucket names; `null` or an
empty object uses private visibility. The deployment determines the environment
and generates each global CDN/S3 slug.

```yaml
version: 4
services:
  storage:
    buckets:
      assets:
        visibility: public
      uploads: null
```

Inside a deployed workload, application and environment context are inferred:

```ts
import { GigadriveClient } from '@gigadrive/sdk';

const client = new GigadriveClient();
const { items } = await client.storage.objects.list('assets');
```

Management callers can configure the application and select an environment by
slug or UUID:

```ts
const client = new GigadriveClient({ applicationId, clientId, clientSecret });
const bucket = await client.storage.buckets.create({
  name: 'assets',
  environment: 'production',
  visibility: 'public',
});

const { items } = await client.storage.objects.list(bucket.name, {
  environment: 'production',
});
```

Existing `client.applications.storage` calls, explicit `applicationId`
arguments, and bucket UUIDs remain available as deprecated compatibility
paths.

### File uploads

The high-level `upload()` computes the required SHA-256 checksum, infers the
content type from the key, creates the upload session, and uploads the bytes
with resumable transfer — in one call.

```ts
// Node.js — upload straight from a file path (size, checksum, type inferred)
const { url } = await client.storage.upload({
  bucket: 'reports',
  key: 'reports/q1.pdf',
  path: './q1-report.pdf',
});

// Browser — upload a File with progress and cancellation
const controller = new AbortController();
const { url } = await client.storage.upload({
  bucket: 'uploads',
  key: `uploads/${file.name}`,
  data: file,
  onProgress: (sent, total) => console.log(`${Math.round((sent / total) * 100)}%`),
  signal: controller.signal,
});

// Wait until the object is finalized server-side, then read it back
const { object } = await client.storage.upload({
  bucket: 'avatars',
  key: 'avatars/user-1.png',
  data: bytes,
  waitForCompletion: true,
});
console.log(object?.contentLength, 'bytes stored');
```

Accepted inputs: browser `File`/`Blob`, Node `Buffer`/`Uint8Array`/`ArrayBuffer`,
a Node filesystem `path`, or a Node readable `stream` (with `contentLength` and
`checksumSha256`).

Empty files such as `.gitkeep` or `__init__.py` work with every input kind. The
API stores a zero-byte object when the upload session is created, so nothing is
transferred, `waitForCompletion` returns without polling, and the result always
includes `object`. For an empty `stream`, pass `contentLength: 0`; the empty
SHA-256 is filled in for you.

#### Many files at once

```ts
const results = await client.storage.uploadBatch(
  files.map((f) => ({ bucket: 'uploads', key: f.name, data: f })),
  { concurrency: 6, onProgress: (done, total) => console.log(`${done}/${total}`) }
);
const failed = results.filter((r) => r.error);
```

### Working with objects and trash

```ts
// List a "folder" one level deep
const { items, commonPrefixes } = await client.storage.objects.list('assets', {
  prefix: 'images/',
  limit: 100,
});

// Signed download URL for a private object
const { url } = await client.storage.objects.getAccessUrl('assets', objectId, {
  expiresInSeconds: 3600,
});

// Delete moves an object to trash; restore or permanently purge it later
await client.storage.objects.delete('assets', objectId);
await client.storage.trash.restore('assets', objectId);
await client.storage.trash.purge('assets', objectId);

// Permanently purge every trashed object in the bucket
const { purgedCount } = await client.storage.trash.empty('assets');
```

## AI Gateway

OpenAI-compatible chat completions, responses, audio, video, and model discovery.

```ts
// Chat completion
const res = await client.aiGateway.chatCompletions({
  model: 'openai/gpt-4o',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(res.choices[0].message.content);

// Streaming
for await (const chunk of client.aiGateway.chatCompletionsStream({
  model: 'openai/gpt-4o',
  messages: [{ role: 'user', content: 'Write a haiku about the sea.' }],
})) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}

// Models
const { items: models } = await client.aiGateway.listModels();
```

Organization-scoped governance (usage analytics, budgets, policies) lives under
`client.organizations.aiGateway`.

## Custom domains

Attach a hostname you own to an application. The response lists the DNS records to publish; Gigadrive
Network then verifies ownership, checks DNS and issues the certificate on its own.

```ts
import { DomainNotActiveError } from '@gigadrive/sdk';

const domain = await client.applications.domains.add('app-id', { hostname: 'shop.example.com' });
for (const record of domain.requiredRecords) {
  console.log(record.type, record.host, record.value);
}

try {
  await client.applications.domains.waitUntilActive('app-id', domain.id, {
    timeoutMs: 15 * 60_000,
    onState: (current) => console.log(current.state),
  });
} catch (error) {
  if (!(error instanceof DomainNotActiveError)) throw error;
  // `reason` is `timeout`, `failed`, `suspended` or `removing`; `domain.error` explains what to fix.
  console.error(error.reason, error.domain.error?.message);
}
```

Redirect a domain, or serve a branch instead of production:

```ts
await client.applications.domains.update('app-id', domain.id, {
  target: { type: 'redirect', to: 'www.example.com', statusCode: 308 },
});
```

Verifying the registrable domain once lets every application of the organization attach hostnames
below it without another TXT record:

```ts
const claim = await client.organizations.domains.add('org-id', 'example.com');
console.log(claim.record.host, claim.record.value); // publish this TXT record
await client.organizations.domains.verify('org-id', claim.id);
```

## Workflows

A workflow is a function that runs in the background for as long as it needs to: minutes, hours or months. Put each piece of work into a step. A step that finished is not run again when the workflow resumes after a crash, a deployment or a long sleep.

```ts
// workflows/crawl-site.ts
import { workflow } from '@gigadrive/sdk/workflows';
import { z } from 'zod';

export const crawlSite = workflow(
  {
    name: 'crawl-site',
    input: z.object({ url: z.string().url() }), // any Standard Schema, optional
    concurrency: { limit: 20, key: ({ url }) => new URL(url).hostname, perKey: 2 },
    schedule: { cron: '0 3 * * *', input: { url: 'https://example.com' } },
  },
  async ({ input, step }) => {
    const links = await step.run('find links', () => findLinks(input.url));
    for (const link of links) {
      await step.run('store page', { maxAttempts: 5, retryDelay: '30s' }, () => storePage(link));
      await step.sleep('be polite', '10s'); // uses no compute
    }
    return { pages: links.length };
  }
);
```

Serve all workflows on one route, and name it in `gigadrive.yaml`:

```ts
// app/api/workflows/route.ts
import { serve } from '@gigadrive/sdk/workflows';
import { crawlSite } from '@/workflows/crawl-site';

export const { POST } = serve([crawlSite]);
export const maxDuration = 300; // the longest a single step may take
```

```yaml
services:
  workflows:
    path: /api/workflows
```

Then start runs from anywhere in your app:

```ts
const run = await crawlSite.trigger({ url: 'https://example.com' }, { idempotencyKey: 'example.com' });

run.id; // keep it, and come back with crawlSite.run(id)
await run.get(); // status and steps
await run.result(); // waits for the output
```

Steps can do more than run code:

| Step                                 | What it does                                                  |
| ------------------------------------ | ------------------------------------------------------------- |
| `step.run(name, options?, fn)`       | Runs `fn`, retries it and records its result                  |
| `step.sleep` / `step.sleepUntil`     | Pauses the run, up to a year                                  |
| `step.waitForEvent(name, options?)`  | Waits for `run.sendEvent(name, payload)`, such as an approval |
| `step.invoke(name, workflow, input)` | Runs another workflow and returns its output                  |
| `step.trigger` / `step.triggerBatch` | Starts runs of another workflow and goes on                   |

In local development, workflows run inside your own process: as long as there are no Gigadrive credentials in the environment, `GIGADRIVE_DEPLOYMENT_ID` is not set and `NODE_ENV` is not `production`. In tests, `simulateWorkflow(crawlSite, input)` runs one to its end and skips every wait.

`client.workflows` is the REST API by workflow name, for scripts that do not contain the workflow's code.

## Feature flags

`@gigadrive/sdk/flags` reads the feature flags of an environment on your server and decides them in your process. Create it once, for example at the top of a module:

```ts
import { createFlags } from '@gigadrive/sdk/flags';

export const flags = createFlags();

const context = { units: { user: user.id }, attributes: { plan: 'pro' } };
if (await flags.boolean('new-checkout', false, context)) {
  // ...
}
const theme = await flags.string('theme', 'light', context);
const pageSize = await flags.number('page-size', 20, context);
const { engine, limit } = await flags.json('search', { engine: 'exact', limit: 10 }, context);
```

In a Gigadrive Function it needs no options and no setup. A server that runs elsewhere needs a flag key. Set `GIGADRIVE_FLAG_KEY`, or pass `createFlags({ key })`. API keys and other credentials of `GigadriveClient` cannot read flags.

The second argument is the fallback. You get it, and never an error, when there are no rules, the flag does not exist or its type is another one. For a JSON flag, the fallback also says what your code needs: you get it when the value lacks one of its fields, or has another type there. An entry in a list stands for all of them, and `null` or an empty list for anything. Write a plain object, because no value fits an instance of a class. `decide()` returns the value together with the reason:

```ts
const { value, reason, freshness, error } = await flags.decide('new-checkout', false, context);
// true, 'rollout', 'live', null
```

- **Requests.** Nothing is requested before the first decision or [report](#reporting-to-experiments), and no timer keeps the rules fresh in the background. The rules stay in memory and are checked again when they are 15 seconds old. Every loaded copy of the package keeps its own, for example when one module imports it and another one requires it. A decision waits for the API for at most two seconds. `timeoutMs` changes that, up to 5000. An answer that comes later still counts for the next decision.
- **Freshness.** `freshness` is `live` when the API confirmed the rules within the last minute, `stale` when they are older or the latest attempt to confirm them failed, and `none` when there are none. If the API cannot be reached, decisions use the last known rules for up to 24 hours, and your fallbacks after that. When the API refuses the credential, the rules are dropped at once.
- **Problems.** `onError` is called when an attempt to read the rules fails, and when one to [report to an experiment](#reporting-to-experiments) does. Without it, each problem is logged once.
- **One request, one answer.** `await flags.forRequest(context)` returns a reader that keeps its rules, so that all decisions of a request agree even when somebody publishes meanwhile.
- **After the response.** With `waitUntil`, a decision can use rules that are slightly too old and refresh them after the response. It is found by itself on Gigadrive and Vercel. In Next.js you can pass `after` from `next/server`.

In Next.js, call `await connection()` before you decide a flag on a page that reads nothing else from the request, such as cookies. Without it, the page is built once with your fallbacks.

The entry point runs in Node.js and in the edge runtime of Next.js. Cloudflare Workers are not supported.

A bundle for the browser contains only an error message, because the rules can name your users. [Pass the values on](#flags-in-the-browser) instead. Never use a flag for access control. Use opaque IDs in the context, not names or email addresses.

### Reporting to experiments

An experiment compares what people did after they saw one variation or another. Your server tells it who was exposed and what happened next. Do both only for people who agreed to it:

```ts
const request = await flags.forRequest({ units: { user: user.id } });
const layout = await request.decide('checkout-layout', 'classic');

// Where the page shows it, also when it is the classic one:
request.exposed(layout);

// Where the order is placed. The time matters when you can report it more than once.
flags.converted('order', { id: order.id, at: order.createdAt, units: { user: user.id } });
```

- **Access.** Functions may report unless an owner or admin turned it off. A flag key may only if it was created for that.
- **Where to call it.** Call `exposed()` where somebody sees or uses the variation, not where you decide it. It reports nothing when `layout.receipt` is `null`: for a fixed rule, a test grant, a fallback or rules that are not live. You do not need to check that.
- **Never in the way.** Both return at once and never throw. Events wait for up to two seconds, or until there are 100, and are sent together, after the response where the platform allows it. While the API cannot be reached, they are sent again for up to ten minutes, as long as the process keeps running. At most 1000 wait at a time. The API is told about how many were lost.
- **Only for experiments.** The SDK sends an event only when an experiment asks for it, by the rules that it read last. A new experiment can take 15 seconds to arrive. The API goes on asking for a while after the end of one, for events that are late. It ignores what somebody saw after the end, and still counts a conversion within the time that the experiment gives it.
- **From a browser.** A browser cannot report by itself. Keep `layout.receipt` on your server, for example in the session, and let the browser call a route of yours once it shows the variation. Find out there who it is and call `exposed({ receipt }, { source: 'client' })` with the receipt that you kept. Do not decide again there, because the answer can be another one than the page shows. Everybody can make up such a call, so an experiment says which source it counts.
- **Withdrawn consent.** `await flags.withdraw({ user: user.id })` deletes what was reported about somebody in this environment. It rejects when the API did not confirm it, so try again then. Stop reporting about them yourself.
- **Scripts.** Call `await flags.flush()` before a process ends that has no `waitUntil`. It waits for the answers, and stops at the first request that fails. It sends nothing while the API asked for a pause.

Use opaque IDs here too. Names and email addresses do not belong in any field.

### Health checks

A health check compares the requests of those whom a percentage gave another variation with the requests of those who got the default. It can warn you when more of them fail or take long, and stop a [schedule](https://docs.gigadrive.de/network/feature-flags/health-checks) if you allow that. Tell it which request a decision was for:

```ts
const request = await flags.forRequest({ units: { user: user.id } }, { requestId: headers.get('x-request-id') });
```

Gigadrive sets this header for every request to a Function. The SDK reports the ID of the request and the variation, and never the user or the organization. It reports nothing without the header, for a flag without health checks, or when a rule or a test grant decided. A process chooses up to 100 new requests of a flag in ten seconds for that. With a small percentage, few of them get the other variation, so choose longer windows for the comparison. A flag key cannot report requests.

### OpenFeature

If your code uses [OpenFeature](https://openfeature.dev), install its server SDK next to this package and pass your reader to the provider:

```ts
import { OpenFeature } from '@openfeature/server-sdk';
import { createFlags } from '@gigadrive/sdk/flags';
import { createOpenFeatureProvider } from '@gigadrive/sdk/flags/openfeature';

await OpenFeature.setProviderAndWait(createOpenFeatureProvider(createFlags()));

const client = OpenFeature.getClient();
await client.getBooleanValue('new-checkout', false, { targetingKey: user.id, plan: 'pro' });
```

- **IDs.** `targetingKey` is the ID of the user. No organization is known until you say where its ID is: `createOpenFeatureProvider(flags, { units: ({ targetingKey, team }) => ({ user: targetingKey, organization: team }) })`. Without the ID that a flag needs, you get the default variation of the flag, not your own default.
- **Attributes.** Strings, numbers and booleans of the context are attributes, except `targetingKey`. Dates, lists and objects are left out.
- **Reasons.** `off` is `DISABLED`, `rollout` is `SPLIT`, `default` and `missing_unit` are `DEFAULT`, and `denied`, `allowed`, `test_grant` and `rule` are `TARGETING_MATCH`. The original is in `flagMetadata.reason`, next to `freshness`, `revision` and `rule`.
- **Errors.** An unknown or archived flag is `FLAG_NOT_FOUND`, a wrong type is `TYPE_MISMATCH`, and missing rules are `PROVIDER_NOT_READY`. You get your default then.
- **Start.** `setProviderAndWait` rejects when the rules cannot be read. Catch that if your app should start with its defaults. Later evaluations try again, and the provider reports `PROVIDER_READY`, `PROVIDER_STALE` and `PROVIDER_ERROR` when its state changes.
- **Shutdown.** `OpenFeature.close()` ends the waiting of evaluations. The reader has no timer or connection to close.

It needs version 1.23 or later of `@openfeature/server-sdk`, and Node.js 20.

### Flags in the browser

`FlagsProvider` and `useFlag` from `@gigadrive/sdk/flags/react` need no server of yours. Turn on **Visible to browsers** for a flag, copy the client key from the **Access** page of your feature flags, and say who is using the page:

```tsx
'use client';

import { FlagsProvider, useFlag } from '@gigadrive/sdk/flags/react';

export const App = ({ user }) => (
  <FlagsProvider clientKey="gdnet_pub_..." user={user?.id}>
    <Checkout />
  </FlagsProvider>
);

const Checkout = () => (useFlag('new-checkout', false) ? <NewCheckout /> : <OldCheckout />);
```

A Next.js app that Gigadrive Network builds can leave out `clientKey`, because the build sets `NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY`.

- **What the browser gets.** `useFlag` makes no request itself. The provider asks Gigadrive once for the values of all visible flags. Rules, segments and the names of other flags never leave Gigadrive.
- **The client key is no secret.** It is in your page, and it only gives the values of visible flags. Everybody can change what their browser asks for or shows, so a flag never decides what somebody may do. Check that on your server, and do not put anything into a visible flag that only some people may know.
- **While the values load,** hooks return their fallbacks. `useFlagsReady()` tells you when that is over, so that you can show a placeholder until then.
- **Where to put it.** Put the provider into the root layout, because one that is mounted again starts from the fallbacks. Render it once you know who is signed in. With `user={undefined}` first, the page shows what people without an ID get and then changes.
- **Who it is.** Pass `user`, `organization` and `attributes` that your rules use, as opaque IDs and without names or email addresses. When they change, the values of the user before are gone at once. For a percentage of people who are not signed in, pass a stable ID that you keep for them, for example in a cookie.
- **Freshness.** Values are loaded again when somebody comes back to the page and they are older than a minute. When Gigadrive cannot be reached, the page keeps what it has and tries again later.
- **A JSON flag** is an object in the fallback, as in `useFlag('search', { limit: 10 })`.

The provider needs React 18 or 19, which nothing else in this package does, and a browser from 2020 or later. Without React, use `@gigadrive/sdk/flags/client`:

```ts
import { createBrowserFlags } from '@gigadrive/sdk/flags/client';

const flags = createBrowserFlags({ clientKey: 'gdnet_pub_...', user: user.id });
await flags.ready();
if (flags.get('new-checkout', false)) showNewCheckout();

flags.subscribe(render); // after each change
flags.identify({ user: null }); // when somebody signs out
```

Call it in the browser only. On a server, all requests would share the values of one visitor.

#### Values from your own server

If your pages are rendered on a server, that server can decide the flags. The first render then shows the right variation, and the browser makes no request. Nobody can ask for the values of somebody else either, as long as **Visible to browsers** is off for the flag. After you turn it off, browsers can still get the value for a few seconds, or for up to ten minutes during an outage. List the flags that the browser may know in `clientFlags`, with their fallbacks. `forClient()` decides these for one request, and nothing about any other flag leaves the server:

```ts
// lib/flags.ts
import { createFlags } from '@gigadrive/sdk/flags';

export const flags = createFlags({ clientFlags: { 'new-checkout': false, theme: 'light' } });
```

Pass the result as `values`, instead of a key and a user. `useFlag` stays the same. In Next.js:

```tsx
// app/checkout/page.tsx
import { FlagsProvider } from '@gigadrive/sdk/flags/react';

export default async function Page() {
  const session = await getSession(); // reads a cookie, so the page is rendered for each request
  const request = await flags.forRequest({ units: { user: session.userId, organization: session.organizationId } });
  return (
    <FlagsProvider values={await request.forClient()}>
      <Checkout />
    </FlagsProvider>
  );
}
```

- **Check again on the server.** Everybody can change values in their own browser. A Server Action or route that a flag protects has to decide it itself, from the session.
- **Different lists.** For a part of your app that may know other flags, call `createFlags` again with its own list. Both share the rules. A provider inside another one replaces its values, so list every flag that the components below it use.
- **Never share the page.** It belongs to one user, so keep it out of a CDN, `use cache` and static rendering.
- **When somebody signs in, signs out or switches the organization,** render the provider anew. A provider in a layout of Next.js keeps its values during navigation, so call `revalidatePath('/', 'layout')` in the Server Action that changes the session.
- **A promise** also works as `values`. Handle its rejection where you create it. Components have their fallbacks until it arrives, and never the values of the user before.

Without React, put the object into your page the way your framework passes data. If you write it into a `<script>` yourself, escape it: `JSON.stringify(values).replaceAll('<', '\\u003c')`.

### Manage flags

`client.flags` creates flags, publishes rules and manages segments, schedules, experiments, health checks and keys. Reading and previewing need the scope `network:flags:read`, and changes need `network:flags:write`. One scope does not include the other, so the example below needs both. To change flag keys or the access of Functions, use the access token of an owner or admin with `network:flag_access:write`. To approve automatic health checks, use an API key or access token of an owner or admin with `network:flags:write`. Changes to flags, rules, schedules, experiments, health checks and segments name what they are based on, and fail with the status 409 when somebody else changed it meanwhile. Changes to keys and to the access of Functions do not check a version. A key can be replaced only once, and another `rotateKey` fails with the status 409.

This turns a flag off. Rules that you load can have test grants that ended meanwhile, and publishing those fails:

```ts
const where = { environmentId };
const { generation, revision, rules } = await client.flags.getRules('new-checkout', where);
if (rules) {
  const testGrants = rules.testGrants.filter(({ expiresAt }) => expiresAt > Date.now());
  await client.flags.publish(
    'new-checkout',
    {
      generation,
      expectedRevision: revision,
      rules: { ...rules, testGrants, state: 'off' },
      comment: 'Checkout errors',
    },
    where
  );
}
```

This brings flags along from another tool, with the rules that they get in one environment:

```ts
const { created, published, unchanged } = await client.flags.import(
  {
    flags: oldFlags.map(({ key, name, isOn }) => ({
      key,
      name,
      type: 'boolean',
      unit: 'user',
      rules: {
        state: 'on',
        offVariation: 'off',
        defaultVariation: isOn ? 'on' : 'off',
        deny: [],
        allow: [],
        testGrants: [],
        rules: [],
        rollout: null,
      },
    })),
    comment: 'From our old tool',
  },
  { environmentId }
);
```

Up to 500 flags, or 8 MiB, go live together in one publication, and more in several, one after the other. An import never replaces anything: a flag that you have already only gets the rules, and only if none are live yet. Otherwise the call fails with the status 409. The `flag` of the error is the key of the flag with the problem, and `flagPath` is the place in it. After an error, repeat the call to go on. Flags that are live with the same rules stay as they are, and count as `unchanged`.

If your rules name IDs of users or organizations, load the `generation` with `client.flags.listSegments({ limit: 1 }, { environmentId })` before you collect them, and pass it with every attempt. When somebody is erased meanwhile, the call then fails with the code `stale_generation` and does not bring the ID back. Remove it from your flags, and go on with the new `generation`.

### Evaluate a snapshot yourself

`@gigadrive/sdk/flags/evaluator` decides feature flags from a snapshot you already have. It is a pure function: it makes no request, reads no credentials or clock, and gives the same answer in every runtime with Web Crypto: Node.js, edge runtimes and browsers. It needs no extra package.

```ts
import { evaluateFlag, parseFlagSnapshot } from '@gigadrive/sdk/flags/evaluator';

const result = parseFlagSnapshot(json);
if (!result.ok) throw new Error(`${result.issue.path}: ${result.issue.message}`);

const decision = await evaluateFlag({
  snapshot: result.snapshot,
  key: 'new-dashboard',
  fallback: false, // also says that this is a boolean flag
  context: { units: { organization: 'org_123' }, attributes: { plan: 'pro' } },
  now: Date.now(),
});

decision.value; // true or false
decision.reason; // 'rule', 'rollout', 'default', ...
```

A server that answers requests meanwhile uses `await parseFlagSnapshotAsync(json)`. It gives the same answer and lets other work run every few milliseconds, which matters with thousands of flags.

The type of the fallback is the type that the flag has to have: a boolean, a string, a number or an object for JSON. `reason`, `variation`, `rule`, `bucket` and `revision` explain the decision. The fallback is returned for an unknown or archived flag, and for a flag of another type. A percentage rollout also needs SHA-256 from Web Crypto or Node.js. Without it, such as on a page served over plain HTTP, the reason is `hash_unavailable` and you get the fallback.

A snapshot contains all targeting rules, so evaluate on the server and send only the resulting values to a browser.

The [wire format specification](https://github.com/Gigadrive/sdk/blob/main/packages/sdk/fixtures/flags/v1/README.md) describes snapshots, evaluation order and bucketing. [Version 2](https://github.com/Gigadrive/sdk/blob/main/packages/sdk/fixtures/flags/v2/README.md) adds numbers and JSON objects, with at most 16,384 bytes and 8 levels each. This evaluator reads both versions. An older release of this package goes on with version 1, which has all boolean and string flags. The package includes its test fixtures, such as `@gigadrive/sdk/fixtures/flags/v1/decisions.json`, for implementations in other languages.

## Queues

Queues deliver work to your app in the background, now or later. A queue with a consumer path is a push queue: Gigadrive Network POSTs each message to that path on your deployment. Without one it is a pull queue that you drain with `receive()`.

```ts
import { NonRetryableError, queue, RetryLaterError } from '@gigadrive/sdk';

export const emails = queue<{ to: string; template: string }>('emails');

// Send now, after a delay, or at a time (up to a year ahead).
await emails.send({ to: 'jane@example.com', template: 'welcome' });
await emails.send({ to: 'jane@example.com', template: 'nudge' }, { delay: '3d', deduplicationKey: 'nudge:jane' });

// app/api/queues/emails/route.ts: the push consumer. Signatures are verified for you.
export const POST = emails.handler(async (email, { attempt }) => {
  if (!templates.has(email.template)) throw new NonRetryableError('Unknown template'); // dead-letter now
  if (await mailer.isThrottled()) throw new RetryLaterError('1m'); // defer without spending an attempt
  await mailer.send(email); // returning acknowledges the message
});
```

Declare the push consumer and any cron schedules in `gigadrive.yaml`, or create them from code with `emails.ensure({ consumerPath: '/api/queues/emails' })` and `emails.schedule(...)`.

Pull consumers lease messages and settle them:

```ts
const jobs = queue<{ id: string }>('jobs');

await jobs.consume(async (job) => processJob(job.id), { maxMessages: 10, stopWhenEmpty: true });
```

`client.queues` exposes the full REST surface (queues, messages, dead letters, schedules), and `createWorkflowQueue()` runs the [Workflow SDK](https://workflow-sdk.dev) on Gigadrive Network queues.

## Databases

Declare SQLite databases in `gigadrive.yaml`. Each environment has its own database for every name:

```yaml
services:
  - type: database # name defaults to main
  - type: database
    name: analytics
```

Your deployment receives `GIGADRIVE_DATABASE_<NAME>_URL` and `GIGADRIVE_DATABASE_<NAME>_TOKEN` during the build (for migrations) and at runtime. With a single database, `LIBSQL_URL` and `LIBSQL_AUTH_TOKEN` are set too, so any libSQL client works without changes.

`database()` from the `@gigadrive/sdk/database` entry point reads those variables and returns a [`@libsql/client`](https://www.npmjs.com/package/@libsql/client) client. Install the client next to the SDK:

```bash
npm install @libsql/client
```

```ts
import { database } from '@gigadrive/sdk/database';

const db = database(); // the main database, or LIBSQL_URL when main is not set
const analytics = database('analytics'); // GIGADRIVE_DATABASE_ANALYTICS_URL / _TOKEN

const { rows } = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [1] });
```

With [Drizzle](https://orm.drizzle.team):

```ts
import { database } from '@gigadrive/sdk/database';
import { drizzle } from 'drizzle-orm/libsql';

export const db = drizzle(database());
```

For local development, set `LIBSQL_URL=file:local.db`. `database()` throws a `DatabaseConfigurationError` when neither variable is set. Each call creates a new client, so create one per process and reuse it.

## microVMs

microVMs are isolated Linux machines you create on demand: run commands, move
files in and out, and expose ports on public preview URLs. Use them for code
execution, agent sandboxes, CI steps and previews.

```ts
import { MicroVM } from '@gigadrive/sdk';

await using vm = await MicroVM.create({ image: 'node22', ports: [3000], timeout: '10m' });

await vm.files.write('server.js', 'require("http").createServer((_, r) => r.end("hi")).listen(3000)');
const { exitCode, stdout } = await vm.run('node --version');
const server = await vm.spawn('node', ['server.js']);
console.log(await vm.waitForPort(3000)); // https://3000-<slug>.vm.gigadrive.app
// Leaving the block stops the microVM.
```

`MicroVM.create` resolves its client like `GigadriveClient` (pass `client` to use
your own) and its application from `applicationId`, the client's
`applicationId` or `GIGADRIVE_APPLICATION_ID`. Inside a Gigadrive deployment
nothing needs configuring. Built-in images: `node22`, `node24`, `python3.13`,
`python3.12`, `bun1`, `debian12`, `ubuntu24.04`.

| Task                  | Call                                                                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Create, connect, list | `MicroVM.create({ image, vcpus, memoryMb, diskMb, timeout, ports, env, metadata, network })`, `MicroVM.get(id)`, `for await (const vm of MicroVM.list())`                                                                                              |
| Run and wait          | `vm.run('ls -la')`, `vm.run('npm', ['test'], { cwd, env, user, sudo, timeout, onStdout, onStderr, stdin, throwOnError, signal })` → `{ exitCode, signal, timedOut, stdout, stderr, truncated, durationMs }`                                            |
| Run in the background | `vm.spawn(cmd, args, { stdin, pty, onStdout })` → `Command`: `logs()`, `output()`, `stdout()`, `stderr()`, `wait()`, `kill(signal)`, `write(data)`, `end()`, `resize(cols, rows)`                                                                      |
| Reattach              | `vm.commands.get(commandId)`, `vm.commands.list()`                                                                                                                                                                                                     |
| Files                 | `vm.files.write(path, string \| Uint8Array \| Blob \| ReadableStream)`, `writeMany`, `read`, `readText`, `readStream`, `list(path, { recursive })`, `stat`, `exists`, `mkdir`, `remove`, `move`                                                        |
| Ports                 | `vm.url(port)`, `vm.waitForPort(port)`                                                                                                                                                                                                                 |
| Lifetime              | `vm.extendTimeout('30m')`, `vm.stop()`, `vm.delete()`, `await using vm = ...`                                                                                                                                                                          |
| Network               | `vm.updateNetwork('deny')`, `vm.updateNetwork({ egress: 'allow', allow: ['registry.npmjs.org', '*.github.com'] })`: change what it may reach while it runs                                                                                             |
| Credentials           | `MicroVM.create({ network: { egress: 'allow', inject: [{ domain: 'api.openai.com', headers: { Authorization: 'Bearer sk-...' } }] } })`: the platform adds the headers to HTTPS requests to that domain; the value never enters the microVM            |
| Metrics               | `vm.getMetrics({ windowMinutes: 60 })` → `{ cpu: [{ time, cpuPercent }], current: { memoryUsedBytes, memoryTotalBytes, diskUsedBytes, diskTotalBytes } \| null }`                                                                                      |
| Webhooks              | `client.microvms.webhooks.create({ url, events: ['microvm.stopped'] })` → `{ id, secret }`, `.list()`, `.update(id, { enabled })`, `.rotateSecret(id)`, `.listDeliveries(id)`; verify a request with `verifyMicroVmWebhook({ body, headers, secret })` |
| Volumes               | `client.microvms.volumes.create({ name: 'cache' })`, attach with `MicroVM.create({ volumes: [{ volumeId, mountPath: '/cache' }] })`; saved on `vm.stop()` and on `vm.saveVolumes()`                                                                    |
| Images                | `client.microvms.images.create({ name, from: 'python:3.13' \| { dockerfile } })`, `.waitUntilReady(id)`, `.list()`, `.get(id)`, `.delete(id)`                                                                                                          |

Command output stays in the microVM, so `command.logs()` can be read from
another process with `vm.commands.get(id)`, and a dropped connection resumes
at the next unread byte. A non-zero exit code is a normal result; pass
`throwOnError: true` to get a `CommandFailedError`. Other typed errors:
`MicroVmNotRunningError`, `MicroVmNotFoundError`, `MicroVmFileNotFoundError`,
`MicroVmQuotaExceededError`, `MicroVmBusyError`, `MicroVmUnreachableError`,
`MicroVmImageNotReadyError`, `MicroVmPortNotExposedError`,
`MicroVmTimeoutError`, `MicroVmStartError` and `MicroVmImageBuildError`.
Reads and log streams are retried with backoff while a microVM answers
`microvm_busy`. A microVM lives at most 24 hours (`MICROVM_MAX_TIMEOUT_MS`),
or less on your plan.

`client.microvms` is the low-level REST surface, one method per route
(`create`, `list`, `listAll`, `get`, `getMetrics`, `extendTimeout`, `updateNetwork`, `stop`, `delete`,
`commands.*`, `files.*`, `images.*`, `volumes.*`, `webhooks.*`). The SDK uses only `fetch`, so it runs in
Node.js 18+, Bun, Deno, edge runtimes and Gigadrive Functions.

## Pagination

List endpoints accept `page` / `perPage` / `cursor` and return `{ items, total }`
(cursor-paginated endpoints also return `nextCursor`). Iterate everything with
the `paginate` helper:

```ts
import { paginate } from '@gigadrive/sdk';

for await (const object of paginate((cursor) => client.storage.objects.list('assets', { cursor }))) {
  console.log(object.key);
}
```

## Errors

All errors extend `GigadriveError`. Notable subclasses: `ApiError` (with `status`
and optional `code`), `AuthenticationError`, `ConfigurationError`, `UploadError`, and
`UploadSessionExpiredError`.

```ts
import { ApiError } from '@gigadrive/sdk';

try {
  await client.deployments.get('missing');
} catch (err) {
  if (err instanceof ApiError) console.error(err.status, err.message);
}
```

## License

Apache-2.0
