# Supplemental query-engine notices

Only the `.txt` files are notice inputs. They are upstream bytes, including
original comment delimiters on selected source notices. These supplement
the Cargo inventory. They do not cover host applications or certify that
the final distribution meets all applicable requirements.

## Scope and sources

- Complete upstream `NOTICE.txt` files for [Apache DataFusion 56.0.0](https://github.com/apache/datafusion/blob/7e7ae72a820e2bf87da1205b96639fba334ed2f7/NOTICE.txt),
  [Apache Arrow Rust 60.2.0](https://github.com/apache/arrow-rs/blob/5d46410e46b2f5c09fc5dbdef856efcc28541c85/NOTICE.txt)
  and [Apache Arrow Object Store 0.14.3](https://github.com/apache/arrow-rs-object-store/blob/f6b63d9be6524fdf5af0a7fd6142ea9318c16cd7/NOTICE.txt).
  Arrow retains both chronoutil and compact-thrift credits; this does not
  establish inclusion of Parquet or compact-thrift. The Cargo inventory must
  also retain Apache terms and `arrow-array`'s separate MIT text.
- [wasm-bindgen 0.2.100 JS generator](https://github.com/wasm-bindgen/wasm-bindgen/blob/2405ec2b4bcd1cc4e3bd1562c373e9d5f0cbdcb5/crates/cli-support/src/js/mod.rs):
  both project licenses, linked from `crates/cli-support` (MIT OR Apache-2.0).
  These cover the generator's terms as a precaution for emitted glue; they
  do not identify every helper, imported module or post-build transformation.
- [zstd-sys 2.2.0+zstd.1.6.0 legacy notice](https://github.com/gyscos/zstd-rs/blob/3ba9bc99e92a4ecce04f6fff0d7a3e86337f8c17/zstd-safe/zstd-sys/LICENSE.BSD-2-Clause):
  retain pending confirmation of legacy decoder exclusion. This is also in
  the locked crate; duplicate bytes can be grouped. BSD-3 texts are separate
  Cargo inputs.
- [Rust 1.100.0](https://github.com/rust-lang/rust/tree/0ef1bc386059596dada8fb65b50425aab2ea637a):
  project copyright and both licenses, [in-tree exceptions](https://github.com/rust-lang/rust/blob/0ef1bc386059596dada8fb65b50425aab2ea637a/REUSE.toml)
  including Unicode data, and selected `wasm32-unknown-unknown` library
  inputs from the [official rust-src archive](https://static.rust-lang.org/dist/2026-11-12/rust-src-1.100.0.tar.xz).
  The MIT text is retained for the listed library components offering MIT
  as an alternative, including legacy slash expressions. `adler2`'s MIT
  file has no copyright line; its original 0BSD alternative with the
  copyright is included separately. This is not an election for the
  separate Cargo inventory.
- [compiler_builtins 0.1.160](https://github.com/rust-lang/rust/blob/0ef1bc386059596dada8fb65b50425aab2ea637a/library/compiler-builtins/compiler-builtins/Cargo.toml):
  retain the complete combined MIT and Apache-2.0 with LLVM exception text,
  its referenced [compiler-rt credits at Rust's LLVM pin](https://github.com/rust-lang/llvm-project/blob/0a5579eb649d3634a9c30ac873300cc2944fa070/compiler-rt/CREDITS.TXT)
  and the in-tree libm license. The math excerpts retain the distinct Sun
  notices, CORE-MATH credits and David Schultz's two-clause terms shared by
  `exp2` and `exp2f`. They are not an assertion that each routine was linked.

`dlmalloc 0.2.14` and `hashbrown 0.17.1` match Rust's
[library lock](https://github.com/rust-lang/rust/blob/0ef1bc386059596dada8fb65b50425aab2ea637a/library/Cargo.lock)
and [std dependencies](https://github.com/rust-lang/rust/blob/0ef1bc386059596dada8fb65b50425aab2ea637a/library/std/Cargo.toml).
The other vendored inputs below are conservative runtime candidates from
the target library directory (`rustc +1.100.0 --target wasm32-unknown-unknown
--print target-libdir`), including backtrace dependencies. `memchr 2.8.3`
already belongs to the Cargo inventory; the distinct in-tree `core` credit
is included here. No compiler-wide inventory, test harness, proc-macro or
unrelated platform notices are imported from the toolchain. Library presence
and path strings are not a link map. Reconcile the final build, including
embedded C/data, source notices, modified files and JS, before any handoff.

## Reproduce and check

Run the following with Python 3, `gh` and `curl` from this directory. It
reconstructs the expected byte map in memory and checks the exact file set.
GitHub paths use immutable commits; the archive digest is from the
[Rust release manifest](https://static.rust-lang.org/dist/2026-11-12/channel-rust-1.100.0.toml).
Ranges below are one-based, inclusive; all other inputs are whole files.

```python
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from subprocess import check_output
import tarfile

expected = {}

def github(name, repo, commit, path):
    expected[name + ".txt"] = check_output([
        "gh", "api", f"repos/{repo}/contents/{path}?ref={commit}",
        "-H", "Accept: application/vnd.github.raw+json",
    ])

github("apache-datafusion-56.0.0-NOTICE", "apache/datafusion",
       "7e7ae72a820e2bf87da1205b96639fba334ed2f7", "NOTICE.txt")
github("apache-arrow-rust-60.2.0-NOTICE", "apache/arrow-rs",
       "5d46410e46b2f5c09fc5dbdef856efcc28541c85", "NOTICE.txt")
github("apache-object_store-0.14.3-NOTICE", "apache/arrow-rs-object-store",
       "f6b63d9be6524fdf5af0a7fd6142ea9318c16cd7", "NOTICE.txt")
github("zstd-sys-2.2.0-zstd-1.6.0-legacy-BSD-2-Clause", "gyscos/zstd-rs",
       "3ba9bc99e92a4ecce04f6fff0d7a3e86337f8c17", "zstd-safe/zstd-sys/LICENSE.BSD-2-Clause")
for path in ("LICENSE-MIT", "LICENSE-APACHE"):
    github("wasm-bindgen-0.2.100-js-glue-" + path, "wasm-bindgen/wasm-bindgen",
           "2405ec2b4bcd1cc4e3bd1562c373e9d5f0cbdcb5", path)

rust = "0ef1bc386059596dada8fb65b50425aab2ea637a"
for path in ("COPYRIGHT", "LICENSE-MIT", "LICENSE-APACHE"):
    github("rust-1.100.0-" + path, "rust-lang/rust", rust, path)
github("rust-1.100.0-core-Unicode-3.0", "rust-lang/rust", rust, "LICENSES/Unicode-3.0.txt")
github("rust-1.100.0-compiler-builtins-0.1.160-LICENSE", "rust-lang/rust", rust,
       "library/compiler-builtins/LICENSE.txt")
github("rust-1.100.0-compiler-rt-CREDITS", "rust-lang/llvm-project",
       "0a5579eb649d3634a9c30ac873300cc2944fa070", "compiler-rt/CREDITS.TXT")

url = "https://static.rust-lang.org/dist/2026-11-12/rust-src-1.100.0.tar.xz"
archive = check_output(["curl", "-fsSL", url])
assert sha256(archive).hexdigest() == "107afa7819b500c573b21a160b08f1a20bc2dfd99550717e1ffbbdb09da7ec6e"
prefix = "rust-src-1.100.0/rust-src/lib/rustlib/src/rust/library/"
with tarfile.open(fileobj=BytesIO(archive), mode="r:xz") as src:
    def library(name, path, first=1, last=None):
        data = src.extractfile(prefix + path).read()
        expected["rust-1.100.0-" + name + ".txt"] = b"".join(
            data.splitlines(keepends=True)[first - 1:last])

    for component in ("backtrace", "stdarch", "portable-simd"):
        library(component + "-MIT", component + "/LICENSE-MIT")
    for crate in ("addr2line-0.27.1", "adler2-2.0.1", "cfg-if-1.0.4",
                  "dlmalloc-0.2.14", "gimli-0.34.0", "hashbrown-0.17.1",
                  "libc-0.2.189", "object-0.39.1", "rustc-demangle-0.1.28"):
        library(crate + "-MIT", "vendor/" + crate + "/LICENSE-MIT")
    library("adler2-2.0.1-0BSD", "vendor/adler2-2.0.1/LICENSE-0BSD")
    library("miniz_oxide-0.9.1-MIT", "vendor/miniz_oxide-0.9.1/LICENSE-MIT.md")
    library("gimli-0.34.0-rust-dwarf", "vendor/gimli-0.34.0/src/constants.rs", 1, 16)
    library("core-memchr-COPYRIGHT", "core/src/slice/memchr.rs", 1, 2)
    library("std-mpmc-crossbeam-MIT", "std/src/sync/mpmc/mod.rs", 113, 140)
    library("libm-LICENSE", "compiler-builtins/libm/LICENSE.txt")
    for name, source, start, end in (
        ("SunSoft-1993", "acos", 2, 11), ("SunPro-1993", "atan", 2, 11),
        ("Sun-2004-exp", "exp", 2, 10), ("Sun-2004-tan", "k_tanf", 2, 10),
        ("CORE-MATH-cbrt", "cbrt", 1, 5), ("CORE-MATH-hypot", "hypot", 1, 6),
        ("exp2-exp2f-BSD-2-Clause", "exp2", 3, 25),
    ):
        library("libm-" + name, f"compiler-builtins/libm/src/math/{source}.rs", start, end)

assert {p.name for p in Path(".").iterdir()} == set(expected) | {"README.md"}
for name, data in expected.items():
    assert data.strip() and Path(name).read_bytes() == data, name
print(f"Verified {len(expected)} supplemental inputs")
```
