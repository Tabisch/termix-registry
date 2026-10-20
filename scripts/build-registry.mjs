#!/usr/bin/env node
// Builds one Termix custom registry index (index.json) from the GitHub
// releases of every plugin repo in repositories.json, so admins add a single
// registry and install and update all of the plugins from the Plugins tab.
//
// Every listed version is a release with a <id>-<version>.tmxplug. This hub
// signs each one with TERMIX_PLUGIN_SIGNING_KEY and puts the signature in the
// index, and the index's publicKey is derived from that same key. The plugin
// repos' own .sig files (signed with their own keys) are not used, so the
// plugin repos and this one never need to share a key. Signing is
// deterministic (Ed25519), so an unchanged release gives an unchanged index.
//
// Usage: node scripts/build-registry.mjs <out-file> [--repos <file>]
// Env: TERMIX_PLUGIN_SIGNING_KEY, GH_TOKEN (optional, raises the rate limit)

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const REGISTRY_ID = "tabisch";
export const REGISTRY_NAME = "Tabisch";

// DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** A base64 PKCS8 DER (what keygen writes) or PEM Ed25519 private key. */
function loadPrivateKey(value) {
  const trimmed = (value ?? "").trim();
  if (!trimmed) throw new Error("TERMIX_PLUGIN_SIGNING_KEY is not set");
  const privateKey = trimmed.startsWith("-----BEGIN")
    ? crypto.createPrivateKey(trimmed)
    : crypto.createPrivateKey({
        key: Buffer.from(trimmed, "base64"),
        format: "der",
        type: "pkcs8",
      });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("The signing key must be an Ed25519 key");
  }
  return privateKey;
}

/** The raw base64 public key of a base64 PKCS8 DER or PEM private key. */
export function publicKeyFromPrivate(value) {
  const der = crypto
    .createPublicKey(loadPrivateKey(value))
    .export({ format: "der", type: "spki" });
  return der.subarray(SPKI_PREFIX.length).toString("base64");
}

export function keyId(publicKey) {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(publicKey, "base64"))
    .digest("hex")
    .slice(0, 16);
}

/** Ed25519 over the raw sha256 of the file, base64, like termix-plugin sign. */
function sign(buffer, privateKey) {
  const digest = crypto.createHash("sha256").update(buffer).digest();
  return crypto.sign(null, digest, privateKey).toString("base64");
}

export function verify(buffer, signature, publicKey) {
  const digest = crypto.createHash("sha256").update(buffer).digest();
  const key = crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey, "base64")]),
    format: "der",
    type: "spki",
  });
  try {
    return crypto.verify(null, digest, key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/** "^1.2" or ">=1.0.0" to "1". */
export function apiMajor(range) {
  const match = /(\d+)/.exec(String(range ?? ""));
  return match ? match[1] : "1";
}

export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split("-", 2);
    return { nums: core.split(".").map(Number), pre: pre ?? null };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  const xs = x.pre.split(".");
  const ys = y.pre.split(".");
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    if (xs[i] === undefined) return -1;
    if (ys[i] === undefined) return 1;
    const xn = Number(xs[i]);
    const yn = Number(ys[i]);
    if (!Number.isNaN(xn) && !Number.isNaN(yn) && xn !== yn) return xn - yn;
    if (xs[i] !== ys[i]) return xs[i] < ys[i] ? -1 : 1;
  }
  return 0;
}

/**
 * The index entry for the plugin in one repo, or null when it has no release.
 *
 * releases: GitHub release objects. download(url) gives a Buffer;
 * readManifest(tag) gives the manifest.json at that tag. Both are injected
 * so the logic can run without GitHub.
 */
