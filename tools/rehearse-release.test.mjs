import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { TextDecoder } from "node:util";
import { gunzipSync } from "node:zlib";
import { buildPrivateBundle } from "./pack-query.mjs";

// Deliberately independent of the packer's defaults. Review changes to this
// fixture (including the version) against the consuming host's contract.
const pkg = {
  name: "plan-query-engine",
  version: "0.1.0-alpha.1",
  license: "Apache-2.0",
  repository: "github:NGA-TRAN/plan-query-engine",
  private: true,
  type: "module",
  main: "./index.js",
  types: "./index.d.ts",
  files: [
    "index.js",
    "worker.js",
    "index.d.ts",
    "queryApi.d.ts",
    "manifest.json",
    "plan_query_engine.js",
    "plan_query_engine_bg.wasm",
    "NOTICE",
    "LICENSE",
  ],
};
const manifest = {
  apiVersion: 1,
  datafusion: "56.0.0",
  datasets: [
    { id: "tiny-shop", version: "1" },
    { id: "bike-share", version: "1" },
  ],
};
const filename = `${pkg.name}-${pkg.version}.tgz`;
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");

async function readTar(path) {
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.size <= 64 * 1024 * 1024);
  return gunzipSync(await readFile(path), {
    maxOutputLength: 96 * 1024 * 1024,
  });
}

// Match npm's flat ustar output in memory. No archive path is ever opened,
// extracted or executed. Every byte of every payload must match the build.
function checkTar(tar, expected) {
  const block = 512;
  const remaining = new Map(expected);
  const files = new Map();
  let offset = 0;
  while (remaining.size) {
    const h = tar.subarray(offset, offset + block);
    const path = h.toString("latin1", 0, 100).replace(/\0+$/, "");
    const key = path.slice("package/".length);
    assert.ok(
      path.startsWith("package/") && remaining.has(key),
      `Unexpected member: ${path}`,
    );
    assert.equal(h.toString("latin1", 257, 265), "ustar\0" + "00");
    assert.equal(h[156], 48, "Expected regular file");
    assert.ok(
      h.subarray(157, 257).every((b) => b === 0),
      "Link",
    );
    assert.ok(
      h.subarray(345).every((b) => b === 0),
      "Prefix",
    );
    const octal = (start, end) => {
      const field = h.toString("latin1", start, end).replace(/[\0 ]+$/, "");
      assert.match(field, /^[0-7]+$/);
      return parseInt(field, 8);
    };
    const sum = h.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0);
    assert.equal(octal(148, 156), sum, "Header checksum");
    const bytes = remaining.get(key);
    assert.ok(
      bytes.length > 0 && octal(124, 136) === bytes.length,
      `Size: ${key}`,
    );
    offset += block;
    const end = offset + bytes.length;
    const payload = tar.subarray(offset, end);
    assert.ok(payload.equals(bytes), `Contents: ${key}`);
    files.set(key, payload);
    offset = Math.ceil(end / block) * block;
    assert.ok(
      tar.subarray(end, offset).every((b) => b === 0),
      "Padding",
    );
    remaining.delete(key);
  }
  assert.ok(
    tar.length % block === 0 && tar.length >= offset + 2 * block,
    "Missing end blocks",
  );
  assert.ok(
    tar.subarray(offset).every((b) => b === 0),
    "Trailing data",
  );
  return files;
}

function checkPublicMetadata(files) {
  const packed = JSON.parse(files.get("package.json").toString());
  const info = JSON.parse(files.get("manifest.json").toString());
  assert.equal(packed.private, false, "Private package");
  assert.equal(info.distribution, "public", "Missing public marker");
  assert.equal(packed.version, pkg.version, "Unexpected package version");
  assert.equal(info.version, packed.version, "Manifest version mismatch");
}

