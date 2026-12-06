---
'@gigadrive/network-config': major
'gigadrive': minor
---

Move to Effect 4.

`@gigadrive/network-config` now has a peer dependency on `effect@^4.2.0` and no longer depends on `@effect/platform`. The package root and the `nextjs-adapter` entry load `effect` when they are imported, so every consumer of them, including Next.js builds that use the adapter, needs Effect 4 installed. Effect 4 ships only ES modules, so the CommonJS builds rely on `require()` of ES modules and need Node.js `^20.19.0 || >=22.12.0`. Programs that use its Effect APIs must run on Effect 4:

- `FileSystem` and `Path` come from `effect`. Provide them with `NodeServices.layer` from `@effect/platform-node@^4`.
- `ConfigModuleLoader`, `RawConfigReader`, `SchemaValidator`, `V4ConfigParser` and `VercelBuildOutputParser` are `Context.Service` classes. Their `Default` layers (and `RawConfigReader.DefaultWithoutDependencies`) and `NetworkConfigLive` keep their names. The static accessors are gone: write `V4ConfigParser.use((parser) => parser.parse(config, folder))` instead of `V4ConfigParser.parse(config, folder)`.
- The exported schemas are Effect 4 schemas. Struct and record fields that were mutable stay mutable.
- Manifest parsers keep keys they do not declare, as before.

The `gigadrive` CLI runs on Effect 4's built-in CLI module. Commands, flags, aliases and defaults are unchanged. What you may notice:

- Help output uses the Effect 4 layout: a command's help lists its subcommands by name and description.
- Parse errors are worded differently and end with a `--help` hint. An unknown subcommand suggests the closest match.
- `-v` at the top level prints the version, and every boolean flag also accepts `--no-<flag>`.
- An environment variable set to an empty string, such as `GIGADRIVE_API_BASE_URL=`, now counts as unset, so the default applies.
- The CLI needs Node.js 22.19 or later.
