import assert from "node:assert/strict";
import test from "node:test";
import {
  containerForTarget,
  discoverBootloaders,
  resolveVersion,
  selectVariants,
  shouldPromote,
} from "../scripts/plan-bootloaders.mjs";

test("discoverBootloaders finds all 27 variants and assigns expected ESP-IDF containers", () => {
  const variants = discoverBootloaders("HEAD");
  const names = Object.keys(variants).sort();
  assert.deepEqual(names, [
    "esp32-16mb",
    "esp32-4mb",
    "esp32-8mb",
    "esp32c3-4mb",
    "esp32c3-4mb-uart",
    "esp32c5-16mb",
    "esp32c5-4mb",
    "esp32c5-8mb",
    "esp32c6-16mb",
    "esp32c6-4mb",
    "esp32c6-8mb",
    "esp32c61-16mb",
    "esp32c61-4mb",
    "esp32p4-16mb-stamp-p4x",
    "esp32p4-16mb-tab5",
    "esp32s2-4mb",
    "esp32s2-4mb-uart",
    "esp32s3-16mb",
    "esp32s3-16mb-uart",
    "esp32s3-32mb",
    "esp32s3-32mb-opi",
    "esp32s3-32mb-uart",
    "esp32s3-4mb",
    "esp32s3-4mb-uart",
    "esp32s3-8mb",
    "esp32s3-8mb-uart",
    "esp32s31-16mb",
  ]);
  assert.equal(variants["esp32-4mb"].flashMb, 4);
  assert.equal(variants["esp32c3-4mb"].container, "espressif/idf:v5.4.1");
  assert.equal(variants["esp32c6-8mb"].container, "espressif/idf:v5.4.1");
  assert.equal(variants["esp32c5-4mb"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32c5-8mb"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32c61-4mb"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32s3-16mb"].container, "espressif/idf:v5.4.1");
  assert.equal(variants["esp32c5-16mb"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32c61-16mb"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32p4-16mb-stamp-p4x"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32p4-16mb-tab5"].container, "espressif/idf:v5.5.4");
  assert.equal(variants["esp32s31-16mb"].container, "espressif/idf:v6.1.1");
  assert.equal(containerForTarget("esp32"), "espressif/idf:v5.4.1");
});

test("resolveVersion derives commit hashes, release tags, and manual overrides", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(
    resolveVersion({ eventName: "push", refType: "branch", refName: "main", headSha: sha }),
    "0123456789ab",
  );
  assert.equal(
    resolveVersion({ eventName: "push", refType: "tag", refName: "v2.1.0", headSha: sha }),
    "2.1.0",
  );
  assert.equal(
    resolveVersion({
      eventName: "workflow_dispatch",
      refType: "branch",
      refName: "main",
      headSha: sha,
      inputVersion: "2.1.0-rc.1",
    }),
    "2.1.0-rc.1",
  );
  assert.throws(
    () =>
      resolveVersion({
        eventName: "workflow_dispatch",
        refType: "branch",
        refName: "main",
        headSha: sha,
        inputVersion: "bad version!",
      }),
    /Invalid version/,
  );
});

test("selectVariants and shouldPromote respect changed fingerprints, manual dispatch, and branch rules", () => {
  const after = {
    "esp32-8mb": { variant: "esp32-8mb", fingerprint: "aaa" },
    "esp32s3-16mb": { variant: "esp32s3-16mb", fingerprint: "bbb" },
  };
  const before = {
    "esp32-8mb": { variant: "esp32-8mb", fingerprint: "aaa" },
    "esp32s3-16mb": { variant: "esp32s3-16mb", fingerprint: "old" },
  };
  assert.deepEqual(
    selectVariants({ eventName: "push", ref: "refs/heads/main", refType: "branch", before, after }).map(
      (v) => v.variant,
    ),
    ["esp32s3-16mb"],
  );
  assert.deepEqual(
    selectVariants({ eventName: "push", ref: "refs/heads/main", refType: "branch", before: {}, after }).map(
      (v) => v.variant,
    ),
    ["esp32-8mb", "esp32s3-16mb"],
  );
  assert.deepEqual(
    selectVariants({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      refType: "branch",
      before,
      after,
      inputVariant: "esp32-8mb",
    }).map((v) => v.variant),
    ["esp32-8mb"],
  );

  assert.equal(
    shouldPromote({ eventName: "push", ref: "refs/heads/main", refType: "branch", selectedCount: 1 }),
    true,
  );
  assert.equal(
    shouldPromote({ eventName: "push", ref: "refs/heads/main", refType: "branch", selectedCount: 0 }),
    false,
  );
  assert.equal(
    shouldPromote({ eventName: "pull_request", ref: "refs/pull/1/merge", refType: "branch", selectedCount: 1 }),
    false,
  );
  assert.equal(
    shouldPromote({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      refType: "branch",
      inputPromote: false,
      selectedCount: 1,
    }),
    false,
  );
  assert.equal(
    shouldPromote({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      refType: "branch",
      inputPromote: true,
      selectedCount: 1,
    }),
    true,
  );
});
