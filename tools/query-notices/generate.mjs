// Generate only the third-party portion of the distribution's NOTICE.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const cwd = join(root, "datafusion-wasm");
const target = "wasm32-unknown-unknown";
const sha = (data) => createHash("sha256").update(data).digest("hex");
const read = (path) => readFileSync(path, "utf8");
const cargo = (...args) =>
  execFileSync("cargo", [...args, "--locked", "--offline"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

function tree(edges) {
  const lines = cargo(
    "tree",
    "--target",
    target,
    "-e",
    edges,
    "--prefix",
    "none",
    "-f",
    "{p}",
  );
  return new Set(
    lines
      .trim()
      .split("\n")
      .map((line) => line.split(" ", 2).join(" ")),
  );
}

// Pick the Apache branch where offered. Retain original texts, including
// alternative terms, extra copyrights and embedded data licenses.
const choices = new Map([
  ["Apache-2.0 OR MIT", "Apache-2.0"],
  ["MIT OR Apache-2.0", "Apache-2.0"],
  ["MIT/Apache-2.0", "Apache-2.0"],
  ["BSD-2-Clause OR Apache-2.0 OR MIT", "Apache-2.0"],
  ["Apache-2.0 OR BSL-1.0", "Apache-2.0"],
  ["(MIT OR Apache-2.0) AND Unicode-3.0", "Apache-2.0 AND Unicode-3.0"],
  ["Unlicense OR MIT", "MIT"],
  ["Unlicense/MIT", "MIT"],
]);
const markers = new Map([
  ["Apache-2.0", /Apache License/i],
  ["MIT", /permission is hereby granted/i],
  ["Unicode-3.0", /UNICODE LICENSE V3/i],
  ["Zlib", /origin of this software/i],
  ["BSD-3-Clause", /neither the name/i],
  ["BSD-2-Clause", /legacy formats/i],
  ["CC0-1.0", /CC0 1\.0/],
]);
const nested = {
  "chrono-tz": ["tz/LICENSE"],
  "regex-syntax": ["src/unicode_tables/LICENSE-UNICODE"],
  "tracing-core": ["src/spin/LICENSE"],
  // Use Zstandard's BSD option, not the alternate GPL COPYING file.
  "zstd-sys": ["zstd/LICENSE"],
};

function sourceFiles(dir, names) {
  return names.sort().map((name) => {
    const text = read(join(dir, name));
    assert.ok(text.trim() && !text.includes("\uFFFD"), `Invalid text: ${name}`);
    return { name, text };
  });
}

export function collectCrates() {
  const { packages, resolve: graph } = JSON.parse(
    cargo("metadata", "--format-version", "1", "--filter-platform", target),
  );
  const engine = packages.find((p) => p.id === graph.root);
  assert.equal(engine?.name, "plan-query-engine");
  assert.deepEqual(engine.features, {}, "Review new engine features");
  const runtime = tree("normal,no-proc-macro");
  const build = tree("normal,build");
  const crates = packages.filter((p) => p.id !== graph.root);
  const objectStore = crates.find((p) => p.name === "object_store");
  const result = crates.map(
    ({ name, version, manifest_path, license, source }) => {
      assert.equal(
        source,
        "registry+https://github.com/rust-lang/crates.io-index",
      );
      const key = `${name} v${version}`;
      assert.ok(build.delete(key), `Unexpected dependency: ${key}`);
      const dir = dirname(manifest_path);
      const names = readdirSync(dir).filter((f) =>
        /^(?:unlicense|licen[cs]e|notice|copyright|copying)(?:[.-]|$)/i.test(f),
      );
      const files = sourceFiles(dir, [...names, ...(nested[name] ?? [])]);
      if (key === "flatbuffers v25.12.19" && !files.length) {
        // FlatBuffers omits its repository LICENSE. Use matching standalone
        // Apache terms, not Arrow 60's additional file-specific MIT notice.
        files.push({
          name: "Apache-2.0",
          text: read(join(dirname(objectStore.manifest_path), "LICENSE.txt")),
        });
      }
      return { name, version, license, runtime: runtime.has(key), files };
    },
  );
  assert.deepEqual([...build], [`${engine.name} v${engine.version}`]);
  return result;
}

export function renderNotices(crates, supplements) {
  const groups = new Map();
  function record(label, files) {
    return files.map(({ name, text }) => {
      if (!groups.has(text)) groups.set(text, []);
      groups.get(text).push(`${label}: ${name}`);
      return { name, sha256: sha(text) };
    });
  }
  const index = [];
  const packages = crates
    .toSorted((a, b) => {
      const x = `${a.name} ${a.version}`,
        y = `${b.name} ${b.version}`;
      return x < y ? -1 : x > y ? 1 : 0;
    })
    .map(({ name, version, license, runtime, files }) => {
      const label = `${name} ${version}`;
      const selected = choices.get(license) ?? license;
      for (const term of selected.split(" AND ")) {
        const marker = markers.get(term);
        assert.ok(
          marker && files.some((f) => marker.test(f.text)),
          `${label}: missing or unreviewed ${term}`,
        );
      }
      index.push(`${label} — ${selected}${runtime ? "" : " (build input)"}`);
      return {
        name,
        version,
        license,
        selected,
        runtime,
        files: record(label, files),
      };
    });
  const supplemental = record("Additional attribution", supplements);
  const sections = [...groups].map(
    ([body, labels]) => `${labels.join("\n")}\n\n${body}`,
  );
  const text =
    [
      "Third-party notices — Query Engine",
      "Component licenses and accompanying attribution follow. Build inputs are listed for completeness.",
      index.join("\n"),
      ...sections,
    ].join("\n\n") + "\n";
  assert.doesNotMatch(text, /\/Users\/|\/home\/|\.cargo\/registry|\.local\//);
  return {
    text,
    inventory: { target, packages, supplemental, sha256: sha(text) },
  };
}

// Pin the inventory, not the user's local Cargo cache paths. A change to a
// license file (including a missing NOTICE) requires a fresh review.
export function verifyInputs(inventory) {
  const pins = JSON.parse(read(join(import.meta.dirname, "inputs.json")));
  for (const name of ["Cargo.lock", "Cargo.toml", "rust-toolchain.toml"]) {
    assert.equal(sha(read(join(cwd, name))), pins[name], `Recheck ${name}`);
  }
  for (const key of ["packages", "supplemental"]) {
    assert.equal(
      sha(JSON.stringify(inventory[key])),
      pins[key],
      `Recheck ${key} notice inputs`,
    );
  }
}

export function generateNotices() {
  const dir = join(import.meta.dirname, "supplemental");
  const extras = sourceFiles(
    dir,
    readdirSync(dir).filter((f) => f.endsWith(".txt")),
  );
  assert.ok(extras.length, "Missing supplemental attribution");
  const { text, inventory } = renderNotices(collectCrates(), extras);
  verifyInputs(inventory);
  return { text, inventory };
}

if (import.meta.main) {
  const { text, inventory } = generateNotices();
  const out = join(root, ".local/query-notices");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "THIRD_PARTY_NOTICES.txt"), text);
  writeFileSync(
    join(out, "inventory.json"),
    JSON.stringify(inventory, null, 2) + "\n",
  );
  console.log(
    `${inventory.packages.length} dependencies, ${inventory.supplemental.length} supplements; SHA-256 ${inventory.sha256}`,
  );
}
