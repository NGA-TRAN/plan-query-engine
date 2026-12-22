import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import process from "node:process";

// Keep local paths out of panic messages embedded in the binary. Encoded
// flags override .cargo/config.toml, including getrandom's required backend.
execFileSync("sh", ["datafusion-wasm/build.sh"], {
  stdio: "inherit",
  env: {
    ...process.env,
    CARGO_TARGET_DIR:
      process.env.CARGO_TARGET_DIR ?? `${process.cwd()}/.local/target-wasm`,
    PATH: `${process.cwd()}/.local/wasm-tools/bin:${process.env.PATH}`,
    CARGO_ENCODED_RUSTFLAGS: [
      "--cfg",
      'getrandom_backend="wasm_js"',
      `--remap-path-prefix=${homedir()}=/local`,
      `--remap-path-prefix=${process.cwd()}=/source`,
    ].join("\x1f"),
  },
});
