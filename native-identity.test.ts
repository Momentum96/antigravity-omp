import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityUserAgent } from "./auth";

const originalAgyPath = process.env.PI_AGY_PATH;
let directory: string | undefined;

afterEach(() => {
  if (originalAgyPath === undefined) delete process.env.PI_AGY_PATH;
  else process.env.PI_AGY_PATH = originalAgyPath;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function expectedUserAgent(version: string, cl: string, attributes: string[] = []): string {
  const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const suffix = attributes.length > 0 ? `; ${attributes.join("; ")}` : "";
  return `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}; auth_method=consumer${suffix})`;
}

function fixture(version: string, cl: string, padding = "", attributes: string[] = []): string {
  directory ??= mkdtempSync(join(tmpdir(), "agy-identity-"));
  const path = join(directory, `${version}-${cl}.agy`);
  const attrPadding = attributes.length > 0 ? `\n${attributes.join("\x00")}` : "";
  writeFileSync(path, Buffer.from(
    `prefix\x00${version}\n\x00\x00\r\x1a ,9F<SCRIPT<IFRAMERar!\x1a\x07\x00deepen shallow\x00` +
      `googlefile:/google_src/files/${cl}/depot/google3${padding}${attrPadding}`,
    "latin1",
  ));
  return path;
}

test("derives the native User-Agent from the installed agy version and changelist", () => {
  process.env.PI_AGY_PATH = fixture("9.8.7", "1234567890");
  expect(antigravityUserAgent()).toBe(expectedUserAgent("9.8.7", "1234567890"));
});

test("picks up a newer agy version without code changes", () => {
  process.env.PI_AGY_PATH = fixture("9.8.7", "1234567890");
  expect(antigravityUserAgent()).toBe(expectedUserAgent("9.8.7", "1234567890"));
  process.env.PI_AGY_PATH = fixture("10.0.0", "9876543210");
  expect(antigravityUserAgent()).toBe(expectedUserAgent("10.0.0", "9876543210"));
});

test("refreshes identity when the selected agy binary is replaced", () => {
  const path = fixture("9.8.7", "1234567890");
  process.env.PI_AGY_PATH = path;
  expect(antigravityUserAgent()).toBe(expectedUserAgent("9.8.7", "1234567890"));
  writeFileSync(path, Buffer.from(
    "prefix\x009.8.8\n\x00\x00\r\x1a ,9F<SCRIPT<IFRAMERar!\x1a\x07\x00deepen shallow\x00" +
      "googlefile:/google_src/files/1111111111/depot/google3\npadding",
    "latin1",
  ));
  expect(antigravityUserAgent()).toBe(expectedUserAgent("9.8.8", "1111111111"));
});

test("appends telemetry-disabled attributes only when the installed binary supports them", () => {
  process.env.PI_AGY_PATH = fixture("1.5.28", "1040625269", "", ["datacollection_opt_in=false"]);
  expect(antigravityUserAgent()).toBe(
    expectedUserAgent("1.5.28", "1040625269", ["datacollection_opt_in=false"]),
  );
  process.env.PI_AGY_PATH = fixture("1.5.31", "1044443475", "", [
    "datacollection_opt_in=false",
    "telemetry_force_disabled=true",
  ]);
  expect(antigravityUserAgent()).toBe(
    expectedUserAgent("1.5.31", "1044443475", [
      "datacollection_opt_in=false",
      "telemetry_force_disabled=true",
    ]),
  );
});

test("ignores earlier decoy version markers before the anchored build version", () => {
  directory ??= mkdtempSync(join(tmpdir(), "agy-identity-"));
  const path = join(directory, "anchored.agy");
  writeFileSync(path, Buffer.from(
    "prefix\x0011.1.0\n\x00\x00\x00\x00googlefile:/google_src/files/1044443475/depot/google3" +
      "datacollection_opt_in=false\x00telemetry_force_disabled=true\x00" +
      "LINUX\x001.5.31\n\x00\x00\x00\x00\r\x1a ,9F<SCRIPT<IFRAMERar!\x1a\x07\x00deepen shallow",
    "latin1",
  ));
  process.env.PI_AGY_PATH = path;
  expect(antigravityUserAgent()).toBe(expectedUserAgent("1.5.31", "1044443475", [
    "datacollection_opt_in=false",
    "telemetry_force_disabled=true",
  ]));
});

test("falls back to a last-known consumer identity when no readable binary matches", () => {
  const path = fixture("9.8.7", "1234567890");
  process.env.PI_AGY_PATH = path;
  writeFileSync(path, Buffer.from("not an agy binary"));
  expect(antigravityUserAgent()).toMatch(
    /^antigravity\/cli\/\d+\.\d+\.\d+ \(aidev_client; os_type=\w+; arch=\w+; cl=\d+; auth_method=consumer(?:; datacollection_opt_in=false; telemetry_force_disabled=true)?\)$/,
  );
});
