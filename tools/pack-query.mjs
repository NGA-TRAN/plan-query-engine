import { execFileSync } from "node:child_process";
import console from "node:console";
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
import { generateNotices } from "./query-notices/generate.mjs";

const { name, version, license, repository } = JSON.parse(
  await readFile("package.json", "utf8"),
);
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });

export async function buildPrivateBundle(tmp) {
  const out = join(tmp, "bundle");
  const types = join(tmp, "types");
  await build({
    configFile: false,
    publicDir: false,
    base: "./",
    define: { __BIKE_RANGE_TABLES__: JSON.stringify(describeBikeRanges()) },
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
  await writeFile(
    join(out, "NOTICE"),
    `${await readFile("NOTICE", "utf8")}\n${generateNotices().text}`,
  );

  const json = (file, data) =>
    writeFile(join(out, file), JSON.stringify(data, null, 2) + "\n");
  await json("manifest.json", {
    apiVersion: 1,
    datafusion: "55.2.0",
    datasets: [
      { id: "tiny-shop", version: "1" },
      { id: "bike-share", version: "1" },
    ],
  });
  await json("package.json", {
    name,
    version,
    license,
    repository,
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
  });
  return out;
}

if (import.meta.main) {
  await mkdir("dist", { recursive: true });
  const tmp = await mkdtemp("dist/stage-");
  try {
    const out = await buildPrivateBundle(tmp);
    const [pack] = JSON.parse(
      execFileSync(
        "npm",
        [
          "pack",
          `./${out}`,
          "--json",
          "--ignore-scripts",
          "--pack-destination",
          tmp,
        ],
        { encoding: "utf8" },
      ),
    );
    const archive = join(tmp, pack.filename);
    run("tar", ["-xzf", archive, "-C", tmp]);
    const unpacked = join(tmp, "package");
    run(process.execPath, ["tools/check-query-package.mjs", unpacked]);
    await rm("dist/package", { recursive: true, force: true });
    await rename(unpacked, "dist/package");
    await rename(archive, `dist/${pack.filename}`);
    console.log("Verified private package:", `dist/${pack.filename}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
