import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNativeAgyBinaryPath } from "./native-identity";

const root = fileURLToPath(new URL(".", import.meta.url));
const profileRoot = join(root, "native-tls-profile");
const binaryName = process.platform === "win32" ? "antigravity-native-http.exe" : "antigravity-native-http";
const goName = process.platform === "win32" ? "go.exe" : "go";
const goOS = process.platform === "win32" ? "windows" : process.platform;
const goArch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
const pythonName = process.platform === "win32" ? "python.exe" : "python3";
const TOOLCHAIN = "go1.27.5";
const MANIFEST_VERSION = 1;
const GO_ENV_TIMEOUT_MS = 60_000;
const SUBPROCESS_TIMEOUT_MS = 5 * 60 * 1000;

interface GoToolchain {
  sourceRoot: string;
  goVersion: string;
  selection: string;
}

interface BinaryIdentity {
  path: string;
  realPath: string;
  dev: string;
  ino: string;
  ctimeNs: string;
  mtimeNs: string;
  size: string;
}

interface BridgeManifest {
  version: number;
  agy: BinaryIdentity;
  codeKey: string;
  profileHash: string;
  buildKey: string;
  binary: string;
}

interface SubprocessOptions {
  cwd?: string;
  env?: typeof process.env;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface SubprocessResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface CodeKeyCache {
  signature: string;
  codeKey: string;
}

const resolvedToolchains = new Map<string, GoToolchain>();
const resolvingToolchains = new Map<string, Promise<GoToolchain | undefined>>();
let codeKeyCache: CodeKeyCache | undefined;
let activeManifest: BridgeManifest | undefined;
const inFlightBuilds = new Map<string, Promise<string | undefined>>();
let buildLifetime = new AbortController();
let agyVersionProbe: { agy: BinaryIdentity; version: Promise<string | undefined> } | undefined;

async function readAgyGoVersion(agy: BinaryIdentity, signal: AbortSignal): Promise<string | undefined> {
  const go = findGo();
  if (!go) return undefined;
  const result = await runSubprocess(go, ["version", "-m", agy.realPath], {
    env: { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off" },
    timeoutMs: GO_ENV_TIMEOUT_MS,
    signal,
  });
  if (result.status !== 0) return undefined;
  const prefix = agy.realPath + ": ";
  if (!result.stdout.startsWith(prefix)) return undefined;
  const match = /^(go1\.\d+(?:\.\d+|(?:rc|beta)\d+)?(?:-[\w.-]+)?)(?=\s|$)/.exec(result.stdout.slice(prefix.length));
  return match?.[1];
}

function cachedGoToolchain(version: string): boolean {
  const goPath = process.env.GOPATH?.split(delimiter)[0] || join(homedir(), "go");
  const moduleCache = process.env.GOMODCACHE || join(goPath, "pkg", "mod");
  const root = join(moduleCache, "golang.org", `toolchain@v0.0.1-${version}.${goOS}-${goArch}`);
  return existsSync(join(root, "bin", goName));
}

async function selectedGoToolchain(
  agy: BinaryIdentity,
  verbose: boolean,
  signal: AbortSignal,
): Promise<GoToolchain | undefined> {
  const override = process.env.PI_AGY_GO_TOOLCHAIN?.trim();
  if (override) return resolveGoToolchain(verbose, override, signal);
  // Bridge resolution runs on every request. Share the static probe, not the
  // cache lookup: a matching compiler can be installed between requests.
  if (!agyVersionProbe || !sameIdentity(agyVersionProbe.agy, agy)) {
    agyVersionProbe = { agy, version: readAgyGoVersion(agy, signal) };
  }
  const probe = agyVersionProbe;
  const agyGo = await probe.version;
  if (!agyGo && agyVersionProbe === probe) agyVersionProbe = undefined;
  if (signal.aborted) return undefined;
  if (agyGo && agyGo !== TOOLCHAIN && cachedGoToolchain(agyGo)) {
    const matching = await resolveGoToolchain(verbose, agyGo, signal);
    if (signal.aborted) return undefined;
    if (matching && `go${matching.goVersion}` === agyGo) return matching;
  }
  if (verbose && agyGo !== TOOLCHAIN) {
    const reason = agyGo ? `Selected agy embeds ${agyGo}, unavailable locally` : "Could not determine agy's Go version";
    console.error(`${reason}; falling back to ${TOOLCHAIN}.`);
  }
  return resolveGoToolchain(verbose, TOOLCHAIN, signal);
}

function findGo(): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, goName);
    if (existsSync(candidate)) return candidate;
  }
  const fallbacks = process.platform === "win32"
    ? [
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Go", "bin", goName),
        join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "Go", "bin", goName),
      ]
    : ["/opt/homebrew/bin/go", "/usr/local/go/bin/go", "/usr/local/bin/go"];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function findPython(): string | undefined {
  const override = process.env.PYTHON?.trim();
  if (override && existsSync(override)) return override;
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, pythonName);
    if (existsSync(candidate)) return candidate;
  }
  const fallbacks = process.platform === "win32"
    ? []
    : ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function cgoEnabled(): "0" | "1" {
  return process.platform === "linux" ? "1" : "0";
}

