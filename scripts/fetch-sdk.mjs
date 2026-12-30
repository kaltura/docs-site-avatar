#!/usr/bin/env node
/**
 * Vendors @kaltura/intelligent-agents from jsDelivr's GitHub CDN into vendor/sdk
 * at a pinned tag — the same CDN + pinning scheme the docs site's browser-side
 * src/assets/nova/sdk.js already uses (SDK_TAG / cdn.jsdelivr.net/gh/kaltura/intelligent-agents-sdk).
 * This repo has no local sibling checkout of the SDK, so this is how it gets one.
 *
 * The default tag is checked against DEFAULT_SHA256 before anything is written.
 * Any other tag is refused in CI. Locally it prints its digest, which is the new
 * DEFAULT_SHA256 when you bump DEFAULT_TAG.
 *
 * Usage: node scripts/fetch-sdk.mjs [--tag vX.Y.Z] [--force]
 * Env:   SDK_TAG (used when --tag is omitted), CI
 */
import { createHash } from 'node:crypto';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'kaltura/intelligent-agents-sdk';
const SRC_SUBTREE = 'src';
// SDK version pin -- keep in sync with: intelligent-agents-sdk-site/src/assets/nova/sdk.js
// (SDK_TAG constant) and intelligent-agents-sdk-site/src/index.md (quick-start jsDelivr pin).
// server/provision.mjs reads the tag this script stamps into vendor/sdk/.sdk-tag.
const DEFAULT_TAG = 'v1.43.0';
// SHA-256 over the tag's src/ tree (see treeDigest). Change it together with DEFAULT_TAG.
const DEFAULT_SHA256 = 'e335adf01fb6c1f4dd7456cf92b871ced76531e6e9177b06616de54bcdcfffd7';
const DEST_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'sdk');

function parseArgs(argv, env) {
  const eqFlag = argv.find((a) => a.startsWith('--tag='));
  const idx = argv.indexOf('--tag');
  const flagValue = eqFlag ? eqFlag.slice('--tag='.length) : (idx >= 0 ? argv[idx + 1] : null);
  return { tag: flagValue || env.SDK_TAG || DEFAULT_TAG, force: argv.includes('--force') };
}

async function alreadyVendored(tag) {
  try {
    const stamped = (await readFile(join(DEST_ROOT, '.sdk-tag'), 'utf8')).trim();
    return stamped === tag;
  } catch {
    return false;
  }
}

async function listSrcFiles(tag) {
  const res = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${REPO}@${tag}`);
  if (!res.ok) throw new Error(`jsDelivr file listing failed for ${REPO}@${tag}: ${res.status} ${res.statusText}`);
  const data = await res.json();
  const root = data.files.find((f) => f.type === 'directory' && f.name === SRC_SUBTREE);
  if (!root) throw new Error(`no "${SRC_SUBTREE}" directory found in ${REPO}@${tag}`);
  const out = [];
  const walk = (node, prefix) => {
    for (const entry of node.files || []) {
      const path = `${prefix}/${entry.name}`;
      if (entry.type === 'directory') walk(entry, path);
      else out.push(path);
    }
  };
  walk(root, SRC_SUBTREE);
  return out;
}

async function fetchOne(tag, relPath) {
  const url = `https://cdn.jsdelivr.net/gh/${REPO}@${tag}/${relPath}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch failed for ${relPath}: ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

/** SHA-256 over one "path NUL sha256(content)" line per file, in path order. */
function treeDigest(files) {
  const sha256 = (data) => createHash('sha256').update(data).digest('hex');
  const lines = [...files.keys()].sort().map((path) => `${path}\0${sha256(files.get(path))}\n`);
  return sha256(lines.join(''));
}

async function main() {
  const { tag, force } = parseArgs(process.argv.slice(2), process.env);
  const pinned = tag === DEFAULT_TAG;
  if (!pinned && process.env.CI) throw new Error(`refusing to vendor ${tag} in CI: only ${DEFAULT_TAG} has a pinned digest`);
  if (!force && (await alreadyVendored(tag))) {
    console.log(`vendor/sdk already at ${tag} — skipping (pass --force to re-fetch).`);
    return;
  }
  console.log(`Fetching @kaltura/intelligent-agents-sdk@${tag} from jsDelivr into vendor/sdk ...`);
  const files = new Map();
  for (const relPath of await listSrcFiles(tag)) files.set(relPath, await fetchOne(tag, relPath));
  const digest = treeDigest(files);
  if (pinned && digest !== DEFAULT_SHA256) {
    throw new Error(`SDK ${tag} does not match its pinned digest: expected ${DEFAULT_SHA256}, got ${digest}. Nothing was written.`);
  }
  if (!pinned) console.log(`digest of ${tag}: ${digest}`);
  for (const [relPath, body] of files) {
    const dest = join(DEST_ROOT, relPath);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, body);
  }
  await writeFile(join(DEST_ROOT, '.sdk-tag'), `${tag}\n`, 'utf8');
  console.log(`Vendored ${files.size} files at ${tag}.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
