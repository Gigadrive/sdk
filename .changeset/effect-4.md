---
'@gigadrive/network-config': major
'gigadrive': minor
---

Move to Effect 4.

`@gigadrive/network-config` now has a peer dependency on `effect@^4.2.0` and no longer depends on `@effect/platform`. Programs that use its Effect APIs must run on Effect 4:

- `FileSystem` and `Path` come from `effect`. Provide them with `NodeServices.layer` from `@effect/platform-node@^4`.
- `ConfigModuleLoader`, `RawConfigReader`, `SchemaValidator`, `V4ConfigParser` and `VercelBuildOutputParser` are `Context.Service` classes. Their `Default` layers (and `RawConfigReader.DefaultWithoutDependencies`) and `NetworkConfigLive` keep their names. The static accessors are gone: write `V4ConfigParser.use((parser) => parser.parse(config, folder))` instead of `V4ConfigParser.parse(config, folder)`.
- The exported schemas are Effect 4 schemas. Struct and record fields that were mutable stay mutable.
- Manifest parsers keep keys they do not declare, as before.

The `gigadrive` CLI runs on Effect 4's built-in CLI module. Commands, flags, aliases and defaults are unchanged. What you may notice:

- Help output uses the Effect 4 layout: a command's help lists its subcommands by name and description.
- Parse errors are worded differently and end with a `--help` hint. An unknown subcommand suggests the closest match.
- `-v` at the top level prints the version, and every boolean flag also accepts `--no-<flag>`.
- `gigadrive logout` and `gigadrive login` no longer fail when there is no stored login to remove.
