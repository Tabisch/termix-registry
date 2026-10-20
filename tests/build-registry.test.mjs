import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildIndex,
  compareVersions,
  keyId,
  publicKeyFromPrivate,
  readRepositories,
  verify,
} from "../scripts/build-registry.mjs";

const signingKey = crypto
  .generateKeyPairSync("ed25519")
  .privateKey.export({ format: "der", type: "pkcs8" })
  .toString("base64");
const now = new Date("2026-10-20T00:00:00Z");

function manifest(id, version, extra = {}) {
  return {
    id,
    name: `Plugin ${id}`,
    version,
    description: `Does ${id}`,
    author: { name: "Tabisch" },
    category: "integration",
    repository: `https://github.com/Tabisch/${id}`,
    icon: "Plug",
    engine: { api: "^1.3" },
    capabilities: ["net:fetch", "net:fetch"],
    ...extra,
  };
}

/** A fake GitHub repo: tag -> { manifest, bytes, prerelease, draft, sig }. */
function source(repository, tags) {
  const files = new Map();
  const releases = Object.entries(tags).map(([tag, t]) => {
    const id = t.manifest.id;
    const version = tag.replace(/^v/, "");
    const url = `https://github.com/${repository}/releases/download/${tag}/${id}-${version}.tmxplug`;
    files.set(url, Buffer.from(t.bytes ?? `${id}@${version}`));
    return {
      tag_name: tag,
      draft: !!t.draft,
      prerelease: !!t.prerelease,
      html_url: `https://github.com/${repository}/releases/tag/${tag}`,
      body: t.body,
      published_at: "2026-10-01T00:00:00Z",
      assets: t.noPlug
        ? []
        : [
            { name: `${id}-${version}.tmxplug`, browser_download_url: url },
            {
              name: `${id}-${version}.tmxplug.sig`,
              browser_download_url: `${url}.sig`,
            },
          ],
    };
  });
  return {
    repository,
    releases,
    download: async (url) => {
      if (!files.has(url)) throw new Error(`unexpected download ${url}`);
      return files.get(url);
    },
    readManifest: async (tag) => tags[tag].manifest,
  };
}

test("lists every repo's plugin in one index signed with the hub key", async () => {
  const index = await buildIndex({
    signingKey,
    now,
    log: () => {},
    sources: [
      source("Tabisch/a", {
        "v1.0.0": { manifest: manifest("a", "1.0.0") },
        "v1.1.0": { manifest: manifest("a", "1.1.0", { name: "A new" }) },
      }),
      source("Tabisch/b", { "v2.0.0": { manifest: manifest("b", "2.0.0") } }),
    ],
  });

  assert.equal(index.registry, "tabisch");
  assert.equal(index.apiVersion, 1);
  assert.equal(index.updatedAt, now.toISOString());
  assert.equal(index.publicKey, publicKeyFromPrivate(signingKey));
  assert.deepEqual(
    index.plugins.map((p) => p.id),
    ["a", "b"],
  );

  const [a, b] = index.plugins;
  assert.equal(a.name, "A new", "metadata comes from the newest release");
  assert.equal(a.author, "Tabisch");
  assert.deepEqual(
    a.versions.map((v) => v.version),
    ["1.1.0", "1.0.0"],
  );
  assert.equal(b.versions[0].api, "1");
  assert.deepEqual(b.versions[0].capabilities, ["net:fetch"]);

  for (const plugin of index.plugins) {
    for (const v of plugin.versions) {
      const bytes = Buffer.from(`${plugin.id}@${v.version}`);
      assert.ok(verify(bytes, v.signature, index.publicKey));
      assert.equal(
        v.sha256,
        crypto.createHash("sha256").update(bytes).digest("hex"),
      );
      assert.equal(v.size, bytes.length);
    }
  }
});

test("gives the same index for the same releases", async () => {
  const build = () =>
    buildIndex({
      signingKey,
      now,
      log: () => {},
      sources: [
        source("Tabisch/a", { "v1.0.0": { manifest: manifest("a", "1.0.0") } }),
      ],
    });
  assert.deepEqual(await build(), await build());
});

test("skips drafts, releases without a .tmxplug and repos with no release", async () => {
  const lines = [];
  const index = await buildIndex({
    signingKey,
    now,
    log: (line) => lines.push(line),
    sources: [
      source("Tabisch/a", {
        "v1.0.0": { manifest: manifest("a", "1.0.0") },
        "v1.1.0": { manifest: manifest("a", "1.1.0"), draft: true },
        "v1.2.0": { manifest: manifest("a", "1.2.0"), noPlug: true },
      }),
      { ...source("Tabisch/empty", {}), releases: [] },
    ],
  });
  assert.deepEqual(
    index.plugins.map((p) => [p.id, p.versions.map((v) => v.version)]),
    [["a", ["1.0.0"]]],
  );
  assert.ok(lines.includes("skip Tabisch/a v1.2.0: no .tmxplug"));
  assert.ok(lines.includes("skip Tabisch/empty: no release with a .tmxplug"));
});

test("keeps only betas newer than the newest stable release", async () => {
  const index = await buildIndex({
    signingKey,
    now,
    log: () => {},
    sources: [
      source("Tabisch/a", {
        "v1.0.0-beta.1": { manifest: manifest("a", "1.0.0-beta.1") },
        "v1.0.0": { manifest: manifest("a", "1.0.0") },
        "v1.1.0-beta.2": {
          manifest: manifest("a", "1.1.0-beta.2"),
          prerelease: true,
        },
      }),
    ],
  });
  const [a] = index.plugins;
  assert.deepEqual(
    a.versions.map((v) => v.version),
    ["1.0.0"],
  );
  assert.deepEqual(
    a.prereleases.map((v) => v.version),
    ["1.1.0-beta.2"],
  );
});

test("refuses two repos publishing the same plugin id", async () => {
  await assert.rejects(
    buildIndex({
      signingKey,
      now,
      log: () => {},
      sources: [
        source("Tabisch/a", { "v1.0.0": { manifest: manifest("x", "1.0.0") } }),
        source("Tabisch/b", { "v1.0.0": { manifest: manifest("x", "1.0.0") } }),
      ],
    }),
    /both publish the plugin id x/,
  );
});

test("refuses to build without a signing key", async () => {
  await assert.rejects(
    buildIndex({ signingKey: "", sources: [], log: () => {} }),
    /TERMIX_PLUGIN_SIGNING_KEY is not set/,
  );
});

test("orders versions like semver", () => {
  const sorted = ["1.0.0", "1.10.0", "1.2.0", "1.2.0-beta.2", "1.2.0-beta.10"]
    .sort(compareVersions)
    .reverse();
  assert.deepEqual(sorted, [
    "1.10.0",
    "1.2.0",
    "1.2.0-beta.10",
    "1.2.0-beta.2",
    "1.0.0",
  ]);
});

test("key id is the first 16 hex digits of the key's sha256", () => {
  const publicKey = publicKeyFromPrivate(signingKey);
  assert.match(keyId(publicKey), /^[0-9a-f]{16}$/);
});

test("reads and checks the repository list", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "registry-"));
  const good = path.join(dir, "good.json");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(good, '["Tabisch/a", "Tabisch/b"]');
  fs.writeFileSync(bad, '["not-a-repo"]');
  assert.deepEqual(readRepositories(good), ["Tabisch/a", "Tabisch/b"]);
  assert.throws(() => readRepositories(bad), /owner\/repo/);
  assert.deepEqual(
    readRepositories(path.join(import.meta.dirname, "..", "repositories.json"))
      .length,
    3,
  );
});
