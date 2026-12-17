// Runtime gzip threshold discovered from native fetchConfig/listExperiments flags.
const gzipMinimumByAuthorization = new Map<string, string>();

export function tokenExpiryMs(expiry: number | undefined): number | undefined {
  if (!expiry) return undefined;
  return expiry < 10_000_000_000 ? expiry * 1000 : expiry;
}

/** Evict only at the supplied credential deadline, without keeping the process alive. */
export function scheduleExpiry(expiresAt: number, evict: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const remaining = expiresAt - Date.now();
    timer = setTimeout(() => {
      if (Date.now() >= expiresAt) evict();
      else schedule();
    }, Math.min(2_147_483_647, Math.max(0, remaining)));
    timer.unref();
  }
  schedule();
  return () => clearTimeout(timer);
}

export function setNativeGzipMinimum(authorization: string, minimum: number): void {
  if (Number.isSafeInteger(minimum) && minimum > 0) gzipMinimumByAuthorization.set(authorization, String(minimum));
  else gzipMinimumByAuthorization.delete(authorization);
}

export function requestGzipMinimum(headers: ReadonlyArray<readonly [string, string]>): string {
  const explicit = process.env.AGY_GZIP_REQUEST_MIN_BYTES;
  if (explicit !== undefined && explicit !== "") return explicit;
  const authorization = headers.find(([name]) => name.toLowerCase() === "authorization")?.[1];
  return authorization ? gzipMinimumByAuthorization.get(authorization) ?? "" : "";
}

export function clearNativeRequestConfig(): void {
  gzipMinimumByAuthorization.clear();
}
