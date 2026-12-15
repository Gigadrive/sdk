---
'@gigadrive/network-config': minor
---

The Astro preset now follows the build output instead of always expecting a server build:

- A static build (Astro's default `output: 'static'`, no `dist/server/entry.mjs`) deploys `dist` as static assets with no function. Each `about/index.html` answers `/about` and `/about/`, and a page built with `build.format: 'file'` (`about.html`) answers `/about`. Before, the deployment failed with `Entrypoint "dist/server/entry.mjs" does not exist`. Before the build, a project without `@astrojs/node` is planned as static. A `dist` that holds other server output (`dist/server` with a renamed `build.serverEntry`, a server directory renamed by `build.server`, any server `.mjs` module, or `dist/_worker.js`) is never published as a static site.
- A server build with prerendered pages (`@astrojs/node` with `output: 'server'`, or `output: 'static'` with pages that set `prerender = false`) publishes each prerendered page at the URL Astro links to (`/`, `/about/` for `about/index.html`, `/about` for `about.html` in a `build.format: 'file'` build), ahead of the catch-all function route. An `.html` file built by an endpoint (`legacy.html.ts`), and in a directory-format build any `.html` file that is not an index, keeps its literal path. The format is told from the output, not from `astro.config.*`, so a `build.format: 'preserve'` site with nested index pages keeps the `.html` URL for its other pages. Before, every prerendered page except exact file paths answered 404. The prerendered HTML is also packaged with the function, so the `@astrojs/node` server answers the other spelling of a page and applies the site's `trailingSlash` redirects.

`postProcessConfig` and `parseConfig` take a new `{ buildPending: true }` option for a source checkout whose build has not run yet: a config with build commands that resolves to nothing deployable then warns instead of failing, because the build will produce its output.
