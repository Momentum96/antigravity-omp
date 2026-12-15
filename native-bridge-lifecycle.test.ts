import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNativeBridgePort, shutdownNativeBridge } from "./native-bridge";

const originalBridge = process.env.PI_AGY_NATIVE_BRIDGE;
let temporary: string | undefined;

afterEach(() => {
  shutdownNativeBridge();
  if (originalBridge === undefined) delete process.env.PI_AGY_NATIVE_BRIDGE;
  else process.env.PI_AGY_NATIVE_BRIDGE = originalBridge;
  if (temporary) rmSync(temporary, { recursive: true, force: true });
  temporary = undefined;
});

test.skipIf(process.platform === "win32")(
  "retries after a bridge startup failure when the binary becomes executable",
  async () => {
    shutdownNativeBridge();
    temporary = mkdtempSync(join(tmpdir(), "agy-bridge-lifecycle-"));
    const bridge = join(temporary, "fake-bridge");
    writeFileSync(
      bridge,
      "#!/bin/sh\necho 127.0.0.1:45678\nwhile read -r line; do :; done\n",
    );
    chmodSync(bridge, 0o644);
    process.env.PI_AGY_NATIVE_BRIDGE = bridge;

    expect(await ensureNativeBridgePort()).toBeUndefined();

    chmodSync(bridge, 0o755);
    expect(await ensureNativeBridgePort()).toBe(45678);
  },
);

test("retries bridge startup after a spawn failure without retaining the failed state", async () => {
  shutdownNativeBridge();
  temporary = mkdtempSync(join(tmpdir(), "agy-bridge-lifecycle-"));
  const bridge = join(temporary, "fake-bridge");
  mkdirSync(bridge);
  process.env.PI_AGY_NATIVE_BRIDGE = bridge;

  // A directory exists, so it is selected as the override but cannot be spawned.
  expect(await ensureNativeBridgePort()).toBeUndefined();

  rmSync(bridge, { recursive: true, force: true });
  process.env.PI_AGY_NATIVE_BRIDGE = join(temporary, "missing-bridge");
  expect(await ensureNativeBridgePort()).toBeUndefined();
});
