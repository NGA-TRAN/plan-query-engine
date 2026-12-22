#!/bin/sh
# Build DataFusion to wasm, or run only the compile/archive/link check.
set -eu
# Resolve relative output directories from the caller's working directory.
case "${DATAFUSION_WASM_OUT_DIR:-}" in
  ""|/*) ;;
  *) DATAFUSION_WASM_OUT_DIR=$PWD/$DATAFUSION_WASM_OUT_DIR ;;
esac
cd "$(dirname "$0")"
PATH="$PATH:$PWD/target/wasm-tools/bin"

fail() {
  printf 'DataFusion wasm: %s\n' "$*" >&2
  exit 1
}

target=wasm32-unknown-unknown
build_dir=${CARGO_TARGET_DIR:-target}
case "$#:${1:-}" in
  0:|1:--check) ;;
  *) fail "Usage: sh datafusion-wasm/build.sh [--check]" ;;
esac
mkdir -p "$build_dir"
probe=$(mktemp -d "$build_dir/wasm-probe.XXXXXX")
trap 'rm -rf "$probe"' EXIT

check_cc() {
  printf 'int wasm_probe(void) { return 42; }\n' |
    "$1" --target="$target" -x c -c - -o "$probe/probe.o" &&
    [ -s "$probe/probe.o" ]
}

# A host ar can exit successfully but discard wasm objects when indexing
# them. Exercise cc-rs's archive steps and actually resolve a symbol in Rust.
check_ar() {
  rm -f "$probe/libprobe.a" &&
    "$1" cq "$probe/libprobe.a" "$probe/probe.o" &&
    "$1" s "$probe/libprobe.a" &&
    rustc - --crate-type cdylib --target "$target" -L "native=$probe" \
      -l static=probe -o "$probe/probe.wasm" <<'RS'
unsafe extern "C" { fn wasm_probe() -> i32; }
#[no_mangle]
pub extern "C" fn run() -> i32 { unsafe { wasm_probe() } }
RS
}

choose() {
  check=$1
  override=$2
  shift 2
  # Never silently replace a caller's explicit choice.
  if [ -n "$override" ]; then set -- "$override"; fi
  for candidate do
    tool=$(command -v "$candidate") || continue
    if "$check" "$tool" >"$probe/log" 2>&1; then
      printf '%s\n' "$tool"
      return 0
    fi
  done
  if [ -s "$probe/log" ]; then cat "$probe/log" >&2; fi
  return 1
}

cc=$(choose check_cc "${CC_wasm32_unknown_unknown:-}" clang \
  /opt/homebrew/opt/llvm/bin/clang /usr/local/opt/llvm/bin/clang /usr/bin/clang-[0-9]*) ||
  fail "Need clang targeting $target. Set CC_wasm32_unknown_unknown to a compatible clang executable."
ar=$(choose check_ar "${AR_wasm32_unknown_unknown:-}" "$(dirname "$cc")/llvm-ar" \
  llvm-ar "$(rustc --print target-libdir)/../bin/llvm-ar" \
  /opt/homebrew/opt/llvm/bin/llvm-ar /usr/local/opt/llvm/bin/llvm-ar /usr/bin/llvm-ar-[0-9]*) ||
  fail "Need llvm-ar for wasm objects. Set AR_wasm32_unknown_unknown to its executable (see datafusion-wasm/README.md)."
export CC_wasm32_unknown_unknown="$cc" AR_wasm32_unknown_unknown="$ar"
printf 'WASM compile/archive/link passed: %s + %s\n' "$cc" "$ar"
if [ "${1:-}" = --check ]; then exit 0; fi

[ "$(wasm-bindgen --version)" = "wasm-bindgen 0.2.100" ] ||
  fail "Need wasm-bindgen-cli 0.2.100 on PATH (see datafusion-wasm/README.md)."
cargo build --locked --release --target "$target" --target-dir "$build_dir" --lib
wasm-bindgen --target web --remove-name-section --remove-producers-section \
  --out-dir "${DATAFUSION_WASM_OUT_DIR:-../public/datafusion}" \
  "$build_dir/$target/release/plan_query_engine.wasm"
