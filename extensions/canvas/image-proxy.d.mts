export const IMG_SECRET_FILE: string;
export const IMG_MAX_PER_BODY: number;
export const IMG_MAX_BYTES: number;
export const IMG_CACHE_BYTES: number;
export const IMG_TIMEOUT_MS: number;
export const IMG_MAX_REDIRECTS: number;
export const IMG_MAX_INFLIGHT: number;
export const IMG_MAX_QUEUE: number;
export const IMG_TYPES: Set<string>;
export const IMG_HEADERS: Record<string, string>;

export function readImageSecret(root: string): string;
export function imageSig(secret: string, sessionId: string, url: string): string;
export function imageUrlPath(sessionId: string, sig: string, url: string): string;
export function signedImageUrl(secret: string, sessionId: string, url: string): string;
export function checkImagePath(secret: string, sessionId: string, sig: string, b64: string): string | null;
export function addressBlocked(address: string): boolean;
export function signBodyHtml(html: string, sessionId: string, secret: string | (() => string)): string;
export function signPrImages(spec: Record<string, unknown>, sessionId: string, secret: string | (() => string)): Record<string, string> | undefined;

export type ImageAnswer = { status: number; error?: string; url: string; type?: string; body?: Buffer; cached?: boolean };

export type ImageRequest = {
  url: URL;
  address: string;
  family: number;
  signal?: AbortSignal;
  timeout?: number;
  maxBytes: number;
};

export type ImageResponse = { status: number; type?: string; headers?: Record<string, string>; body?: Buffer };

export function requestOptions(url: URL, address: string, family: number, signal?: AbortSignal): Record<string, unknown>;
export function requestOnce(opts: Omit<ImageRequest, "maxBytes"> & { maxBytes?: number }): Promise<ImageResponse>;

export type ImageProxyOptions = {
  secret?: string | (() => string);
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  request?: (opts: ImageRequest) => Promise<ImageResponse>;
  maxBytes?: number;
  maxCache?: number;
  deadlineMs?: number;
  maxInflight?: number;
  maxQueue?: number;
};

export function createImageProxy(opts?: ImageProxyOptions): {
  cacheBytes(): number;
  inFlight(): number;
  fetch(url: string): Promise<ImageAnswer>;
  fetchSigned(sessionId: string, sig: string, b64: string): Promise<ImageAnswer>;
};
