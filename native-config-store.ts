// Runtime gzip threshold discovered from native fetchConfig/listExperiments flags.
const gzipMinimumByAuthorization = new Map<string, string>();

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
