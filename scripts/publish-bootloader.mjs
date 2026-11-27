// Publish EspHub bootloader sets via Clerk M2M auth and the EspHub internal API:
//   1. POST /internal/uploads                  (request 3 presigned R2 staging PUT URLs)
//   2. PUT  <presigned_url>                    (upload raw binaries directly to R2)
//   3. POST /internal/bootloaders              (create immutable bootloader version)
//   4. PUT  /internal/bootloaders/:id/current  (promote release pointer on main)
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultClerkApiUrl = "https://api.clerk.com";
export const defaultEspHubApiUrl = "https://api.esphub.ai";
export const fileKeys = ["bootloader", "partition_table", "launcher"];

const bootloaderIdPattern = /^[a-z0-9]+-\d+mb(?:-[a-z0-9-]+)?$/;
const versionPattern =
  /^([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?|[0-9a-f]{7,40})$/;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function trimTrailingSlash(url) {
  return url.replace(/\/+$/, "");
}

async function fetchWithRetry(fetchImpl, url, init, { attempts = 3 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, init);
      if (response.status >= 500 && response.status < 600 && attempt < attempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
    }
  }
  throw lastError;
}

async function readErrorSummary(response) {
  const text = await response.text().catch(() => "");
  return text ? `${response.status} ${text.slice(0, 300)}` : String(response.status);
}

// Validate a packaged bootloader directory before uploading to R2 / EspHub API.
export function validateBootloaderBuild(descriptor, files, expectedId) {
  const { id, version } = descriptor ?? {};
  if (id !== expectedId || !bootloaderIdPattern.test(id))
    throw Error("Bootloader descriptor identity mismatch");
  if (typeof version !== "string" || !versionPattern.test(version))
    throw Error("Invalid bootloader version: " + version);
  if (descriptor.chip !== id.split("-", 1)[0])
    throw Error("Bootloader chip mismatch");
  for (const key of ["flash_mode", "flash_size", "flash_freq"]) {
    if (typeof descriptor[key] !== "string" || !descriptor[key])
      throw Error("Missing " + key);
  }
  for (const key of ["app_offset", "nvs_offset", "nvs_size"]) {
    if (!Number.isSafeInteger(descriptor[key]) || descriptor[key] < 0)
      throw Error("Invalid " + key);
  }
  if (descriptor.nvs_size < 1) throw Error("Invalid nvs_size");

  const validatedFiles = {};
  for (const key of fileKeys) {
    const file = descriptor.files?.[key];
    const bytes = files?.[key];
    if (
      !file ||
      !bytes?.length ||
      file.size !== bytes.length ||
      file.sha256 !== sha256(bytes)
    )
      throw Error("Bootloader file does not match its descriptor: " + key);
    if (!Number.isSafeInteger(file.offset) || file.offset < 0)
      throw Error("Invalid offset for " + key);
    validatedFiles[key] = {
      offset: file.offset,
      size: file.size,
      sha256: file.sha256,
    };
  }

  if (
    files.bootloader[0] !== 0xe9 ||
    files.launcher[0] !== 0xe9 ||
    files.partition_table[0] !== 0xaa
  )
    throw Error("Unexpected bootloader set image format");

  // The Launcher accepts an OTA image only with the header of its own bootloader ID.
  const header = Buffer.from(`ESPHUB2/bootloader/${id}\0bootloader-ota-v2\0`);
  if (
    files.launcher.length < 288 + header.length ||
    !Buffer.from(files.launcher.subarray(288, 288 + header.length)).equals(header)
  )
    throw Error("Launcher image belongs to a different bootloader ID");

  if (
    !(
      descriptor.nvs_offset < validatedFiles.launcher.offset &&
      validatedFiles.launcher.offset < descriptor.app_offset
    )
  )
    throw Error("Unexpected partition layout");

  return {
    id,
    version,
    chip: descriptor.chip,
    flash_mode: descriptor.flash_mode,
    flash_size: descriptor.flash_size,
    flash_freq: descriptor.flash_freq,
    app_offset: descriptor.app_offset,
    nvs_offset: descriptor.nvs_offset,
    nvs_size: descriptor.nvs_size,
    files: validatedFiles,
  };
}

export async function fetchClerkM2MToken({
  machineSecretKey,
  clerkApiUrl = defaultClerkApiUrl,
  secondsUntilExpiration = 600,
  fetchImpl = globalThis.fetch,
}) {
  if (!machineSecretKey) throw Error("Missing CLERK_MACHINE_SECRET_KEY");
  const url = `${trimTrailingSlash(clerkApiUrl)}/v1/m2m_tokens`;
  const response = await fetchWithRetry(fetchImpl, url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${machineSecretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      token_format: "jwt",
      seconds_until_expiration: secondsUntilExpiration,
    }),
  });
  if (!response.ok) {
    throw Error(`Clerk M2M token request failed: ${await readErrorSummary(response)}`);
  }
  const body = await response.json();
  if (typeof body?.token !== "string" || !body.token)
    throw Error("Clerk M2M response missing token");
  return body.token;
}

export async function requestStagingUploads({
  apiUrl = defaultEspHubApiUrl,
  token,
  count,
  fetchImpl = globalThis.fetch,
}) {
  const url = `${trimTrailingSlash(apiUrl)}/internal/uploads`;
  const response = await fetchWithRetry(fetchImpl, url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ count }),
  });
  if (!response.ok) {
    throw Error(`POST /internal/uploads failed: ${await readErrorSummary(response)}`);
  }
  const body = await response.json();
  if (!Array.isArray(body?.uploads) || body.uploads.length !== count)
    throw Error(`Expected ${count} staging upload slots from /internal/uploads`);
  return body.uploads;
}

