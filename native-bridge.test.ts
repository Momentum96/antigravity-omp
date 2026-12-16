import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as net from "node:net";
import { fileURLToPath } from "node:url";
import { resolveNativeAgyBinaryPath } from "./native-identity";
import { antigravityFetch, closeAntigravityTransport } from "./transport";

afterEach(() => {
  closeAntigravityTransport();
});

function parseClientHello(hello: Buffer) {
  let offset = 9 + 2 + 32;
  const sessionLength = hello.readUInt8(offset);
  offset += 1 + sessionLength;
  const cipherLength = hello.readUInt16BE(offset);
  offset += 2;
  const ciphers: number[] = [];
  for (let index = 0; index < cipherLength; index += 2) ciphers.push(hello.readUInt16BE(offset + index));
  offset += cipherLength;
  const compressionLength = hello.readUInt8(offset);
  const compressionMethods = [...hello.subarray(offset + 1, offset + 1 + compressionLength)];
  offset += 1 + compressionLength;
  const extensionLength = hello.readUInt16BE(offset);
  offset += 2;
  const extensions: number[] = [];
  const groups: number[] = [];
  const signatureAlgorithms: number[] = [];
  const versions: number[] = [];
  const shares: [number, number][] = [];
  const alpn: string[] = [];
  const extensionLengths = new Map<number, number>();
  let echGrease: Buffer | undefined;
  const end = offset + extensionLength;
  while (offset < end) {
    const type = hello.readUInt16BE(offset);
    const length = hello.readUInt16BE(offset + 2);
    const data = hello.subarray(offset + 4, offset + 4 + length);
    offset += 4 + length;
    extensions.push(type);
    extensionLengths.set(type, length);
    if (type === 65037) echGrease = data;
    if (type === 10) {
      const groupLength = data.readUInt16BE(0);
      for (let index = 0; index < groupLength; index += 2) groups.push(data.readUInt16BE(2 + index));
    }
    if (type === 13) {
      const signatureLength = data.readUInt16BE(0);
      for (let index = 0; index < signatureLength; index += 2) {
        signatureAlgorithms.push(data.readUInt16BE(2 + index));
      }
    }
    if (type === 43) {
      const versionLength = data.readUInt8(0);
      for (let index = 0; index < versionLength; index += 2) {
        versions.push(data.readUInt16BE(1 + index));
      }
    }
    if (type === 51) {
      const shareLength = data.readUInt16BE(0);
      for (let index = 2; index < 2 + shareLength;) {
        const group = data.readUInt16BE(index);
        const keyLength = data.readUInt16BE(index + 2);
        shares.push([group, keyLength]);
        index += 4 + keyLength;
      }
    }
    if (type === 16) {
      const listLength = data.readUInt16BE(0);
      for (let index = 2; index < 2 + listLength;) {
        const length = data.readUInt8(index);
        alpn.push(data.subarray(index + 1, index + 1 + length).toString());
        index += 1 + length;
      }
    }
  }
  return { alpn, ciphers, compressionMethods, echGrease, extensions, extensionLengths, groups, shares, signatureAlgorithms, versions };
}

interface TlsProfile {
  alpn: { http1: string[]; http2: string[] };
  ciphers: number[];
  extensions: number[];
  groups: number[];
  signatures: number[];
  versions: number[];
  shares: [number, number][];
  ech: { kdf: number; aeads: number[]; enc: number; payload: number; total: number };
}

function extractedProfile(): TlsProfile {
  const agy = resolveNativeAgyBinaryPath();
  if (!agy) throw new Error("No installed agy binary found for TLS profile test.");
  const script = fileURLToPath(new URL("./native-tls-profile/profile.py", import.meta.url));
  const result = spawnSync(process.env.PYTHON?.trim() || "python3", ["-B", script, agy], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr || "TLS profile extraction failed.");
  return JSON.parse(result.stdout) as TlsProfile;
}