function killSubprocessTree(child: ChildProcess): void {
  if (child.exitCode != null || child.signalCode != null) return;
  const pid = child.pid;
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall back to signaling the direct child.
    }
  }
  try {
    child.kill("SIGKILL");
    return;
  } catch {
    // Fall through to the default signal.
  }
  try {
    child.kill();
  } catch {
    // The process is already gone.
  }
}

function collectSubprocess(
  child: ChildProcess,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SubprocessResult> {
  const { promise, resolve } = Promise.withResolvers<SubprocessResult>();
  let stdout = "";
  let stderr = "";
  let settled = false;
  let onAbort: (() => void) | undefined;
  const finish = (status: number | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    resolve({ status, stdout, stderr });
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  child.once("error", (error) => {
    if (!stderr) stderr = error.message;
    finish(null);
  });
  child.once("close", (code) => {
    finish(code);
  });
  let timer = setTimeout(() => {
    killSubprocessTree(child);
    finish(null);
  }, timeoutMs);
  timer.unref();
  onAbort = () => {
    clearTimeout(timer);
    killSubprocessTree(child);
    // Let the close event settle the result so callers resume after the child is gone.
    timer = setTimeout(() => {
      finish(null);
    }, 1000);
    timer.unref();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return promise;
}

function runSubprocess(
  command: string,
  args: string[],
  options: SubprocessOptions = {},
): Promise<SubprocessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ status: null, stdout: "", stderr: "" });
  }
  try {
    const child = spawn(command, args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    return collectSubprocess(child, options.timeoutMs ?? SUBPROCESS_TIMEOUT_MS, options.signal);
  } catch (error) {
    return Promise.resolve({
      status: null,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    });
  }
}

function cacheBase(): string {
  if (process.env.XDG_CACHE_HOME) return process.env.XDG_CACHE_HOME;
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches");
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  }
  return join(homedir(), ".cache");
}

function bridgeCacheRoot(): string {
  return join(cacheBase(), "antigravity-omp", "native-bridge");
}

function manifestPath(): string {
  return join(bridgeCacheRoot(), "current.json");
}

function readManifest(): BridgeManifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath(), "utf8")) as Partial<BridgeManifest>;
    if (parsed.version !== MANIFEST_VERSION) return undefined;
    if (!parsed.agy || !parsed.binary || !parsed.codeKey || !parsed.profileHash || !parsed.buildKey) return undefined;
    return parsed as BridgeManifest;
  } catch {
    return undefined;
  }
}

