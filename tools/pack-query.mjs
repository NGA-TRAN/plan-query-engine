import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { build } from "vite";
import { describeBikeRanges } from "../src/datasets/bikeShare.ts";
import { listDatasets } from "../src/datasets/catalog.ts";
import { generateNotices } from "./query-notices/generate.mjs";

const {
  name,
  version: baseVersion,
  description,
  license,
  repository,
} = JSON.parse(await readFile("package.json", "utf8"));
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });

function packageVersion(mode) {
  return mode === "experimental" ? `${baseVersion}.simulation.6` : baseVersion;
}

export async function buildBundle(tmp, mode = "private") {
  assert(["private", "candidate", "experimental"].includes(mode));
  const version = packageVersion(mode);
  const wasmFingerprint = createHash("sha256")
    .update(await readFile("public/datafusion/plan_query_engine_bg.wasm"))
    .digest("hex");
  const candidate = mode === "candidate";
  const out = join(tmp, "bundle");
  const types = join(tmp, "types");
  await build({
    configFile: false,
    publicDir: false,
    base: "./",
    define: {
      __BIKE_RANGE_TABLES__: JSON.stringify(describeBikeRanges()),
      __QUERY_BUILD__: JSON.stringify({
        packageVersion: version,
        wasmFingerprint,
      }),
    },
    worker: {
      format: "es",
      rollupOptions: { output: { entryFileNames: "worker.js" } },
    },
    build: {
      outDir: out,
      lib: {
        entry: "src/browser/index.ts",
        formats: ["es"],
        fileName: () => "index.js",
      },
    },
  });
  for (const file of ["plan_query_engine.js", "plan_query_engine_bg.wasm"]) {
    await copyFile(join("public/datafusion", file), join(out, file));
  }
  run(process.execPath, [
    "node_modules/typescript/bin/tsc",
    "--declaration",
    "--emitDeclarationOnly",
    "--outDir",
    types,
    "--target",
    "es2022",
    "--module",
    "esnext",
    "--moduleResolution",
    "bundler",
    "--allowImportingTsExtensions",
    "--types",
    "vite/client,node",
    "--strict",
    "--skipLibCheck",
    "src/browser/index.ts",
  ]);
  const entry = await readFile(join(types, "browser/index.d.ts"), "utf8");
  await writeFile(
    join(out, "index.d.ts"),
    entry.replaceAll("../core/queryApi.ts", "./queryApi.js"),
  );
  await copyFile(join(types, "core/queryApi.d.ts"), join(out, "queryApi.d.ts"));
  await copyFile("LICENSE", join(out, "LICENSE"));
  await copyFile("README.md", join(out, "README.md"));
  await writeFile(
    join(out, "NOTICE"),
    `${await readFile("NOTICE", "utf8")}\n${generateNotices().text}`,
  );

  const json = (file, data) =>
    writeFile(join(out, file), JSON.stringify(data, null, 2) + "\n");
  await json("manifest.json", {
    apiVersion: 1,
    datafusion: "56.0.0",
    datasets: listDatasets().map(({ dataset }) => dataset),
    ...(candidate ? { version, distribution: "public" } : {}),
  });
  await json("package.json", {
    name,
    version,
    description,
    license,
    repository,
    private: !candidate,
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
      "README.md",
    ],
  });
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const candidate = args.length === 1 && args[0] === "--candidate";
  const experimental = args.length === 1 && args[0] === "--experimental";
  assert(
    candidate || experimental || !args.length,
    "Usage: pack-query.mjs [--candidate|--experimental]",
  );
  const mode = candidate
    ? "candidate"
    : experimental
      ? "experimental"
      : "private";
  const version = packageVersion(mode);
  const dest = candidate ? "dist/candidate" : "dist";
  await mkdir(dest, { recursive: true });
  const tmp = await mkdtemp("dist/stage-");
  try {
    const out = await buildBundle(tmp, mode);
    const [pack] = JSON.parse(
      execFileSync(
        "npm",
        [
          "pack",
          `./${out}`,
          "--json",
          "--offline",
          "--ignore-scripts",
          "--pack-destination",
          tmp,
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(pack.filename, `${name}-${version}.tgz`);
    const archive = join(tmp, pack.filename);
    const target = join(dest, pack.filename);
    if (candidate) {
      // Keep the private browser fixture untouched. Check every member of
      // the actual tarball against a fresh build before reporting digests.
      await rename(archive, target);
      try {
        run(process.execPath, ["--test", "tools/rehearse-release.test.mjs"]);
      } catch (error) {
        await rm(target, { force: true });
        throw error;
      }
      for (const file of [target, join(out, "LICENSE"), join(out, "NOTICE")]) {
        const sha = createHash("sha256")
          .update(await readFile(file))
          .digest("hex");
        console.log(sha, file === target ? target : file.slice(out.length + 1));
      }
    } else {
      run("tar", ["-xzf", archive, "-C", tmp]);
      const unpacked = join(tmp, "package");
      run(process.execPath, ["tools/check-query-package.mjs", unpacked]);
      await rm("dist/package", { recursive: true, force: true });
      await rename(unpacked, "dist/package");
      await rename(archive, target);
      console.log("Verified private package:", target);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