export async function uploadStagedFile({
  upload,
  bytes,
  fetchImpl = globalThis.fetch,
}) {
  const method = upload.method || "PUT";
  const headers = { ...(upload.headers || {}) };
  const response = await fetchWithRetry(fetchImpl, upload.url, {
    method,
    headers,
    body: bytes,
  });
  if (!response.ok) {
    throw Error(`Staging upload ${upload.id} failed: ${await readErrorSummary(response)}`);
  }
}

export async function createBootloaderVersion({
  apiUrl = defaultEspHubApiUrl,
  token,
  payload,
  fetchImpl = globalThis.fetch,
}) {
  const url = `${trimTrailingSlash(apiUrl)}/internal/bootloaders`;
  const response = await fetchWithRetry(fetchImpl, url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (response.status !== 200 && response.status !== 201) {
    throw Error(`POST /internal/bootloaders failed: ${await readErrorSummary(response)}`);
  }
  return { status: response.status, body: await response.json() };
}

export async function promoteBootloaderRelease({
  apiUrl = defaultEspHubApiUrl,
  token,
  id,
  version,
  fetchImpl = globalThis.fetch,
}) {
  if (!bootloaderIdPattern.test(id)) throw Error("Invalid bootloader ID: " + id);
  if (!versionPattern.test(version)) throw Error("Invalid bootloader version: " + version);
  const url = `${trimTrailingSlash(apiUrl)}/internal/bootloaders/${encodeURIComponent(id)}/current`;
  const response = await fetchWithRetry(fetchImpl, url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ version }),
  });
  if (!response.ok) {
    throw Error(`PUT /internal/bootloaders/${id}/current failed: ${await readErrorSummary(response)}`);
  }
  return await response.json();
}

export async function uploadBootloaderDir({
  id,
  dir,
  machineSecretKey,
  apiUrl = defaultEspHubApiUrl,
  clerkApiUrl = defaultClerkApiUrl,
  fetchImpl = globalThis.fetch,
}) {
  const descriptor = JSON.parse(await readFile(join(dir, "build.json"), "utf8"));
  const files = Object.fromEntries(
    await Promise.all(
      fileKeys.map(async (key) => {
        const name = descriptor.files?.[key]?.name;
        if (!name) throw Error("Missing filename in build.json for " + key);
        return [key, await readFile(join(dir, name))];
      }),
    ),
  );
  const validated = validateBootloaderBuild(descriptor, files, id);
  const token = await fetchClerkM2MToken({
    machineSecretKey,
    clerkApiUrl,
    fetchImpl,
  });
  const uploads = await requestStagingUploads({
    apiUrl,
    token,
    count: fileKeys.length,
    fetchImpl,
  });
  const payloadFiles = {};
  for (let i = 0; i < fileKeys.length; i++) {
    const key = fileKeys[i];
    const upload = uploads[i];
    await uploadStagedFile({ upload, bytes: files[key], fetchImpl });
    payloadFiles[key] = {
      upload_id: upload.id,
      offset: validated.files[key].offset,
      size: validated.files[key].size,
      sha256: validated.files[key].sha256,
    };
  }
  const payload = { ...validated, files: payloadFiles };
  return await createBootloaderVersion({ apiUrl, token, payload, fetchImpl });
}

export async function promoteBootloaderVersions({
  ids,
  version,
  machineSecretKey,
  apiUrl = defaultEspHubApiUrl,
  clerkApiUrl = defaultClerkApiUrl,
  fetchImpl = globalThis.fetch,
}) {
  if (!ids.length) throw Error("No bootloader IDs provided to promote");
  const token = await fetchClerkM2MToken({
    machineSecretKey,
    clerkApiUrl,
    fetchImpl,
  });
  const results = [];
  for (const id of ids) {
    results.push(
      await promoteBootloaderRelease({ apiUrl, token, id, version, fetchImpl }),
    );
  }
  return results;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const val = rest[++i];
      if (val === undefined) throw Error("Missing value for --" + key);
      flags[key] = val;
    } else {
      positional.push(arg);
    }
  }
  return { command, flags, positional };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  const machineSecretKey = process.env.CLERK_MACHINE_SECRET_KEY?.trim();
  const apiUrl = process.env.ESPHUB_API_URL?.trim() || defaultEspHubApiUrl;
  const clerkApiUrl = process.env.CLERK_API_URL?.trim() || defaultClerkApiUrl;

  if (command === "upload") {
    const id = flags.id || process.env.BOOTLOADER;
    const dir = flags.dir || (id ? join("dist", id) : "");
    if (!id || !dir) {
      throw Error("Usage: publish-bootloader.mjs upload --id <variant> --dir <dir>");
    }
    const { status, body } = await uploadBootloaderDir({
      id,
      dir,
      machineSecretKey,
      apiUrl,
      clerkApiUrl,
    });
    const verb = status === 201 ? "created" : "matched";
    console.log(`bootloader ${body.id} ${body.version}: ${verb} (${status})`);
  } else if (command === "promote") {
    const version = flags.version || process.env.VERSION;
    const ids = flags["variants-json"]
      ? JSON.parse(flags["variants-json"])
      : positional;
    if (!version || !Array.isArray(ids) || !ids.length) {
      throw Error(
        "Usage: publish-bootloader.mjs promote --version <version> [--variants-json '<json>' | <id>...]",
      );
    }
    const results = await promoteBootloaderVersions({
      ids,
      version,
      machineSecretKey,
      apiUrl,
      clerkApiUrl,
    });
    for (const row of results) {
      console.log(`promoted ${row.id} -> ${row.version} (${row.promoted_at})`);
    }
  } else {
    throw Error("Expected command: upload | promote");
  }
}
