import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  promoteBootloaderVersions,
  uploadBootloaderDir,
  validateBootloaderBuild,
} from "../scripts/publish-bootloader.mjs";

const id = "esp32s3-16mb";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function makeBuildFixture({ version = "a1b2c3d4e5f6", launcherId = id } = {}) {
  const launcher = Buffer.alloc(4096, 0xff);
  launcher[0] = 0xe9;
  launcher.write(`ESPHUB2/bootloader/${launcherId}\0bootloader-ota-v2\0`, 288);
  const files = {
    bootloader: Buffer.from([0xe9, 1, 2, 3]),
    partition_table: Buffer.from([0xaa, 0x50, 1, 2]),
    launcher,
  };
  const names = {
    bootloader: "bootloader.bin",
    partition_table: "partition-table.bin",
    launcher: "launcher.bin",
  };
  const offsets = {
    bootloader: 0,
    partition_table: 0x8000,
    launcher: 0x20000,
  };
  const descriptor = {
    id,
    version,
    chip: "esp32s3",
    flash_mode: "dio",
    flash_size: "16MB",
    flash_freq: "80m",
    app_offset: 0x220000,
    nvs_offset: 0x9000,
    nvs_size: 0x6000,
    files: Object.fromEntries(
      Object.entries(files).map(([key, bytes]) => [
        key,
        {
          name: names[key],
          offset: offsets[key],
          size: bytes.length,
          sha256: sha256(bytes),
        },
      ]),
    ),
  };
  return { descriptor, files, names };
}

test("validateBootloaderBuild checks identity, semver/commit versions, hashes, magic bytes and header", () => {
  for (const version of ["a1b2c3d", "a1b2c3d4e5f6", "2.1.0", "2.1.0-rc.1"]) {
    const { descriptor, files } = makeBuildFixture({ version });
    const result = validateBootloaderBuild(descriptor, files, id);
    assert.equal(result.version, version);
    assert.equal(result.files.launcher.size, 4096);
    assert.equal(result.files.bootloader.name, undefined);
  }

  const { descriptor, files } = makeBuildFixture();
  assert.throws(() => validateBootloaderBuild(descriptor, files, "esp32s3-8mb"), /identity/);
  assert.throws(
    () => validateBootloaderBuild({ ...descriptor, version: "not-a-version" }, files, id),
    /version/,
  );
  assert.throws(
    () => validateBootloaderBuild({ ...descriptor, chip: "esp32c6" }, files, id),
    /chip/,
  );
  assert.throws(
    () => validateBootloaderBuild(descriptor, { ...files, bootloader: Buffer.from([0xe9, 9]) }, id),
    /descriptor/,
  );
  const badMagic = Buffer.from([0x00, 1, 2, 3]);
  assert.throws(
    () =>
      validateBootloaderBuild(
        {
          ...descriptor,
          files: {
            ...descriptor.files,
            bootloader: { ...descriptor.files.bootloader, sha256: sha256(badMagic) },
          },
        },
        { ...files, bootloader: badMagic },
        id,
      ),
    /image format/,
  );
  const wrongHeader = makeBuildFixture({ launcherId: "esp32s3-8mb" });
  assert.throws(
    () => validateBootloaderBuild(wrongHeader.descriptor, wrongHeader.files, id),
    /different bootloader ID/,
  );
});

