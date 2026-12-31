// @vitest-environment jsdom
import {
  act,
  createElement,
  lazy,
  StrictMode,
  Suspense,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server.node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as LiveEntry from './live-entry';
import type * as ReactEntry from './react';

const KEY = 'gdnet_pub_test';
const SECOND = 1_000;
const VALUES: Record<string, Record<string, unknown>> = {
  ann: { 'new-checkout': true, theme: 'dark', search: { limit: 20 } },
  ben: { 'new-checkout': false, theme: 'light' },
};

/** Stands in for the API. It answers with the values of the user, unless a test says otherwise. */
const createApi = () => {
  const asked: { url: string; init: RequestInit; body: { clientKey: string; units: Record<string, string> } }[] = [];
  const api = {
    asked,
    answer: undefined as undefined | ((user: string) => Response | Promise<Response>),
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      asked.push({ url, init, body });
      const user = body.units.user ?? '';
      const answer = await (api.answer?.(user) ?? Response.json({ values: VALUES[user] ?? {} }));
      init.signal?.throwIfAborted();
      return answer;
    }),
  };
  return api;
};
const refusal = (status: number, code: string, headers = {}) => Response.json({ code }, { status, headers });
/** Holds back answers until a test lets them go. */
const held = () => {
  const waiting: (() => void)[] = [];
  return {
    answer: (user: string) =>
      new Promise<Response>((resolve) => waiting.push(() => resolve(Response.json({ values: VALUES[user] ?? {} })))),
    release: (index: number) => waiting[index](),
  };
};