async function captureClientHello(options: BunFetchRequestInit): Promise<Buffer> {
  const captured = Promise.withResolvers<Buffer>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      const buffer = Buffer.concat(chunks);
      if (buffer.length < 5) return;
      const length = buffer.readUInt16BE(3) + 5;
      if (buffer.length < length) return;
      socket.removeListener("data", onData);
      captured.resolve(buffer.subarray(0, length));
      socket.destroy();
      if (server.listening) server.close();
    };
    socket.on("data", onData);
  });
  let request: Promise<unknown> | undefined;
  try {
    const ready = Promise.withResolvers<number>();
    const onServerError = (error: Error): void => ready.reject(error);
    server.once("error", onServerError);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") ready.reject(new Error("Missing listener address."));
      else ready.resolve(address.port);
    });
    const port = await ready.promise;
    server.removeListener("error", onServerError);
    request = antigravityFetch(`https://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: "POST", body: "{}", proxy: false, tls: { rejectUnauthorized: false }, ...options,
    });
    const earlyFailure = request.then(
      () => {
        throw new Error("Request completed before the ClientHello was captured.");
      },
      (error: unknown) => {
        throw error;
      },
    );
    const hello = await Promise.race([captured.promise, earlyFailure]);
    const outcome = await request.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    return hello;
  } finally {
    if (server.listening) server.close();
    server.removeAllListeners();
    for (const socket of sockets) {
      socket.removeAllListeners("data");
      socket.destroy();
    }
    sockets.clear();
  }
}

function expectClientHello(hello: Buffer, expected: TlsProfile) {
  const parsed = parseClientHello(hello);
  expect(hello.subarray(0, 3)).toEqual(Buffer.from([0x16, 0x03, 0x01]));
  expect(hello.readUInt16BE(3) + 5).toBe(hello.length);
  expect(hello[5]).toBe(0x01);
  expect(hello.subarray(9, 11)).toEqual(Buffer.from([0x03, 0x03]));
  expect(hello[43]).toBe(32);
  expect(parsed.compressionMethods).toEqual([0]);
  expect(parsed.ciphers).toEqual(expected.ciphers);
  expect(parsed.groups).toEqual(expected.groups);
  expect(parsed.signatureAlgorithms).toEqual(expected.signatures);
  expect(parsed.extensions).toEqual(expected.extensions);
  expect(parsed.versions).toEqual(expected.versions);
  expect(parsed.shares).toEqual(expected.shares);
  expect(parsed.extensionLengths.get(65037)).toBe(expected.ech.total);
  const grease = parsed.echGrease;
  if (!grease) throw new Error("Missing ECH grease extension.");
  expect(grease[0]).toBe(0);
  expect(grease.readUInt16BE(1)).toBe(expected.ech.kdf);
  expect(expected.ech.aeads).toContain(grease.readUInt16BE(3));
  const encodedKeyLength = grease.readUInt16BE(6);
  expect(encodedKeyLength).toBe(expected.ech.enc);
  expect(grease.readUInt16BE(8 + encodedKeyLength)).toBe(expected.ech.payload);
  expect(grease.length).toBe(42 + expected.ech.payload);
  expect(parsed.extensions.includes(50)).toBe(expected.extensions.includes(50));
  return parsed;
}

test("HTTPS connections use the Go native TLS stack", async () => {
  const expected = extractedProfile();
  const hello = await captureClientHello({});
  const parsed = expectClientHello(hello, expected);
  expect(parsed.alpn).toEqual(expected.alpn.http1);
});

test("HTTP/2 requests advertise the native default ALPN in the extracted profile", async () => {
  const expected = extractedProfile();
  const hello = await captureClientHello({ http2: true } as BunFetchRequestInit & { http2?: boolean });
  const parsed = expectClientHello(hello, expected);
  expect(parsed.alpn).toEqual(expected.alpn.http2);
});