function writeManifest(manifest: BridgeManifest): void {
  const path = manifestPath();
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify(manifest)}\n`);
  renameSync(temporary, path);
}

function selectedAgyIdentity(): BinaryIdentity | undefined {
  const candidate = resolveNativeAgyBinaryPath();
  if (!candidate) return undefined;
  try {
    const realPath = realpathSync(candidate);
    const stat = statSync(realPath, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      path: candidate,
      realPath,
      dev: String(stat.dev),
      ino: String(stat.ino),
      ctimeNs: String(stat.ctimeNs),
      mtimeNs: String(stat.mtimeNs),
      size: String(stat.size),
    };
  } catch {
    return undefined;
  }
}

function sameIdentity(left: BinaryIdentity, right: BinaryIdentity): boolean {
  return (
    left.path === right.path &&
    left.realPath === right.realPath &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.size === right.size
  );
}

async function resolveGoToolchain(
  verbose: boolean,
  selection: string,
  signal: AbortSignal,
): Promise<GoToolchain | undefined> {
  const { PATH, GOROOT, GOMODCACHE, GOPATH, GOENV } = process.env;
  const key = JSON.stringify([selection, PATH, GOROOT, GOMODCACHE, GOPATH, GOENV]);
  const resolved = resolvedToolchains.get(key);
  if (resolved && existsSync(join(resolved.sourceRoot, "bin", goName))) return resolved;
  const resolving = resolvingToolchains.get(key);
  if (resolving) return resolving;
  let pending: Promise<GoToolchain | undefined>;
  pending = resolveGoToolchainOnce(verbose, selection, signal)
    .then((toolchain) => {
      if (toolchain && !signal.aborted) resolvedToolchains.set(key, toolchain);
      return toolchain;
    })
    .finally(() => {
      if (resolvingToolchains.get(key) === pending) resolvingToolchains.delete(key);
    });
  resolvingToolchains.set(key, pending);
  return pending;
}

async function resolveGoToolchainOnce(
  verbose: boolean,
  selection: string,
  signal: AbortSignal,
): Promise<GoToolchain | undefined> {
  const go = findGo();
  if (!go) {
    if (verbose) console.error("Go toolchain not found.");
    return undefined;
  }
  const toolchainEnv = {
    ...process.env,
    GOTOOLCHAIN: selection,
    GOPROXY: "off",
    GONOPROXY: "none",
  };
  const gorootResult = await runSubprocess(go, ["env", "GOROOT"], {
    env: toolchainEnv,
    timeoutMs: GO_ENV_TIMEOUT_MS,
    signal,
  });
  if (signal.aborted) return undefined;
  if (gorootResult.status !== 0) {
    if (verbose) console.error(gorootResult.stderr.trim() || `Could not resolve GOROOT for ${selection}.`);
    return undefined;
  }
  const versionResult = await runSubprocess(go, ["env", "GOVERSION"], {
    env: toolchainEnv,
    timeoutMs: GO_ENV_TIMEOUT_MS,
    signal,
  });
  if (signal.aborted) return undefined;
  if (versionResult.status !== 0) {
    if (verbose) console.error(versionResult.stderr.trim() || "Could not resolve Go version.");
    return undefined;
  }
  const sourceRoot = gorootResult.stdout.trim();
  if (!sourceRoot || !existsSync(join(sourceRoot, "bin", goName))) {
    if (verbose) console.error(`Go toolchain at ${sourceRoot} has no ${goName} binary.`);
    return undefined;
  }
  if (signal.aborted) return undefined;
  return {
    sourceRoot,
    goVersion: versionResult.stdout.trim().replace(/^go/, ""),
    selection,
  };
}

function currentCodeKey(toolchain: GoToolchain): string {
  const files = [
    join(root, "build-native-http.ts"),
    join(root, "native-identity.ts"),
    join(root, "native-http", "main.go"),
    join(root, "native-http", "profile_alpn.go"),
    join(root, "native-http", "go.mod"),
    join(profileRoot, "inspect_tls.py"),
    join(profileRoot, "profile.py"),
    join(profileRoot, "generate.py"),
  ];
  const keyInputs = {
    toolchain: toolchain.selection,
    goVersion: toolchain.goVersion,
    goRoot: toolchain.sourceRoot,
    platform: process.platform,
    arch: process.arch,
  };
  const stats = files.map((path) => {
    const stat = statSync(path, { bigint: true });
    return [
      path.slice(root.length),
      String(stat.dev),
      String(stat.ino),
      String(stat.ctimeNs),
      String(stat.mtimeNs),
      String(stat.size),
    ];
  });
  const signature = sha256(JSON.stringify({ ...keyInputs, stats }));
  if (codeKeyCache?.signature === signature) return codeKeyCache.codeKey;
  const hashes = files.map((path) => [path.slice(root.length), sha256(readFileSync(path))]);
  const codeKey = sha256(JSON.stringify({
    ...keyInputs,
    flags: `GOEXPERIMENT=boringcrypto,CGO_ENABLED=${cgoEnabled()},GOTOOLCHAIN=local,GOPROXY=off`,
    hashes,
  }));
  codeKeyCache = { signature, codeKey };
  return codeKey;
}

async function performNativeHttpBuild(
  verbose: boolean,
  agy: BinaryIdentity,
  toolchain: GoToolchain,
  codeKey: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    if (signal.aborted) return undefined;
    if (
      activeManifest &&
      activeManifest.codeKey === codeKey &&
      sameIdentity(activeManifest.agy, agy) &&
      existsSync(activeManifest.binary)
    ) {
      return activeManifest.binary;
    }
    const stored = readManifest();
    if (
      stored &&
      stored.codeKey === codeKey &&
      sameIdentity(stored.agy, agy) &&
      existsSync(stored.binary)
    ) {
      activeManifest = stored;
      return stored.binary;
    }

    const python = findPython();
    if (!python) {
      if (verbose) console.error("Python 3 is required for static agy TLS profile extraction.");
      return undefined;
    }
    const cacheRoot = bridgeCacheRoot();
    mkdirSync(cacheRoot, { recursive: true });
    const workDirectory = mkdtempSync(join(cacheRoot, "work-"));
    try {
      const generated = await runSubprocess(
        python,
        ["-B", join(profileRoot, "generate.py"), agy.realPath, toolchain.sourceRoot, workDirectory],
        { signal },
      );
      if (signal.aborted) return undefined;
      if (generated.status !== 0) {
        if (verbose) console.error(generated.stderr.trim() || generated.stdout.trim() || "TLS profile extraction failed.");
        return undefined;
      }
      const after = selectedAgyIdentity();
      if (!after || !sameIdentity(after, agy)) {
        if (verbose) console.error("Selected agy binary changed during TLS profile extraction.");
        return undefined;
      }
      if (currentCodeKey(toolchain) !== codeKey) {
        if (verbose) console.error("Bridge source code changed during TLS profile extraction.");
        return undefined;
      }
      if (signal.aborted) return undefined;
      const profile = readFileSync(join(workDirectory, "profile.json"));
      const profileHash = sha256(profile);
      const buildKey = sha256(JSON.stringify({ profileHash, codeKey }));
      const buildDirectory = join(cacheRoot, "builds", buildKey);
      const binaryPath = join(buildDirectory, binaryName);
      if (!existsSync(binaryPath)) {
        const temporaryBinary = join(workDirectory, binaryName);
        const build = await runSubprocess(
          join(toolchain.sourceRoot, "bin", goName),
          [
            "build",
            `-overlay=${join(workDirectory, "overlay.json")}`,
            "-o",
            temporaryBinary,
            ".",
          ],
          {
            cwd: join(root, "native-http"),
            env: {
              ...process.env,
              GOROOT: toolchain.sourceRoot,
              GOTOOLCHAIN: "local",
              GOMODCACHE: join(cacheRoot, "gomodcache"),
              GOOS: goOS,
              GOARCH: goArch,
              GOEXPERIMENT: "boringcrypto",
              CGO_ENABLED: cgoEnabled(),
              GOPROXY: "off",
            },
            signal,
          },
        );
        if (signal.aborted) return undefined;
        if (build.status !== 0 || !existsSync(temporaryBinary)) {
          if (verbose) console.error(build.stderr.trim() || "Go bridge build failed.");
          return undefined;
        }
        const afterBuild = selectedAgyIdentity();
        if (!afterBuild || !sameIdentity(afterBuild, agy)) {
          if (verbose) console.error("Selected agy binary changed during Go bridge build.");
          return undefined;
        }
        if (currentCodeKey(toolchain) !== codeKey) {
          if (verbose) console.error("Bridge source code changed during Go bridge build.");
          return undefined;
        }
        if (signal.aborted) return undefined;
        chmodSync(temporaryBinary, 0o755);
        mkdirSync(buildDirectory, { recursive: true });
        renameSync(temporaryBinary, binaryPath);
        writeFileSync(join(buildDirectory, "profile.json"), profile);
      }
      const finalIdentity = selectedAgyIdentity();
      if (!finalIdentity || !sameIdentity(finalIdentity, agy)) {
        if (verbose) console.error("Selected agy binary changed before publishing the bridge binary.");
        return undefined;
      }
      if (currentCodeKey(toolchain) !== codeKey) {
        if (verbose) console.error("Bridge source code changed before publishing the bridge binary.");
        return undefined;
      }
      if (signal.aborted) return undefined;
      const manifest: BridgeManifest = {
        version: MANIFEST_VERSION,
        agy,
        codeKey,
        profileHash,
        buildKey,
        binary: binaryPath,
      };
      writeManifest(manifest);
      activeManifest = manifest;
      return binaryPath;
    } finally {
      rmSync(workDirectory, { recursive: true, force: true });
    }
  } catch (error) {
    if (verbose) console.error(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/**
 * Extract the selected agy binary's TLS profile statically and build (or reuse)
 * a BoringCrypto Go bridge matching it. Rebuilds whenever the selected agy
 * binary or the extractor/bridge sources change.
 */
export function buildNativeHttpBinary(verbose = false): Promise<string | undefined> {
  return startNativeHttpBuild(verbose);
}

async function startNativeHttpBuild(verbose: boolean): Promise<string | undefined> {
  const signal = buildLifetime.signal;
  try {
    const agy = selectedAgyIdentity();
    if (!agy) {
      if (verbose) console.error("No readable agy binary found for TLS profile extraction.");
      return undefined;
    }
    if (signal.aborted) return undefined;
    const toolchain = await selectedGoToolchain(agy, verbose, signal);
    if (signal.aborted) return undefined;
    if (!toolchain) return undefined;
    const current = selectedAgyIdentity();
    if (!current || !sameIdentity(current, agy)) {
      if (verbose) console.error("Selected agy binary changed during Go toolchain resolution.");
      return undefined;
    }
    const codeKey = currentCodeKey(toolchain);
    const key = JSON.stringify({ agy, codeKey, toolchain: toolchain.selection });
    const existing = inFlightBuilds.get(key);
    if (existing) return existing;
    let pending: Promise<string | undefined>;
    pending = performNativeHttpBuild(verbose, agy, toolchain, codeKey, signal).finally(() => {
      if (inFlightBuilds.get(key) === pending) inFlightBuilds.delete(key);
    });
    inFlightBuilds.set(key, pending);
    return pending;
  } catch (error) {
    if (verbose) console.error(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** Cancel every in-flight toolchain resolution and build shared by the current lifetime. */
export function cancelNativeHttpBuilds(): void {
  const previous = buildLifetime;
  buildLifetime = new AbortController();
  previous.abort();
  agyVersionProbe = undefined;
  inFlightBuilds.clear();
  resolvingToolchains.clear();
}

if (import.meta.main) {
  const binary = await buildNativeHttpBinary(true);
  if (!binary) process.exit(1);
  console.log(binary);
}
