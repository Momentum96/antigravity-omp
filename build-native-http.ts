import { spawnSync } from "node:child_process";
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
const pythonName = process.platform === "win32" ? "python.exe" : "python3";
const TOOLCHAIN = "go1.27.5";
const MANIFEST_VERSION = 1;

interface GoToolchain {
  sourceRoot: string;
  goVersion: string;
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

let resolvedToolchain: GoToolchain | undefined;
let computedCodeKey: string | undefined;
let activeManifest: BridgeManifest | undefined;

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

function resolveGoToolchain(verbose: boolean): GoToolchain | undefined {
  if (resolvedToolchain) return resolvedToolchain;
  const go = findGo();
  if (!go) {
    if (verbose) console.error("Go toolchain not found.");
    return undefined;
  }
  const toolchainEnv = {
    ...process.env,
    GOTOOLCHAIN: process.env.PI_AGY_GO_TOOLCHAIN ?? TOOLCHAIN,
  };
  const gorootResult = spawnSync(go, ["env", "GOROOT"], {
    env: toolchainEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (gorootResult.status !== 0) {
    if (verbose) console.error(gorootResult.stderr || "Could not resolve Go 1.27.5 GOROOT.");
    return undefined;
  }
  const versionResult = spawnSync(go, ["env", "GOVERSION"], {
    env: toolchainEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (versionResult.status !== 0) {
    if (verbose) console.error(versionResult.stderr || "Could not resolve Go version.");
    return undefined;
  }
  const sourceRoot = gorootResult.stdout.trim();
  if (!existsSync(join(sourceRoot, "bin", goName))) {
    if (verbose) console.error(`Go toolchain at ${sourceRoot} has no ${goName} binary.`);
    return undefined;
  }
  resolvedToolchain = {
    sourceRoot,
    goVersion: versionResult.stdout.trim().replace(/^go/, ""),
  };
  return resolvedToolchain;
}

function currentCodeKey(toolchain: GoToolchain): string {
  if (computedCodeKey) return computedCodeKey;
  const files = [
    join(root, "build-native-http.ts"),
    join(root, "native-identity.ts"),
    join(root, "native-http", "main.go"),
    join(root, "native-http", "go.mod"),
    join(profileRoot, "inspect_tls.py"),
    join(profileRoot, "profile.py"),
    join(profileRoot, "shape.py"),
    join(profileRoot, "generate.py"),
    join(profileRoot, "shapes-arm64.json"),
    join(profileRoot, "shapes-amd64.json"),
  ];
  const hashes = files.map((path) => [path.slice(root.length), sha256(readFileSync(path))]);
  computedCodeKey = sha256(JSON.stringify({
    toolchain: process.env.PI_AGY_GO_TOOLCHAIN ?? TOOLCHAIN,
    goVersion: toolchain.goVersion,
    platform: process.platform,
    arch: process.arch,
    flags: `GOEXPERIMENT=boringcrypto,CGO_ENABLED=${cgoEnabled()},GOTOOLCHAIN=local,GOPROXY=off`,
    hashes,
  }));
  return computedCodeKey;
}

/**
 * Extract the selected agy binary's TLS profile statically and build (or reuse)
 * a BoringCrypto Go bridge matching it. Rebuilds whenever the selected agy
 * binary or the extractor/bridge sources change.
 */
export function buildNativeHttpBinary(verbose = false): string | undefined {
  try {
    const agy = selectedAgyIdentity();
    if (!agy) {
      if (verbose) console.error("No readable agy binary found for TLS profile extraction.");
      return undefined;
    }
    const toolchain = resolveGoToolchain(verbose);
    if (!toolchain) return undefined;
    const codeKey = currentCodeKey(toolchain);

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
      const generated = spawnSync(
        python,
        ["-B", join(profileRoot, "generate.py"), agy.realPath, toolchain.sourceRoot, workDirectory],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      if (generated.status !== 0) {
        if (verbose) console.error(generated.stderr.trim() || generated.stdout.trim() || "TLS profile extraction failed.");
        return undefined;
      }
      const after = selectedAgyIdentity();
      if (!after || !sameIdentity(after, agy)) {
        if (verbose) console.error("Selected agy binary changed during TLS profile extraction.");
        return undefined;
      }
      const profile = readFileSync(join(workDirectory, "profile.json"));
      const profileHash = sha256(profile);
      const buildKey = sha256(JSON.stringify({ profileHash, codeKey }));
      const buildDirectory = join(cacheRoot, "builds", buildKey);
      const binaryPath = join(buildDirectory, binaryName);
      if (!existsSync(binaryPath)) {
        mkdirSync(buildDirectory, { recursive: true });
        const temporaryBinary = join(workDirectory, binaryName);
        const build = spawnSync(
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
              GOOS: process.platform === "win32" ? "windows" : process.platform,
              GOARCH: process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch,
              GOEXPERIMENT: "boringcrypto",
              CGO_ENABLED: cgoEnabled(),
              GOPROXY: "off",
            },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        if (build.status !== 0 || !existsSync(temporaryBinary)) {
          if (verbose) console.error(build.stderr.trim() || "Go bridge build failed.");
          return undefined;
        }
        chmodSync(temporaryBinary, 0o755);
        renameSync(temporaryBinary, binaryPath);
        writeFileSync(join(buildDirectory, "profile.json"), profile);
      }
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

if (import.meta.main) {
  const binary = buildNativeHttpBinary(true);
  if (!binary) process.exit(1);
  console.log(binary);
}
