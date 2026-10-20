# AGENTS.md

This repo is a [Termix](https://github.com/Termix-SSH/Termix) custom plugin registry for the plugins in
`repositories.json`. It holds no plugin code. These notes are for AI coding tools.

## Commands

```bash
npm test             # run the tests (node:test)
npm run format       # format with Prettier
node scripts/build-registry.mjs <out> [--repos <file>]   # build the index (needs TERMIX_PLUGIN_SIGNING_KEY)
```

## Done means

- `npm test` and `npm run format:check` pass
- README.md and the section below still match what the registry does

## About this registry

- `.github/workflows/registry.yml` runs `scripts/build-registry.mjs` hourly, on pushes that change the list or the
  script, on demand and on a `plugin-released` `repository_dispatch`. It writes `index.json` to the `registry` branch
  and commits only when something other than `updatedAt` changed.
- The hub signs every `.tmxplug` itself with `TERMIX_PLUGIN_SIGNING_KEY` and derives the index's `publicKey` from it.
  The plugin repos' `.sig` files are ignored, because each plugin repo has its own key. Ed25519 is deterministic, so
  re-signing an unchanged release gives the same index. Changing the secret breaks every install.
- One entry per repo. Metadata comes from `manifest.json` at the newest release's tag. Two repos with the same plugin
  id fail the build, so neither one silently shadows the other.
- A repo with no release with a `.tmxplug` is skipped, not an error. Termix-keepass-secrets had no releases when this
  repo was set up.
- The output must match
  https://raw.githubusercontent.com/Termix-SSH/Termix-Registry/main/registry-index-schema.json
  (`additionalProperties: false`, so don't add fields it doesn't list).
- `buildIndex`/`buildPlugin` take `download` and `readManifest` as functions so the tests run without GitHub.
- The script started as a copy of Tabisch/termix-netbox-import's `scripts/build-registry.mjs`, which listed one plugin
  and checked the plugin repo's `.sig` files.
- Node's `fetch` ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set. Behind a proxy, set it for local runs.