async function checkPrivateBuild(dir) {
  const files = [...pkg.files, "package.json"].sort();
  assert.deepEqual((await readdir(dir)).sort(), files);
  const expected = new Map();
  for (const file of files) {
    const path = join(dir, file);
    assert.ok((await lstat(path)).isFile());
    const bytes = await readFile(path);
    for (const marker of [
      "/Users/",
      "/home/",
      resolve("."),
      "sourceMappingURL=",
      "tpch-0.001",
      "query_ipc",
      "partsupp",
      "run_sql",
    ]) {
      assert.ok(!bytes.includes(marker), `Unexpected ${marker} in ${file}`);
    }
    expected.set(file, bytes);
  }
  assert.deepEqual(expected.get("package.json"), json(pkg));
  assert.deepEqual(expected.get("manifest.json"), json(manifest));
  const text = (key) =>
    new TextDecoder("utf-8", { fatal: true }).decode(expected.get(key));
  assert.match(text("LICENSE"), /Apache License\s+Version 2\.0/);
  assert.match(text("NOTICE"), /^Plan Query Engine/);
  assert.match(text("NOTICE"), /Apache DataFusion/);
  for (const key of ["LICENSE", "NOTICE"]) {
    assert.doesNotMatch(
      text(key),
      /private\s+local\s+evaluation|not for redistribution/i,
    );
  }
  return expected;
}

test("rehearse the host's public npm layout without publishing", async (t) => {
  const root = JSON.parse(await readFile("package.json", "utf8"));
  const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
  assert.equal(root.private, true);
  for (const input of [root, lock, lock.packages[""]]) {
    assert.equal(input.name, pkg.name);
    assert.equal(input.version, pkg.version);
  }

  await mkdir(".local", { recursive: true });
  assert.ok((await lstat(".local")).isDirectory());
  const tmp = await mkdtemp(".local/rehearsal-");
  try {
    const dir = await buildPrivateBundle(tmp);
    const expected = await checkPrivateBuild(dir);
    const preview = await readTar(join("dist", filename));
    checkTar(preview, expected);

    // Only the fresh scratch build changes, never dist or an extracted preview.
    const draft = new Map(expected);
    draft.set("package.json", json({ ...pkg, private: false }));
    draft.set(
      "manifest.json",
      json({ ...manifest, version: pkg.version, distribution: "public" }),
    );
    for (const key of ["manifest.json", "package.json"]) {
      await writeFile(join(dir, key), draft.get(key));
    }
    execFileSync(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--cache",
        resolve(tmp, "cache"),
        "--pack-destination",
        resolve(tmp),
        "--silent",
      ],
      { cwd: dir },
    );
    const archive = await readTar(join(tmp, filename));
    const packed = checkTar(archive, draft);
    checkPublicMetadata(packed);

    await t.test("reject private metadata and version drift", () => {
      assert.throws(() => checkPublicMetadata(expected), /Private package/);
      const unmarked = new Map(packed);
      unmarked.set(
        "manifest.json",
        json({ ...manifest, version: pkg.version }),
      );
      assert.throws(
        () => checkPublicMetadata(unmarked),
        /Missing public marker/,
      );
      for (const key of ["manifest.json", "package.json"]) {
        const wrong = new Map(packed);
        const metadata = JSON.parse(packed.get(key).toString());
        wrong.set(key, json({ ...metadata, version: "0.0.0" }));
        assert.throws(() => checkPublicMetadata(wrong), /version/);
      }
    });

    await t.test(
      "reject changed payloads, links and data after the end",
      () => {
        const corrupt = Buffer.from(archive);
        corrupt[512] ^= 1;
        assert.throws(() => checkTar(corrupt, draft), /Contents:/);
        corrupt[512] ^= 1;
        corrupt[156] = 50;
        assert.throws(() => checkTar(corrupt, draft), /regular file/);
        corrupt[156] = 48;
        corrupt[corrupt.length - 1] = 1;
        assert.throws(() => checkTar(corrupt, draft), /Trailing data/);
      },
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
