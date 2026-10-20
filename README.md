# Tabisch Termix registry

One [Termix](https://github.com/Termix-SSH/Termix) custom plugin registry for all of Tabisch's plugins:

| Plugin           | Repository                                                                            |
| ---------------- | ------------------------------------------------------------------------------------- |
| NetBox Sync      | [Tabisch/termix-netbox-import](https://github.com/Tabisch/termix-netbox-import)       |
| Dashlane Secrets | [Tabisch/termix-dashlane-secrets](https://github.com/Tabisch/termix-dashlane-secrets) |
| KeePass Secrets  | [Tabisch/termix-keepass-secrets](https://github.com/Tabisch/termix-keepass-secrets)   |

## Install

In Termix, go to Plugins, Registries, Add registry and enter:

```
https://raw.githubusercontent.com/Tabisch/termix-registry/registry/index.json
```

Check that the key id Termix shows matches the one in the summary of the latest
[Registry run](../../actions/workflows/registry.yml). Then install and update the plugins from Browse.

## How it works

`.github/workflows/registry.yml` runs `scripts/build-registry.mjs`. The script reads every release of every repo in
`repositories.json`, signs each `.tmxplug` with the `TERMIX_PLUGIN_SIGNING_KEY` secret, and writes `index.json` to the
`registry` branch. The index's public key comes from that same secret. The plugin repos keep releasing as before. Their
own `.sig` files are not used, so they don't need this key.

The workflow runs every hour, when `repositories.json` or the script changes, and on demand. A plugin repo can also
start it right after a release with a `repository_dispatch` of type `plugin-released`:

```yaml
- run: gh api repos/Tabisch/termix-registry/dispatches -f event_type=plugin-released
  env:
    GH_TOKEN: ${{ secrets.REGISTRY_DISPATCH_TOKEN }} # fine-grained PAT, Contents: write on this repo
```

GitHub turns scheduled workflows off after 60 days without activity in a repo. If the index stops updating, turn the
Registry workflow back on under Actions.

## Add a plugin

Add its `owner/repo` to `repositories.json`. Each repo must publish one plugin id, and its releases need a
`<id>-<version>.tmxplug` asset and a `manifest.json` at the release tag. Releases without a `.tmxplug` and drafts are
skipped. Betas are listed only when they are newer than the newest stable release.

## Signing key

Never change `TERMIX_PLUGIN_SIGNING_KEY`. Termix pins the registry's key when an admin adds it, so a new key breaks
updates for every install. A key is made with `termix-plugin keygen` from `@termix-ssh/plugin-sdk`.

## Develop

```bash
npm install
npm test
npm run format
TERMIX_PLUGIN_SIGNING_KEY=... node scripts/build-registry.mjs index.json   # build the index locally
```

## Moving from the per-plugin registries

NetBox Sync and Dashlane Secrets used to have their own registry on their own `registry` branch, each signed with its
own key. Those registries keep updating until they are switched off. To move a Termix server over:

1. Add this registry.
2. Check that the plugins show up from it and that updates are offered.
3. Remove the old per-plugin registries.

Once every server has moved, delete `.github/workflows/registry.yml` and the `registry` branch in the plugin repos.

## License

[Apache-2.0](LICENSE)
