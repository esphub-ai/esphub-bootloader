import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const variantPattern = /^([a-z0-9]+)-(\d+)mb(?:-[a-z0-9-]+)?$/;
export const versionPattern =
  /^([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?|[0-9a-f]{7,40})$/;

const sharedInputs = [
  "common/**",
  "sdkconfig.common",
  "sdk.version",
  "scripts/build-bootloader.sh",
  "scripts/package-bootloader.py",
  ".github/workflows/bootloader.yml",
];

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function containerForTarget(target) {
  if (target === "esp32s31") return "espressif/idf:v6.1.1";
  if (target === "esp32c5" || target === "esp32c61" || target === "esp32p4")
    return "espressif/idf:v5.5.4";
  return "espressif/idf:v5.4.1";
}

export function discoverBootloaders(ref, cwd = process.cwd()) {
  if (!ref || /^0+$/.test(ref)) return {};
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  let tree;
  try {
    tree = git("ls-tree", "-r", "-z", ref);
  } catch {
    return {};
  }
  const files = new Map(
    tree
      .split("\0")
      .filter(Boolean)
      .map((row) => {
        const sep = row.indexOf("\t");
        return [row.slice(sep + 1), row.slice(0, sep)];
      }),
  );
  const matching = (patterns) =>
    [...files]
      .filter(
        ([file]) =>
          !file.endsWith(".md") &&
          patterns.some((pattern) => matchesGlob(file, pattern)),
      )
      .sort(([a], [b]) => a.localeCompare(b));

  const variants = {};
  for (const path of [...files.keys()].sort()) {
    const match = /^variants\/([^/]+)\/sdkconfig\.defaults$/.exec(path);
    if (!match) continue;
    const variant = match[1];
    const parsed = variantPattern.exec(variant);
    if (!parsed) throw Error("Invalid bootloader variant directory: " + variant);
    const [, target, flash] = parsed;
    if (Number(flash) < 4)
      throw Error("EspHub requires at least 4 MiB Flash: " + path);
    const partition = `partitions/${flash}mb.csv`;
    if (!files.has(partition))
      throw Error(`Missing partition table ${partition} for ${variant}`);
    const container = containerForTarget(target);
    const sources = matching([
      ...sharedInputs,
      `variants/${variant}/**`,
      partition,
    ]);
    variants[variant] = {
      variant,
      target,
      flashMb: Number(flash),
      container,
      fingerprint: digest([variant, container, sources]),
    };
  }
  return variants;
}

export function resolveVersion({ eventName, refType, refName, headSha, inputVersion }) {
  if (inputVersion) {
    const trimmed = inputVersion.trim();
    if (!versionPattern.test(trimmed))
      throw Error("Invalid version override: " + trimmed);
    return trimmed;
  }
  if (eventName === "push" && refType === "tag") {
    const match = /^v([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/.exec(refName ?? "");
    if (!match) throw Error("Release tag must match vX.Y.Z: " + refName);
    return match[1];
  }
  if (!/^[0-9a-f]{40}$/.test(headSha ?? ""))
    throw Error("Expected 40-character lowercase git SHA");
  return headSha.slice(0, 12);
}

export function selectVariants({
  eventName,
  ref,
  refType,
  before,
  after,
  inputVariant,
}) {
  const allNames = Object.keys(after).sort();
  if (eventName === "workflow_dispatch") {
    const chosen = (inputVariant ?? "").trim();
    if (chosen) {
      if (!Object.hasOwn(after, chosen))
        throw Error("Unknown bootloader variant: " + chosen);
      return [after[chosen]];
    }
    return allNames.map((name) => after[name]);
  }
  if (eventName === "push" && refType === "tag") {
    return allNames.map((name) => after[name]);
  }
  if (!Object.keys(before).length) {
    return allNames.map((name) => after[name]);
  }
  return allNames
    .filter((name) => before[name]?.fingerprint !== after[name].fingerprint)
    .map((name) => after[name]);
}

export function shouldPromote({ eventName, ref, refType, inputPromote, selectedCount }) {
  if (selectedCount === 0) return false;
  if (eventName === "push" && (ref === "refs/heads/main" || refType === "tag"))
    return true;
  if (eventName === "workflow_dispatch" && ref === "refs/heads/main")
    return inputPromote === true || inputPromote === "true";
  return false;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const event = process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const eventName = process.env.GITHUB_EVENT_NAME ?? "push";
  const ref = process.env.GITHUB_REF ?? "refs/heads/main";
  const refType = process.env.GITHUB_REF_TYPE ?? "branch";
  const refName = process.env.GITHUB_REF_NAME ?? "main";
  const headSha = event.pull_request?.head?.sha || process.env.GITHUB_SHA;
  const beforeRef =
    eventName === "pull_request"
      ? event.pull_request?.base?.sha
      : event.before;

  const after = discoverBootloaders(headSha);
  const before =
    eventName === "workflow_dispatch" || refType === "tag"
      ? {}
      : discoverBootloaders(beforeRef);

  const selected = selectVariants({
    eventName,
    ref,
    refType,
    before,
    after,
    inputVariant: event.inputs?.variant,
  });
  const version = resolveVersion({
    eventName,
    refType,
    refName,
    headSha,
    inputVersion: event.inputs?.version,
  });
  const promote = shouldPromote({
    eventName,
    ref,
    refType,
    inputPromote: event.inputs?.promote,
    selectedCount: selected.length,
  });
  const sdkTag = readFileSync("sdk.version", "utf8").trim();
  if (!sdkTag) throw Error("Missing SDK tag in sdk.version");

  const variantIds = selected.map((v) => v.variant);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [
        `variants=${JSON.stringify(selected)}`,
        `variant_ids=${JSON.stringify(variantIds)}`,
        `version=${version}`,
        `promote=${promote}`,
        `sdk_tag=${sdkTag}`,
      ].join("\n") + "\n",
    );
  }
  console.log(
    selected.length
      ? `Plan (${version}, promote=${promote}, sdk=${sdkTag}): ${variantIds.join(", ")}`
      : `Plan (${version}, promote=false, sdk=${sdkTag}): no bootloader inputs changed`,
  );
}
