# Plugin layout

Each `plugins/<name>/` directory is a package with its own `package.json`,
`README.md`, `CHANGELOG.md` and `LICENSE`.

- `src/*.ts` contains public entry points only. Re-export from `./lib/` without
  imports, declarations, initialization or other executable code.
- `src/lib/*.ts` contains all implementations, internal helpers and types.
  Import sibling modules directly here.
- Keep each plugin’s unit tests, Tear models, fixtures and live checks in
  its own `tests/` directory. Reserve the repository’s `tests/` for checks
  that apply across packages.
- Use `*.test.ts` for unit tests. Extend `../../tsconfig.base.json` from
  the package. Keep source imports inside `src/` and avoid dependencies
  on sibling plugins, including in tests.
- Point `package.json` exports at the public entry points. For a Rune GUI,
  export `src/plugin.toml` as `./gui-experimental` and set its entry to `gui.ts`.
- Include the public entries, implementations and any GUI manifest in release
  archives. Keep repository tests and development configs out of the archive.

For example, `src/server.ts` contains `export { default } from "./lib/server.ts";`.