let api: ReturnType<typeof createApi>;
let live: typeof LiveEntry;
let react: typeof ReactEntry;
let warn: ReturnType<typeof vi.spyOn>;
let visibility: 'visible' | 'hidden';
const opened: { close(): void }[] = [];
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const see = (state: 'visible' | 'hidden') => {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetModules();
  Reflect.deleteProperty(globalThis, Symbol.for('@gigadrive/sdk/flags/react/3'));
  live = await import('./live-entry');
  react = await import('./react');
  api = createApi();
  vi.stubGlobal('fetch', api.fetch);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  for (const flags of opened.splice(0)) flags.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const open = (options: Partial<LiveEntry.BrowserFlagsOptions> = {}) => {
  const flags = live.createBrowserFlags({ clientKey: KEY, user: 'ann', ...options });
  opened.push(flags);
  return flags;
};

describe('createBrowserFlags', () => {
  it('asks once without a preflight, a cookie or a cache, and gives values that fit', async () => {
    const flags = open({ organization: 'acme', attributes: { plan: 'pro' } });
    expect(flags.get('new-checkout', false)).toBe(false);
    expect(flags.state).toEqual({ values: null, isReady: false });
    await flags.ready();
    expect(flags.get('new-checkout', false)).toBe(true);
    expect(flags.get('theme', 'plain')).toBe('dark');
    expect(flags.get('search', { limit: 10 })).toEqual({ limit: 20 });
    expect(api.asked).toHaveLength(1);
    const [{ url, init, body }] = api.asked;
    expect(url).toBe('https://api.gigadrive.network/flags/client');
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      credentials: 'omit',
      cache: 'no-store',
    });
    expect(body).toEqual({ clientKey: KEY, units: { user: 'ann', organization: 'acme' }, attributes: { plan: 'pro' } });
    expect(warn).not.toHaveBeenCalled();
  });

  it('says once which flag browsers may not see', async () => {
    const flags = open();
    await flags.ready();
    expect([flags.get('secret', false), flags.get('secret', false), flags.get('theme', 5)]).toEqual([false, false, 5]);
    expect(warn.mock.calls.flat()).toEqual([
      expect.stringContaining("useFlag('secret') returns its fallback, because there is no such flag that browsers"),
      expect.stringContaining("useFlag('theme') returns its fallback, because the flag has another type"),
    ]);
  });

  it('forgets the values at once for somebody else, and ignores what still arrives for the one before', async () => {
    const flags = open();
    await flags.ready();
    const late = held();
    api.answer = late.answer;
    const states: unknown[] = [];
    flags.subscribe(() => states.push(flags.state.values));
    flags.identify({ user: 'ben' });
    expect(flags.get('new-checkout', false)).toBe(false);
    expect(flags.state.isReady).toBe(false);
    flags.identify({});
    late.release(0);
    await pass(0);
    expect(flags.state.values).toBeNull();
    late.release(1);
    await pass(0);
    expect(states).toEqual([null, {}]);
    // The same visitor in another object changes nothing.
    flags.identify({ user: '', attributes: {} });
    expect(api.asked).toHaveLength(3);
  });

  it('asks again when somebody comes back after a minute, and never in the background', async () => {
    const flags = open();
    await flags.ready();
    await pass(59 * SECOND);
    see('hidden');
    see('visible');
    expect(api.asked).toHaveLength(1);
    see('hidden');
    await pass(60 * 60 * SECOND);
    expect(api.asked).toHaveLength(1);
    VALUES.ann.theme = 'blue';
    see('visible');
    // Until then, the page keeps what it has.
    expect(flags.get('theme', 'plain')).toBe('dark');
    await pass(0);
    expect(flags.get('theme', 'plain')).toBe('blue');
    VALUES.ann.theme = 'dark';
  });

  it('asks once when a listener names somebody else while the values go', async () => {
    const flags = open();
    await flags.ready();
    flags.subscribe(() => flags.identify({ user: 'cleo' }));
    flags.identify({ user: 'ben' });
    await flags.ready();
    expect(api.asked.map(({ body }) => body.units.user)).toEqual(['ann', 'cleo']);
  });

  it('works for a visitor without attributes, and in a window without events', async () => {
    vi.stubGlobal('addEventListener', undefined);
    const flags = open({ attributes: null });
    await flags.ready();
    flags.close();
    expect(flags.get('theme', 'plain')).toBe('dark');
    expect(api.asked[0].body).toMatchObject({ attributes: {} });
  });

  it('loads again for somebody who has the same values', async () => {
    VALUES.twin = VALUES.ann;
    const flags = open();
    await flags.ready();
    flags.identify({ user: 'twin' });
    expect(flags.state.isReady).toBe(false);
    await flags.ready();
    expect(flags.get('theme', 'plain')).toBe('dark');
    delete VALUES.twin;
  });

  it('changes nothing when the same values come again', async () => {
    const flags = open();
    await flags.ready();
    const changed = vi.fn();
    flags.subscribe(changed);
    const before = flags.get('search', { limit: 10 });
    await pass(61 * SECOND);
    see('visible');
    await pass(0);
    expect(api.asked).toHaveLength(2);
    expect(changed).not.toHaveBeenCalled();
    expect(flags.get('search', { limit: 10 })).toBe(before);
  });

  it.each([
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the API is overloaded', () => refusal(503, 'temporarily_unavailable')],
    ['a proxy answers', () => new Response('<html>')],
    ['a proxy refuses', () => new Response('<html>', { status: 403 })],
  ])('keeps the values and tries again later when %s', async (_name, answer) => {
    const flags = open();
    await flags.ready();
    api.answer = answer;
    await pass(61 * SECOND);
    see('visible');
    await pass(0);
    expect(flags.get('new-checkout', false)).toBe(true);
    expect(api.asked).toHaveLength(2);
    for (const [seconds, requests] of [
      [5, 3],
      [30, 4],
      [120, 5],
      [120, 6],
    ]) {
      await pass(seconds * SECOND - 1);
      expect(api.asked).toHaveLength(requests - 1);
      await pass(1);
      expect(api.asked).toHaveLength(requests);
    }
    api.answer = undefined;
    window.dispatchEvent(new Event('online'));
    await pass(0);
    expect(api.asked).toHaveLength(7);
    await pass(600 * SECOND);
    expect(api.asked).toHaveLength(7);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is ready with its fallbacks when the first attempt fails or takes too long', async () => {
    api.answer = () => new Promise<Response>(() => undefined);
    api.fetch.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const flags = open();
    const ready = vi.fn();
    void flags.ready().then(ready);
    await pass(5 * SECOND - 1);
    expect(ready).not.toHaveBeenCalled();
    await pass(1);
    expect(ready).toHaveBeenCalled();
    expect(flags.get('new-checkout', false)).toBe(false);
  });

  it('waits as long as the API says, and sleeps while nobody looks', async () => {
    api.answer = () => refusal(429, 'rate_limited', { 'retry-after': '60' });
    const flags = open();
    await flags.ready();
    await pass(59 * SECOND);
    expect(api.asked).toHaveLength(1);
    see('hidden');
    await pass(300 * SECOND);
    expect(api.asked).toHaveLength(1);
    api.answer = undefined;
    see('visible');
    await pass(0);
    expect(flags.get('new-checkout', false)).toBe(true);
  });

  it('does not ask in the background when the network is back, nor after a refusal', async () => {
    api.answer = () => Promise.reject(new TypeError('Failed to fetch'));
    const flags = open();
    await flags.ready();
    see('hidden');
    window.dispatchEvent(new Event('online'));
    await pass(0);
    expect(api.asked).toHaveLength(1);
    api.answer = () => refusal(401, 'invalid_client_key');
    see('visible');
    window.dispatchEvent(new Event('online'));
    await pass(0);
    expect(api.asked).toHaveLength(2);
    window.dispatchEvent(new Event('online'));
    await pass(0);
    expect(api.asked).toHaveLength(2);
  });

  it.each([
    ['seconds', () => '60'],
    ['a date', () => new Date(Date.now() + 60 * SECOND).toUTCString()],
  ])('asks for nobody before the time that the API named as %s', async (_, retryAfter) => {
    api.answer = () => refusal(429, 'rate_limited', { 'retry-after': retryAfter() });
    const flags = open();
    await flags.ready();
    window.dispatchEvent(new Event('online'));
    flags.identify({ user: 'ben' });
    // Ben gets the fallbacks at once, and not a page that waits for a minute.
    await flags.ready();
    expect(flags.state).toEqual({ values: null, isReady: true });
    // Half as long again, as `Math.random` says.
    await pass(90 * SECOND - 1);
    expect(api.asked).toHaveLength(1);
    api.answer = undefined;
    await pass(1);
    expect(api.asked.map(({ body }) => body.units.user)).toEqual(['ann', 'ben']);
    expect(flags.get('theme', 'plain')).toBe('light');
  });

  it('does not come back together with everybody else who was refused', async () => {
    api.answer = () => refusal(429, 'rate_limited', { 'retry-after': '60' });
    for (const random of [0, 0.25, 0.75]) {
      vi.mocked(Math.random).mockReturnValue(random);
      const flags = open();
      await pass(0);
      // Neither of them brings anybody back earlier.
      window.dispatchEvent(new Event('online'));
      flags.identify({ user: 'ben' });
    }
    const requests: number[] = [];
    for (const seconds of [60, 15, 30]) {
      await pass(seconds * SECOND);
      requests.push(api.asked.length);
    }
    expect(requests).toEqual([4, 5, 6]);
  });

  it('loads for the next visitor even when a listener fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const flags = open();
    await flags.ready();
    const other = vi.fn();
    flags.subscribe(() => {
      throw new Error('a bug of the page');
    });
    flags.subscribe(other);
    flags.identify({ user: 'ben' });
    await flags.ready();
    expect(flags.get('theme', 'plain')).toBe('light');
    expect(other).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a request that is too large', async () => {
    api.answer = () => Response.json({ error: 'payload_too_large' }, { status: 413 });
    const flags = open();
    await flags.ready();
    await pass(3_600 * SECOND);
    expect(api.asked).toHaveLength(1);
    expect(warn.mock.calls.flat()).toEqual([expect.stringContaining('did not accept the user')]);
  });

  it.each(['invalid_client_key', 'access_not_granted', 'invalid_request'])(
    'drops the values after %s, says why once, and does not ask again by itself',
    async (code) => {
      const flags = open();
      await flags.ready();
      api.answer = () => refusal(403, code);
      await pass(61 * SECOND);
      see('visible');
      await pass(3_600 * SECOND);
      expect(flags.get('new-checkout', false)).toBe(false);
      expect(flags.state).toEqual({ values: null, isReady: true });
      expect(api.asked).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      see('visible');
      await pass(0);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  );

  it('does not let anybody wait for a client that was closed', async () => {
    api.answer = held().answer;
    const flags = open();
    const ready = flags.ready();
    flags.close();
    await ready;
    await flags.ready();
    expect(flags.get('new-checkout', false)).toBe(false);
  });

  it('does nothing after it was closed', async () => {
    const flags = open();
    await flags.ready();
    flags.close();
    flags.close();
    const changed = vi.fn();
    flags.subscribe(changed);
    flags.identify({ user: 'ben' });
    await pass(120 * SECOND);
    see('visible');
    expect(api.asked).toHaveLength(1);
    expect(changed).not.toHaveBeenCalled();
    expect(flags.get('theme', 'plain')).toBe('dark');
  });
});

