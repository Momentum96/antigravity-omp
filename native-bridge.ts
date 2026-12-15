import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { buildNativeHttpBinary } from "./build-native-http";

let bridgeChild: ChildProcess | undefined;
let bridgePortPromise: Promise<number | undefined> | undefined;
let spawnedBinary: string | undefined;

function resolveBinary(): string | undefined {
  const override = process.env.PI_AGY_NATIVE_BRIDGE?.trim();
  if (override) return existsSync(override) ? override : undefined;
  return buildNativeHttpBinary();
}

/** Return the loopback port of the Go request sidecar, starting or refreshing it on demand. */
export function ensureNativeBridgePort(): Promise<number | undefined> {
  const binary = resolveBinary();
  if (!binary) {
    shutdownNativeBridge();
    return Promise.resolve(undefined);
  }
  if (bridgePortPromise && spawnedBinary === binary) return bridgePortPromise;
  if (bridgeChild || bridgePortPromise) shutdownNativeBridge();

  const { promise, resolve } = Promise.withResolvers<number | undefined>();
  bridgePortPromise = promise;
  spawnedBinary = binary;
  const child = spawn(binary, [], {
    stdio: ["pipe", "pipe", "ignore"],
    env: process.env,
  });
  bridgeChild = child;
  let buffer = "";
  let settled = false;
  const cleanup = (): void => {
    clearTimeout(timer);
    child.off("error", onError);
    child.off("exit", onExit);
  };
  const finish = (port: number | undefined): void => {
    if (settled) return;
    settled = true;
    cleanup();
    if (port === undefined) child.kill();
    resolve(port);
  };
  const timer = setTimeout(() => {
    finish(undefined);
  }, 5000);
  timer.unref();
  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString("utf8");
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const line = buffer.slice(0, newline).trim();
    const match = /^127\.0\.0\.1:(\d+)$/.exec(line);
    if (!match) {
      buffer = buffer.slice(newline + 1);
      return;
    }
    child.stdout?.removeListener("data", onData);
    const stdout = child.stdout as unknown as { unref?: () => void } | null;
    const stdin = child.stdin as unknown as { unref?: () => void } | null;
    stdout?.unref?.();
    stdin?.unref?.();
    child.unref();
    finish(Number(match[1]));
  };
  const onError = (): void => {
    finish(undefined);
  };
  const onExit = (): void => {
    if (bridgeChild === child) {
      bridgeChild = undefined;
      bridgePortPromise = undefined;
      spawnedBinary = undefined;
    }
    finish(undefined);
  };
  child.stdout?.on("data", onData);
  child.once("error", onError);
  child.once("exit", onExit);
  return promise;
}

/** Terminate the sidecar when the host process exits or the selected agy binary changes. */
export function shutdownNativeBridge(): void {
  bridgeChild?.kill();
  bridgeChild = undefined;
  bridgePortPromise = undefined;
  spawnedBinary = undefined;
}

process.once("exit", () => {
  bridgeChild?.kill();
});
