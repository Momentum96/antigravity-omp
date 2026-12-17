import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, getTestTempDir, isBunTestRuntime } from "@oh-my-pi/pi-utils";

/** The native CCPA agent envelope hashes the empty session-source slot with FNV-1a. */
export const NATIVE_EMPTY_SESSION_ID = "-3750763034362895579";

export interface NativeInstallationIdentity {
  readonly machineId: string;
  readonly installationId: string;
  readonly ideInstallationId: string;
}

interface IdentityState {
  version: 1;
  salt: string;
  profiles: Record<string, NativeInstallationIdentity>;
}

interface IdentityCache {
  readonly path: string;
  state: IdentityState;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let cache: IdentityCache | undefined;

function identityPath(): string {
  const override = process.env.AGY_OMP_TELEMETRY_IDENTITY?.trim();
  if (override) return override;
  if (isBunTestRuntime()) return join(getTestTempDir("antigravity-omp-telemetry"), "identity.json");
  return join(getAgentDir(), "antigravity-omp", "telemetry-identity.json");
}

function newInstallationIdentity(): NativeInstallationIdentity {
  return {
    machineId: randomUUID(),
    installationId: randomUUID(),
    ideInstallationId: randomUUID(),
  };
}

function validIdentity(value: unknown): value is NativeInstallationIdentity {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<NativeInstallationIdentity>;
  return typeof candidate.machineId === "string" && UUID_PATTERN.test(candidate.machineId) &&
    typeof candidate.installationId === "string" && UUID_PATTERN.test(candidate.installationId) &&
    typeof candidate.ideInstallationId === "string" && UUID_PATTERN.test(candidate.ideInstallationId);
}

function validState(value: unknown): value is IdentityState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<IdentityState>;
  return candidate.version === 1 && typeof candidate.salt === "string" && /^[0-9a-f]{64}$/.test(candidate.salt) &&
    candidate.profiles !== null && typeof candidate.profiles === "object" &&
    Object.values(candidate.profiles).every(validIdentity);
}

function readIdentity<T>(path: string, valid: (value: unknown) => value is T): T | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!valid(parsed)) throw new Error("Invalid Antigravity wire identity");
    if (process.platform !== "win32" && (statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// Each file is immutable. link publishes a complete file only if absent;
// concurrent creators must use the winner's salt or installation, not their own.
function loadOrCreate<T>(path: string, valid: (value: unknown) => value is T, create: () => T): T {
  const existing = readIdentity(path, valid);
  if (existing !== undefined) return existing;
  const value = create();
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      } finally {
        closeSync(fd);
      }
      linkSync(temporary, path);
    } finally {
      unlinkSync(temporary);
    }
    return value;
  } catch (error) {
    const winner = readIdentity(path, valid);
    if (winner !== undefined) return winner;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EROFS" || code === "EACCES") return value;
    throw error;
  }
}

function loadState(): IdentityState {
  const path = identityPath();
  if (cache?.path === path) return cache.state;
  const state = loadOrCreate<IdentityState>(path, validState, () => ({
    version: 1,
    salt: randomBytes(32).toString("hex"),
    profiles: {},
  }));
  cache = { path, state };
  return state;
}

function profileSlot(profileKey: string): string {
  return createHash("sha256").update(profileKey).digest("hex").slice(0, 32);
}

/** Return a persistent installation profile without storing raw account identifiers. */
export function getInstallationIdentity(profileKey = "default"): NativeInstallationIdentity {
  const state = loadState();
  const slot = profileSlot(profileKey);
  let identity = state.profiles[slot];
  if (!identity) {
    // Honor v1 inline profiles, but publish new slots independently so a stale
    // process never replaces another account's profile with its cached copy.
    const path = join(`${identityPath()}.profiles`, `${slot}.json`);
    identity = loadOrCreate(path, validIdentity, newInstallationIdentity);
    state.profiles[slot] = identity;
  }
  return identity;
}

function uuidV4FromBytes(bytes: Buffer): string {
  const value = Buffer.from(bytes.subarray(0, 16));
  value[6] = ((value[6] ?? 0) & 0x0f) | 0x40;
  value[8] = ((value[8] ?? 0) & 0x3f) | 0x80;
  const hex = value.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Map a host identifier to a deterministic wire-format UUIDv4. */
export function outboundWireUuid(rawId: string, domain = "cascade"): string {
  const digest = createHmac("sha256", Buffer.from(loadState().salt, "hex"))
    .update(`agy-wire:v1:${domain}\0${rawId}`)
    .digest();
  return uuidV4FromBytes(digest);
}

/** Deterministic 32-hex wire value for capture slots that carry a session hash. */
export function wireHash32(rawId: string, domain = "session"): string {
  return createHmac("sha256", Buffer.from(loadState().salt, "hex"))
    .update(`agy-wire:v1:${domain}\0${rawId}`)
    .digest("hex")
    .slice(0, 32);
}

export interface AccountProfileParts {
  accountId?: string | undefined;
  email?: string | undefined;
  credentialId?: number | string | undefined;
  token?: string | undefined;
}

/** Stable account profile key; raw credentials are never persisted in the identity file. */
export function accountProfileKey(parts: AccountProfileParts): string {
  if (parts.accountId) return `account:${parts.accountId}`;
  if (parts.email) return `email:${parts.email.toLowerCase()}`;
  if (parts.credentialId !== undefined) return `credential:${parts.credentialId}`;
  if (parts.token) return `token:${createHash("sha256").update(parts.token).digest("hex")}`;
  return "default";
}
