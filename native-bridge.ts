import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { buildNativeHttpBinary, cancelNativeHttpBuilds } from "./build-native-http";

let bridgeChild: ChildProcess | undefined;
let bridgePortPromise: Promise<number | undefined> | undefined;
let spawnedBinary: string | undefined;
let bridgeGeneration = 0;
let bridgeRequestSequence = 0;
let appliedRequestSequence = 0;
const shutdownWaiters = new Set<() => void>();

async function resolveBinary(): Promise<string | undefined> {
  const override = process.env.PI_AGY_NATIVE_BRIDGE?.trim();
  if (override) return existsSync(override) ? override : undefined;
  return buildNativeHttpBinary();
}

function resolveBinaryWithShutdown(): Promise<string | undefined> {
  const pending = resolveBinary();
  const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
  let settled = false;
  const onShutdown = (): void => {
    if (settled) return;
    settled = true;
    shutdownWaiters.delete(onShutdown);
    resolve(undefined);
  };
  shutdownWaiters.add(onShutdown);
  pending.then(
    (binary) => {
      if (settled) return;
      settled = true;
      shutdownWaiters.delete(onShutdown);
      resolve(binary);
    },
    (error: unknown) => {
      if (settled) return;
      settled = true;
      shutdownWaiters.delete(onShutdown);
      reject(error);
    },
  );
  return promise;
}

function clearBridgeState(child: ChildProcess): void {
  if (bridgeChild !== child) return;
  bridgeChild = undefined;
  bridgePortPromise = undefined;
  spawnedBinary = undefined;
}

function isChildAlive(child: ChildProcess | undefined): child is ChildProcess {
  return child !== undefined && child.exitCode == null && child.signalCode == null;
}

function stopBridgeChild(child: ChildProcess): void {
  clearBridgeState(child);
  try {
    child.kill();
  } catch {
    // The process is already gone.
  }
}

function stopCurrentBridge(): void {
  const child = bridgeChild;
  if (child) {
    stopBridgeChild(child);
    return;
  }
  bridgePortPromise = undefined;
  spawnedBinary = undefined;
}

function spawnBridge(binary: string): ChildProcess | undefined {
  try {
    return spawn(binary, [], {
      stdio: ["pipe", "pipe", "ignore"],
      env: process.env,
    });
  } catch {
    return undefined;
  }
}

/** Return the loopback port of the Go request sidecar, starting or refreshing it on demand. */
export async function ensureNativeBridgePort(): Promise<number | undefined> {
  const generation = bridgeGeneration;
  const requestSequence = ++bridgeRequestSequence;
  const binary = await resolveBinaryWithShutdown();
  if (generation !== bridgeGeneration) return undefined;
  if (!binary) {
    // A superseded resolution must not tear down state installed by a newer caller.
    if (requestSequence >= appliedRequestSequence) {
      appliedRequestSequence = requestSequence;
      stopCurrentBridge();
    }
    return undefined;
  }
  const activePromise = bridgePortPromise;
  if (activePromise && spawnedBinary === binary && isChildAlive(bridgeChild)) {
    return activePromise;
  }
  if (requestSequence < appliedRequestSequence) {
    // A newer request already selected its bridge; share it instead of clobbering it.
    if (activePromise && isChildAlive(bridgeChild)) return activePromise;
    return undefined;
  }
  appliedRequestSequence = requestSequence;
  stopCurrentBridge();

  const child = spawnBridge(binary);
  if (!child) return undefined;
  const { promise, resolve } = Promise.withResolvers<number | undefined>();
  bridgePortPromise = promise;
  spawnedBinary = binary;
  bridgeChild = child;
  let buffer = "";
  let settled = false;
  const finish = (port: number | undefined): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    child.stdout?.removeListener("data", onData);
    const activePort = port !== undefined && bridgeChild === child ? port : undefined;
    if (activePort === undefined) {
      clearBridgeState(child);
      try {
        child.kill();
      } catch {
        // The process is already gone.
      }
      resolve(undefined);
      return;
    }
    const stdout = child.stdout as unknown as { unref?: () => void } | null;
    const stdin = child.stdin as unknown as { unref?: () => void } | null;
    stdout?.unref?.();
    stdin?.unref?.();
    child.unref();
    resolve(activePort);
  };
  const onData = (chunk: Buffer): void => {
    if (settled) return;
    buffer += chunk.toString("utf8");
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const line = buffer.slice(0, newline).trim();
    const match = /^127\.0\.0\.1:(\d+)$/.exec(line);
    if (!match) {
      buffer = buffer.slice(newline + 1);
      return;
    }
    finish(Number(match[1]));
  };
  const onError = (): void => {
    if (settled) {
      clearBridgeState(child);
      return;
    }
    finish(undefined);
  };
  const onExit = (): void => {
    if (settled) {
      clearBridgeState(child);
      return;
    }
    finish(undefined);
  };
  child.stdout?.on("data", onData);
  child.on("error", onError);
  child.on("exit", onExit);
  const timer = setTimeout(() => {
    finish(undefined);
  }, 5000);
  timer.unref();
  return promise;
}

/** Terminate the sidecar and cancel pending bridge builds at final shutdown. */
export function shutdownNativeBridge(): void {
  bridgeGeneration += 1;
  const child = bridgeChild;
  bridgeChild = undefined;
  bridgePortPromise = undefined;
  spawnedBinary = undefined;
  if (child) {
    try {
      child.kill();
    } catch {
      // The process is already gone.
    }
  }
  cancelNativeHttpBuilds();
  const waiters = [...shutdownWaiters];
  shutdownWaiters.clear();
  for (const waiter of waiters) waiter();
}

process.once("exit", () => {
  try {
    bridgeChild?.kill();
  } catch {
    // The process is already gone.
  }
  cancelNativeHttpBuilds();
});