describe('FlagsProvider with a user', () => {
  let root: Root;
  let container: HTMLElement;
  const seen: string[] = [];
  const Page = () => {
    const shown = `${String(react.useFlag('new-checkout', false))} ${String(react.useFlagsReady())}`;
    seen.push(shown);
    return shown;
  };
  const show = (props: ReactEntry.FlagsProviderProps, wrap = (node: ReactNode) => node) =>
    act(async () => root.render(wrap(createElement(react.FlagsProvider, props, createElement(Page)))));

  beforeEach(() => {
    seen.length = 0;
    container = document.createElement('div');
    root = createRoot(container);
    opened.push({ close: () => act(() => root.unmount()) });
  });

  it('loads the values without anything else to set up', async () => {
    const late = held();
    api.answer = late.answer;
    await show({ clientKey: KEY, user: 'ann' });
    expect(container.textContent).toBe('false false');
    await act(async () => late.release(0));
    expect(container.textContent).toBe('true true');
    expect(api.asked).toHaveLength(1);
  });

  it('takes the key that the build on Gigadrive Network sets', async () => {
    vi.stubEnv('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', 'gdnet_pub_build');
    await show({ user: 'ann' });
    expect(api.asked[0].body.clientKey).toBe('gdnet_pub_build');
    await show({ user: 'ann', clientKey: KEY });
    expect(api.asked[1].body.clientKey).toBe(KEY);
  });

  it('has its fallbacks and says so once without a key', async () => {
    await show({ user: 'ann' });
    expect(container.textContent).toBe('false true');
    expect(api.asked).toEqual([]);
    expect(warn.mock.calls.flat()).toEqual([expect.stringContaining('FlagsProvider has no clientKey')]);
  });

  it('never shows the values of somebody who signed out', async () => {
    await show({ clientKey: KEY, user: 'ann' });
    expect(container.textContent).toBe('true true');
    seen.length = 0;
    const late = held();
    api.answer = late.answer;
    await show({ clientKey: KEY, user: null });
    expect(new Set(seen)).toEqual(new Set(['false false']));
    await act(async () => late.release(0));
    expect(container.textContent).toBe('false true');
  });

  it('waits for the values of a server that are not there yet, without a request or a new page', async () => {
    vi.stubEnv('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', KEY);
    const mounted = vi.fn();
    const Child = () => {
      useEffect(mounted, []);
      return createElement(Page);
    };
    const render = (values?: Record<string, boolean>) =>
      act(async () =>
        root.render(
          createElement(react.FlagsProvider, { values } as ReactEntry.ServerFlagsProviderProps, createElement(Child))
        )
      );
    await render();
    expect(container.textContent).toBe('false true');
    await render({ 'new-checkout': true });
    expect(container.textContent).toBe('true true');
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(api.asked).toEqual([]);
  });

  it('asks when there is a client key, whatever else is undefined', async () => {
    await show({ clientKey: KEY, user: 'ann', values: undefined });
    expect(container.textContent).toBe('true true');
  });

  it('takes over the page that a server rendered', async () => {
    const page = createElement(react.FlagsProvider, { clientKey: KEY, user: 'ann' }, createElement(Page));
    const problem = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rendered = document.createElement('div');
    rendered.innerHTML = renderToString(page);
    let hydrated: Root | undefined;
    await act(async () => {
      hydrated = hydrateRoot(rendered, page);
    });
    expect(rendered.textContent).toBe('true true');
    expect(problem).not.toHaveBeenCalled();
    act(() => hydrated?.unmount());
  });

  it.each([
    ['the server', KEY, ''],
    ['the browser', '', KEY],
  ])('takes over the page when only %s has the key of the build', async (_, onServer, inBrowser) => {
    const page = createElement(react.FlagsProvider, { user: 'ann' }, createElement('p', null, createElement(Page)));
    const problems: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => void problems.push(args));
    const rendered = document.createElement('div');
    vi.stubEnv('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', onServer);
    rendered.innerHTML = renderToString(page);
    const text = rendered.querySelector('p');
    vi.stubEnv('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', inBrowser);
    let hydrated: Root | undefined;
    await act(async () => {
      hydrated = hydrateRoot(rendered, page, { onRecoverableError: (error) => problems.push(error) });
    });
    expect(rendered.querySelector('p')).toBe(text);
    expect(text?.textContent).toBe(inBrowser ? 'true true' : 'false true');
    expect(problems).toEqual([]);
    act(() => hydrated?.unmount());
  });

  it.each<[string, () => ReactEntry.FlagsProviderProps]>([
    ['the browser asked for', () => ({ clientKey: KEY, user: 'ann' })],
    ['a server passes later', () => ({ values: Promise.resolve({ 'new-checkout': true }) })],
  ])('keeps the parts of the page that are still loading their code when values arrive that %s', async (_, props) => {
    const given = props();
    const problems: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => void problems.push(args));
    const Plain = () => createElement('input');
    const Flagged = () => createElement('p', null, createElement(Page));
    const pageWith = (...parts: ComponentType[]) =>
      createElement(
        react.FlagsProvider,
        given,
        parts.map((Part, index) => createElement(Suspense, { key: index, fallback: 'loading' }, createElement(Part)))
      );
    const rendered = document.createElement('div');
    rendered.innerHTML = renderToString(pageWith(Plain, Flagged));
    const [input, text] = [rendered.querySelector('input'), rendered.querySelector('p')];
    const code = Promise.withResolvers<undefined>();
    const later = (Part: ComponentType) => lazy(async () => (await code.promise, { default: Part }));
    let hydrated: Root | undefined;
    await act(async () => {
      hydrated = hydrateRoot(rendered, pageWith(later(Plain), later(Flagged)), {
        onRecoverableError: (error) => problems.push(error),
      });
    });
    await pass(SECOND);
    expect(text?.textContent).toBe('false false');
    expect(rendered.querySelector('input')).toBe(input);
    await act(async () => code.resolve(undefined));
    expect(rendered.querySelector('p')).toBe(text);
    expect(text?.textContent).toBe('true true');
    expect(rendered.querySelector('input')).toBe(input);
    expect(problems).toEqual([]);
    act(() => hydrated?.unmount());
  });

  it('asks for a visitor even if somebody passes on empty values', async () => {
    vi.stubEnv('NEXT_PUBLIC_GIGADRIVE_FLAGS_KEY', KEY);
    await show({ user: 'ann', values: undefined });
    expect(container.textContent).toBe('true true');
  });

  it('does not ask again for a render with the same visitor', async () => {
    let render: () => void = () => undefined;
    const App = () => {
      const [, count] = useState(0);
      render = () => count((n) => n + 1);
      const props = { clientKey: KEY, user: 'ann', attributes: { plan: 'pro' } };
      return createElement(react.FlagsProvider, props, createElement(Page));
    };
    await act(async () => root.render(createElement(App)));
    await act(async () => render());
    await act(async () => render());
    expect(api.asked).toHaveLength(1);
  });

  it('works in strict mode and stops when it is gone', async () => {
    await show({ clientKey: KEY, user: 'ann' }, (node) => createElement(StrictMode, null, node));
    expect(container.textContent).toBe('true true');
    const before = api.asked.length;
    await act(async () => root.render(null));
    await pass(120 * SECOND);
    see('visible');
    expect(api.asked).toHaveLength(before);
  });

  it('makes no request while a server renders', () => {
    const html = renderToString(
      createElement(react.FlagsProvider, { clientKey: KEY, user: 'ann' }, createElement(Page))
    );
    expect(html).toBe('false false');
    expect(api.fetch).not.toHaveBeenCalled();
  });
});