test("uploadBootloaderDir authenticates with Clerk M2M, uploads to presigned R2 URLs, and creates the version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "esphub-bl-upload-"));
  try {
    const { descriptor, files, names } = makeBuildFixture({ version: "deadbeef1234" });
    writeFileSync(join(dir, "build.json"), JSON.stringify(descriptor));
    for (const [key, bytes] of Object.entries(files)) {
      writeFileSync(join(dir, names[key]), bytes);
    }

    const calls = [];
    const stagedBytes = new Map();
    const uploadIds = [randomUUID(), randomUUID(), randomUUID()];
    let createStatus = 201;

    const mockFetch = async (url, init = {}) => {
      const target = String(url);
      calls.push({ url: target, method: init.method, headers: init.headers });

      if (target === "https://clerk.example/v1/m2m_tokens") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer mk_test_secret");
        const body = JSON.parse(init.body);
        assert.equal(body.token_format, "jwt");
        assert.equal(body.seconds_until_expiration, 600);
        return new Response(JSON.stringify({ token: "eyJ.m2m.jwt" }), { status: 200 });
      }

      if (target === "https://api.example/internal/uploads") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer eyJ.m2m.jwt");
        assert.deepEqual(JSON.parse(init.body), { count: 3 });
        return new Response(
          JSON.stringify({
            uploads: uploadIds.map((uid) => ({
              id: uid,
              method: "PUT",
              url: `https://r2.example/esphub-firmware/staging/uploads/${uid}?X-Amz-Signature=abc`,
              headers: { "Content-Type": "application/octet-stream" },
              expires_at: "2026-12-01T00:00:00.000Z",
            })),
          }),
          { status: 201 },
        );
      }

      if (target.startsWith("https://r2.example/esphub-firmware/staging/uploads/")) {
        assert.equal(init.method, "PUT");
        assert.equal(init.headers.Authorization, undefined, "R2 presigned PUT must not carry Clerk auth");
        assert.equal(init.headers["Content-Type"], "application/octet-stream");
        const uid = new URL(target).pathname.split("/").pop();
        stagedBytes.set(uid, Buffer.from(init.body));
        return new Response("", { status: 200 });
      }

      if (target === "https://api.example/internal/bootloaders") {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer eyJ.m2m.jwt");
        const body = JSON.parse(init.body);
        assert.equal(body.id, id);
        assert.equal(body.version, "deadbeef1234");
        assert.deepEqual(Object.keys(body.files.bootloader).sort(), [
          "offset",
          "sha256",
          "size",
          "upload_id",
        ]);
        assert.equal(body.files.bootloader.upload_id, uploadIds[0]);
        assert.equal(body.files.partition_table.upload_id, uploadIds[1]);
        assert.equal(body.files.launcher.upload_id, uploadIds[2]);
        assert.equal(stagedBytes.get(uploadIds[0]).length, files.bootloader.length);
        assert.equal(stagedBytes.get(uploadIds[1]).length, files.partition_table.length);
        assert.equal(stagedBytes.get(uploadIds[2]).length, files.launcher.length);
        return new Response(JSON.stringify({ id: body.id, version: body.version }), {
          status: createStatus,
        });
      }

      throw Error("Unexpected URL: " + target);
    };

    const created = await uploadBootloaderDir({
      id,
      dir,
      machineSecretKey: "mk_test_secret",
      apiUrl: "https://api.example",
      clerkApiUrl: "https://clerk.example",
      fetchImpl: mockFetch,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.version, "deadbeef1234");
    assert.equal(calls.length, 6);

    // Idempotent 200 OK retry succeeds as well.
    createStatus = 200;
    const matched = await uploadBootloaderDir({
      id,
      dir,
      machineSecretKey: "mk_test_secret",
      apiUrl: "https://api.example",
      clerkApiUrl: "https://clerk.example",
      fetchImpl: mockFetch,
    });
    assert.equal(matched.status, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promoteBootloaderVersions fetches one Clerk M2M token and promotes each variant via PUT", async () => {
  let tokenCalls = 0;
  const promoted = [];
  const mockFetch = async (url, init = {}) => {
    const target = String(url);
    if (target === "https://clerk.example/v1/m2m_tokens") {
      tokenCalls++;
      return new Response(JSON.stringify({ token: "eyJ.promote.jwt" }), { status: 200 });
    }
    const match = /^https:\/\/api\.example\/internal\/bootloaders\/([^/]+)\/current$/.exec(target);
    if (match) {
      assert.equal(init.method, "PUT");
      assert.equal(init.headers.Authorization, "Bearer eyJ.promote.jwt");
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { version: "deadbeef1234" });
      promoted.push(match[1]);
      return new Response(
        JSON.stringify({
          id: match[1],
          version: body.version,
          promoted_at: "2026-11-28T02:00:00.000Z",
        }),
        { status: 200 },
      );
    }
    throw Error("Unexpected URL: " + target);
  };

  const results = await promoteBootloaderVersions({
    ids: ["esp32s3-16mb", "esp32c5-16mb"],
    version: "deadbeef1234",
    machineSecretKey: "mk_test_secret",
    apiUrl: "https://api.example",
    clerkApiUrl: "https://clerk.example",
    fetchImpl: mockFetch,
  });
  assert.equal(tokenCalls, 1);
  assert.deepEqual(promoted, ["esp32s3-16mb", "esp32c5-16mb"]);
  assert.equal(results.length, 2);
});
