import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNativeAgyBinaryPath, resolveNativeClientBinary } from "./native-identity";

const python = process.env.PYTHON?.trim() || "python3";
const profileScript = fileURLToPath(new URL("./native-tls-profile/profile.py", import.meta.url));
const platformRoot = process.env.AGY_PLATFORM_BINARIES?.trim();
const originalAgyPath = process.env.PI_AGY_PATH;
let temporary: string | undefined;

afterEach(() => {
  if (originalAgyPath === undefined) delete process.env.PI_AGY_PATH;
  else process.env.PI_AGY_PATH = originalAgyPath;
  if (temporary) rmSync(temporary, { recursive: true, force: true });
  temporary = undefined;
});

function runProfile(binary: string): unknown {
  const result = spawnSync(python, ["-B", profileScript, binary], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr || "TLS profile extraction failed.");
  return JSON.parse(result.stdout);
}

function platformBinaries(): string[] {
  if (!platformRoot || !existsSync(platformRoot)) return [];
  return readdirSync(platformRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(platformRoot, entry.name, entry.name.startsWith("windows") ? "agy.exe" : "agy"))
    .filter((path) => existsSync(path))
    .sort();
}

test("rejects unsupported binary formats loudly", () => {
  temporary = mkdtempSync(join(tmpdir(), "agy-profile-"));
  const path = join(temporary, "not-agy.bin");
  writeFileSync(path, "not an agy binary");
  const result = spawnSync(python, ["-B", profileScript, path], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("unsupported TLS shape: requires Mach-O");
});

test("amd64 scanners skip immediates nested in other instructions", () => {
  const profileDir = fileURLToPath(new URL("./native-tls-profile", import.meta.url));
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(profileDir)})`,
    "from inspect_tls import Amd64Ops",
    "class FakeBinary:",
    "    def raw(self, name):",
    '        return bytes.fromhex("e8 a6 4b bb ff 0f b7 44 24 08 48 ba 04 08 03 04 07 08 05 08 48 89 50 06 66 c7 00 04 09 c7 40 02 05 09 06 09"), 0x1000',
    "ops = Amd64Ops(FakeBinary())",
    "print(json.dumps({",
    '    "movabs": [[pc, reg, hex(v)] for pc, reg, v in ops.movabs("x")],',
    '    "stores": [[pc, hex(v), sz] for pc, v, sz, *_ in ops.imm_stores("x")],',
    "}))",
  ].join("\n");
  const result = spawnSync(python, ["-B", "-c", script], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    movabs: [[0x100a, 2, "0x805080704030804"]],
    stores: [[0x1018, "0x904", 2], [0x101d, "0x9060905", 4]],
  });
});

test("amd64 length decoding covers VEX, EVEX and 16-bit Jcc", () => {
  const profileDir = fileURLToPath(new URL("./native-tls-profile", import.meta.url));
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(profileDir)})`,
    "from inspect_tls import x86_len",
    'cases = ["66 0f 84 00 00", "66 e8 00 00", "c4 41 00 57 ff", "c5 f8 77", "62 f1 7c 48 57 c0"]',
    "print(json.dumps({c: x86_len(bytes.fromhex(c), 0, len(bytes.fromhex(c))) for c in cases}))",
  ].join("\n");
  const result = spawnSync(python, ["-B", "-c", script], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    "66 0f 84 00 00": 5,
    "66 e8 00 00": 4,
    "c4 41 00 57 ff": 5,
    "c5 f8 77": 3,
    "62 f1 7c 48 57 c0": 6,
  });
});

test("amd64 ALPN scanner skips immediates nested in other instructions", () => {
  const profileDir = fileURLToPath(new URL("./native-tls-profile", import.meta.url));
  const script = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(profileDir)})`,
    "from profile import amd64_alpn_tokens",
    'good = bytes.fromhex("66 81 38 68 32 48 b8 68 74 74 70 2f 31 2e 31")',
    'nested = bytes.fromhex("e8 00 48 b8") + b"http/1.1" + bytes.fromhex("c3")',
    "print(json.dumps({'good': amd64_alpn_tokens(good), 'nested': amd64_alpn_tokens(nested)}))",
  ].join("\n");
  const result = spawnSync(python, ["-B", "-c", script], { encoding: "utf8" });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    good: ["h2", "http/1.1"],
    nested: [],
  });
});

test.skipIf(!platformRoot)("extracts identical TLS profiles and identities from all platform binaries", () => {
  const fixtures = platformBinaries();
  expect(fixtures.length).toBeGreaterThan(0);
  const installed = resolveNativeAgyBinaryPath();
  const baselineBinary = installed ?? fixtures[0];
  if (!baselineBinary) throw new Error("No agy binary available for profile baseline.");
  const baseline = runProfile(baselineBinary);
  for (const binary of fixtures) expect(runProfile(binary)).toEqual(baseline);

  process.env.PI_AGY_PATH = fixtures[0];
  const baselineResolved = resolveNativeClientBinary();
  expect(baselineResolved).toBeDefined();
  expect(baselineResolved?.path).toBe(fixtures[0]);
  if (!baselineResolved) throw new Error(`Failed to extract native identity from ${fixtures[0]}.`);
  const baselineIdentity = baselineResolved.identity;
  for (const binary of fixtures) {
    process.env.PI_AGY_PATH = binary;
    const resolved = resolveNativeClientBinary();
    expect(resolved).toBeDefined();
    expect(resolved?.path).toBe(binary);
    expect(resolved?.identity).toEqual(baselineIdentity);
  }
}, 20_000);
