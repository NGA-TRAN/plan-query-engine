import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { URL } from "node:url";
import {
  collectCrates,
  generateNotices,
  renderNotices,
  verifyInputs,
} from "./generate.mjs";

const crates = collectCrates();

test("collects notices for the WASM target, including bundled works", () => {
  assert.equal(crates.filter((c) => c.runtime).length, 178);
  assert.equal(crates.length, 216);
  const flatbuffers = crates.find((c) => c.name === "flatbuffers");
  assert.doesNotMatch(flatbuffers.files[0].text, /arrow-array\/src/);
  const { text, inventory } = renderNotices(crates, []);
  for (const marker of [
    "Oliver Margetts",
    "Apache DataFusion",
    "Apache Arrow Object Store",
    "The humantime Developers",
    "arrow-array/src/delta.rs: MIT",
    "UNICODE LICENSE V3",
    "src/unicode_tables/LICENSE-UNICODE",
    "tz/LICENSE",
    "src/spin/LICENSE",
    "LICENSE.BSD-2-Clause",
    "Meta Platforms",
    "flatbuffers 25.12.19",
  ])
    assert.ok(text.includes(marker), marker);
  assert.doesNotMatch(
    text,
    /\/Users\/|\/home\/|plan-query-engine|\.cargo\/registry/,
  );
  assert.doesNotMatch(
    JSON.stringify(inventory),
    /\/Users\/|\/home\/|\.cargo\/registry/,
  );
  assert.deepEqual(renderNotices(crates.toReversed(), []), { text, inventory });
});

test("generates third-party notices with complete upstream Apache credits", () => {
  const { text, inventory } = generateNotices();
  assert.equal(inventory.target, "wasm32-unknown-unknown");
  assert.equal(inventory.supplemental.length, 37);
  assert.doesNotMatch(text, /Nga Tran|Ben Bellick|plan-query-engine/);
  for (const name of [
    "apache-datafusion-56.0.0-NOTICE.txt",
    "apache-arrow-rust-60.2.0-NOTICE.txt",
    "apache-object_store-0.14.3-NOTICE.txt",
  ]) {
    const file = new URL(`./supplemental/${name}`, import.meta.url);
    assert.ok(text.includes(readFileSync(file, "utf8")), name);
  }
  for (const credit of [
    "chronoutil",
    "compact-thrift",
    "Jörn Horstmann",
    "wasm-bindgen-0.2.100-js-glue-LICENSE-MIT",
    "rust-1.100.0-compiler-rt-CREDITS",
  ]) {
    assert.ok(text.includes(credit), credit);
  }
});

test("missing license material and unreviewed license changes fail closed", () => {
  const crate = crates.find((c) => c.name === "arrow-array");
  assert.throws(
    () =>
      renderNotices(
        [
          {
            ...crate,
            files: crate.files.filter((f) => f.name !== "LICENSE-MIT"),
          },
        ],
        [],
      ),
    /arrow-array.*MIT/,
  );
  assert.throws(
    () => renderNotices([{ ...crate, license: "UNLICENSED" }], []),
    /UNLICENSED/,
  );
});

test("refuses an incomplete or altered inventory even if terms still match", () => {
  const { inventory } = renderNotices(crates, []);
  assert.throws(() => verifyInputs(inventory), /supplemental/);
  inventory.packages[0].files.pop();
  assert.throws(() => verifyInputs(inventory), /packages/);
});