export async function buildPlugin({
  repository,
  releases,
  download,
  readManifest,
  privateKey,
  log = console.log,
  now = new Date(),
}) {
  const entries = [];

  for (const release of releases) {
    if (release.draft) continue;
    const tag = release.tag_name;
    const version = String(tag).replace(/^v/, "");
    const plug = release.assets.find((a) => a.name.endsWith(".tmxplug"));
    if (!plug) {
      log(`skip ${repository} ${tag}: no .tmxplug`);
      continue;
    }
    const buffer = await download(plug.browser_download_url);
    const manifest = await readManifest(tag);
    entries.push({
      manifest,
      prerelease: !!release.prerelease || version.includes("-"),
      version: {
        version,
        api: apiMajor(manifest.engine?.api),
        url: plug.browser_download_url,
        sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
        signature: sign(buffer, privateKey),
        size: buffer.length,
        capabilities: [...new Set(manifest.capabilities ?? [])],
        ...(manifest.dependencies && Object.keys(manifest.dependencies).length
          ? { dependencies: manifest.dependencies }
          : {}),
        releaseNotesUrl: release.html_url,
        ...(release.body
          ? { notes: String(release.body).slice(0, 20000) }
          : {}),
        publishedAt: new Date(
          release.published_at ?? release.created_at ?? now,
        ).toISOString(),
      },
    });
    log(`list ${repository} ${tag}`);
  }

  if (!entries.length) {
    log(`skip ${repository}: no release with a .tmxplug`);
    return null;
  }

  entries.sort((a, b) => compareVersions(b.version.version, a.version.version));
  const stable = entries.filter((e) => !e.prerelease);
  const newestStable = stable[0]?.version.version;
  const betas = entries.filter(
    (e) =>
      e.prerelease &&
      (!newestStable || compareVersions(e.version.version, newestStable) > 0),
  );

  const latest = entries[0].manifest;
  const author =
    typeof latest.author === "string" ? latest.author : latest.author?.name;
  return {
    id: latest.id,
    name: latest.name,
    description: String(latest.description ?? "").slice(0, 500),
    author: author || repository.split("/")[0],
    category: latest.category,
    repository: latest.repository || `https://github.com/${repository}`,
    icon: latest.icon,
    ...(latest.video ? { video: latest.video } : {}),
    ...(latest.features?.length
      ? { features: latest.features.slice(0, 20) }
      : {}),
    ...(latest.docs ? { docs: latest.docs } : {}),
    versions: stable.map((e) => e.version),
    ...(betas.length ? { prereleases: betas.map((e) => e.version) } : {}),
  };
}

/**
 * The registry index for every repo.
 *
 * sources: one { repository, releases, download, readManifest } per repo, in
 * the order the plugins should be listed.
 */
export async function buildIndex({
  sources,
  signingKey,
  log = console.log,
  now = new Date(),
}) {
  const privateKey = loadPrivateKey(signingKey);
  const plugins = [];
  const seen = new Map();
  for (const source of sources) {
    const plugin = await buildPlugin({ ...source, privateKey, log, now });
    if (!plugin) continue;
    if (seen.has(plugin.id)) {
      throw new Error(
        `${source.repository} and ${seen.get(plugin.id)} both publish the plugin id ${plugin.id}`,
      );
    }
    seen.set(plugin.id, source.repository);
    plugins.push(plugin);
  }
  return {
    $schema:
      "https://raw.githubusercontent.com/Termix-SSH/Termix-Registry/main/registry-index-schema.json",
    registry: REGISTRY_ID,
    name: REGISTRY_NAME,
    apiVersion: 1,
    publicKey: publicKeyFromPrivate(signingKey),
    updatedAt: now.toISOString(),
    plugins,
  };
}

/** The repos to list: an array of "owner/repo" strings. */
export function readRepositories(file) {
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    !Array.isArray(list) ||
    !list.every((r) => typeof r === "string" && /^[^/\s]+\/[^/\s]+$/.test(r))
  ) {
    throw new Error(`${file} must be a JSON array of "owner/repo" strings`);
  }
  return list;
}

async function main() {
  const args = process.argv.slice(2);
  const reposFlag = args.indexOf("--repos");
  const reposFile =
    reposFlag >= 0
      ? args[reposFlag + 1]
      : path.join(import.meta.dirname, "..", "repositories.json");
  const out = args.find(
    (arg, i) => !arg.startsWith("--") && (reposFlag < 0 || i !== reposFlag + 1),
  );
  if (!out) throw new Error("Pass the file to write, like index.json");

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "termix-registry-builder",
    ...(process.env.GH_TOKEN
      ? { Authorization: `Bearer ${process.env.GH_TOKEN}` }
      : {}),
  };
  const get = async (url, extra = {}) => {
    const response = await fetch(url, { headers: { ...headers, ...extra } });
    if (!response.ok) throw new Error(`${response.status} for ${url}`);
    return response;
  };
  const download = async (url) =>
    Buffer.from(
      await (
        await get(url, { Accept: "application/octet-stream" })
      ).arrayBuffer(),
    );

  const sources = [];
  for (const repository of readRepositories(reposFile)) {
    const releases = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await (
        await get(
          `https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`,
        )
      ).json();
      releases.push(...batch);
      if (batch.length < 100) break;
    }
    sources.push({
      repository,
      releases,
      download,
      readManifest: async (tag) =>
        JSON.parse(
          Buffer.from(
            (
              await (
                await get(
                  `https://api.github.com/repos/${repository}/contents/manifest.json?ref=${encodeURIComponent(tag)}`,
                )
              ).json()
            ).content,
            "base64",
          ).toString("utf8"),
        ),
    });
  }

  const index = await buildIndex({
    sources,
    signingKey: process.env.TERMIX_PLUGIN_SIGNING_KEY,
  });

  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(index, null, 2)}\n`);
  const summary = index.plugins
    .map(
      (p) =>
        `${p.id} ${p.versions.length + (p.prereleases?.length ?? 0)} version(s)`,
    )
    .join(", ");
  console.log(
    `wrote ${out}: ${summary || "no plugins"}, key id ${keyId(index.publicKey)}`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
