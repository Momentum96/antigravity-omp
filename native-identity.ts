import { closeSync, openSync, readSync, readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface NativeClientIdentity {
  version: string;
  cl: string;
}

export interface NativeClientBinary {
  path: string;
  identity: NativeClientIdentity;
}

// Used only when no readable local agy binary can be located. Keep in sync
// with the newest audited consumer identity when updating this fallback.
const FALLBACK_IDENTITY: NativeClientIdentity = {
  version: "1.6.0",
  cl: "1046865824",
};

const CHUNK_BYTES = 4 * 1024 * 1024;
// The version sits up to ~540 bytes before the anchor in agy 1.6.0, so the
// overlap must cover the whole lookback window plus the anchor itself.
const VERSION_LOOKBACK_BYTES = 1024;
const OVERLAP_BYTES = VERSION_LOOKBACK_BYTES + 128;

// The embedded CLI version is a standalone string literal followed by a
// NUL-aligned string table; the build changelist also appears as a source path.
const VERSION_MARKER = "\n\u0000\u0000";
// agy 1.5.x places the version directly before
// `\r\x1a ,9F<SCRIPT<IFRAMERar!`; agy 1.6.0 splits that table, leaving the
// version separated from `<SCRIPT<IFRAMERar!` by binary table data.
const VERSION_ANCHOR = "<SCRIPT<IFRAMERar!";
const ANCHORED_VERSION_PATTERN = /(?<![0-9.])([0-9]+\.[0-9]+\.[0-9]+)\n/g;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const CL_PATTERNS = [
  /googlefile:\/google_src\/files\/([0-9]+)\/depot\/google3/,
  /changelist ([0-9]+) with baseline [0-9]+ in a mint client/,
];

function extractAnchoredVersion(text: string): string | undefined {
  let anchor = text.indexOf(VERSION_ANCHOR);
  while (anchor !== -1) {
    const window = text.slice(Math.max(0, anchor - VERSION_LOOKBACK_BYTES), anchor);
    ANCHORED_VERSION_PATTERN.lastIndex = 0;
    let candidate: string | undefined;
    for (let match = ANCHORED_VERSION_PATTERN.exec(window); match; match = ANCHORED_VERSION_PATTERN.exec(window)) {
      const version = match[1];
      if (version && window.charCodeAt(match.index + match[0].length) === 0 && SEMVER_PATTERN.test(version)) {
        candidate = version;
      }
    }
    if (candidate) return candidate;
    anchor = text.indexOf(VERSION_ANCHOR, anchor + VERSION_ANCHOR.length);
  }
  return undefined;
}

function extractVersion(text: string): string | undefined {
  let marker = text.indexOf(VERSION_MARKER);
  while (marker !== -1) {
    let start = marker;
    while (start > 0 && /[0-9.]/.test(text.charAt(start - 1))) start--;
    const candidate = text.slice(start, marker);
    if (SEMVER_PATTERN.test(candidate)) return candidate;
    marker = text.indexOf(VERSION_MARKER, marker + VERSION_MARKER.length);
  }
  return undefined;
}

const cache = new Map<string, { statKey: string; identity: NativeClientIdentity }>();
const maxCacheEntries = 8;

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number(part));
  const right = b.split(".").map((part) => Number(part));
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function managedBinaries(): string[] {
  const root = join(homedir(), ".omp", "antigravity-cli", "bin");
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && /^[0-9]+\./.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareVersions)
    .reverse()
    .map((version) => join(root, version, process.platform === "win32" ? "agy.exe" : "agy"));
}

function binaryCandidates(): string[] {
  const override = process.env.PI_AGY_PATH?.trim();
  if (override) return [override];
  const names = [process.platform === "win32" ? "agy.exe" : "agy"];
  const candidates: string[] = [];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    for (const name of names) candidates.push(join(directory, name));
  }
  const home = homedir();
  for (const name of names) {
    candidates.push(join(home, ".local", "bin", name));
    candidates.push(join("/opt/homebrew/bin", name));
    candidates.push(join("/usr/local/bin", name));
  }
  candidates.push(...managedBinaries());
  return [...new Set(candidates)];
}

function readIdentityFromBinary(path: string): NativeClientIdentity | undefined {
  let fd: number | undefined;
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    const statKey = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
    const cached = cache.get(path);
    if (cached?.statKey === statKey) return cached.identity;

    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES + OVERLAP_BYTES);
    let carry = 0;
    let offset = 0;
    let version: string | undefined;
    let anchoredVersion: string | undefined;
    let cl: string | undefined;
    for (;;) {
      const bytesRead = readSync(fd, buffer, carry, CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const length = carry + bytesRead;
      const text = buffer.subarray(0, length).toString("latin1");
      if (!anchoredVersion) anchoredVersion = extractAnchoredVersion(text);
      if (!version) version = extractVersion(text);
      if (!cl) {
        for (const pattern of CL_PATTERNS) {
          cl = pattern.exec(text)?.[1];
          if (cl) break;
        }
      }
      if (anchoredVersion && cl) break;
      const nextCarry = Math.min(length, OVERLAP_BYTES);
      buffer.copy(buffer, 0, length - nextCarry, length);
      carry = nextCarry;
      if (bytesRead < CHUNK_BYTES) break;
    }
    version = anchoredVersion ?? version;
    if (!version || !cl) return undefined;
    const identity: NativeClientIdentity = { version, cl };
    if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value ?? "");
    cache.set(path, { statKey, identity });
    return identity;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Resolve the selected agy binary and its consumer identity from the installed CLI. */
export function resolveNativeClientBinary(): NativeClientBinary | undefined {
  for (const candidate of binaryCandidates()) {
    const identity = readIdentityFromBinary(candidate);
    if (identity) return { path: candidate, identity };
  }
  return undefined;
}

/** Resolve the consumer identity from the installed agy binary, with env override and last-known fallback. */
export function resolveNativeClientIdentity(): NativeClientIdentity {
  return resolveNativeClientBinary()?.identity ?? FALLBACK_IDENTITY;
}

/** Resolve the selected agy binary path without executing it. */
export function resolveNativeAgyBinaryPath(): string | undefined {
  return resolveNativeClientBinary()?.path;
}

/** Native consumer User-Agent format: antigravity/<variant>/<version> (...) */
export function formatAntigravityUserAgent(identity: NativeClientIdentity): string {
  const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const attributes = [
    "aidev_client",
    `os_type=${os}`,
    `arch=${arch}`,
    `cl=${identity.cl}`,
    "auth_method=consumer",
  ];
  return `antigravity/cli/${identity.version} (${attributes.join("; ")})`;
}
