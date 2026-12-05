export const IMG_SECRET_FILE: string;
export const IMG_MAX_PER_BODY: number;
export const IMG_MAX_BYTES: number;
export const IMG_CACHE_BYTES: number;
export const IMG_TIMEOUT_MS: number;
export const IMG_MAX_REDIRECTS: number;
export const IMG_TYPES: Set<string>;
export const IMG_HEADERS: Record<string, string>;

export function readImageSecret(root: string): string;
export function imageSig(secret: string, sessionId: string, url: string): string;
export function imageUrlPath(sessionId: string, sig: string, url: string): string;
export function signedImageUrl(secret: string, sessionId: string, url: string): string;
export function checkImagePath(secret: string, sessionId: string, sig: string, b64: string): string | null;
export function addressBlocked(address: string): boolean;
export function signBodyHtml(html: string, sessionId: string, secret: string | (() => string)): string;

export type ImageAnswer = { status: number; error?: string; url: string; type?: string; body?: Buffer; cached?: boolean };

export type ImageProxyOptions = {
  secret?: string | (() => string);
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  request?: (opts: { url: URL; address: string; family: number; timeout: number; maxBytes: number }) => Promise<{ status: number; type?: string; headers?: Record<string, string>; body?: Buffer }>;
  maxBytes?: number;
  maxCache?: number;
};

export function createImageProxy(opts?: ImageProxyOptions): {
  cacheBytes(): number;
  fetch(url: string): Promise<ImageAnswer>;
  fetchSigned(sessionId: string, sig: string, b64: string): Promise<ImageAnswer>;
};
