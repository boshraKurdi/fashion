import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { productImagesDirectory } from "../../middlewares/shop-image-upload.middleware.js";
import { env } from "../../config/env.js";

const maxProductImageSize = 5 * 1024 * 1024;
const mimeTypes = {
  jpeg: { mimeType: "image/jpeg", extension: "jpg" },
  png: { mimeType: "image/png", extension: "png" },
  webp: { mimeType: "image/webp", extension: "webp" },
} as const;

export type LoadedProductImage = {
  buffer: Buffer;
  mimeType: (typeof mimeTypes)[keyof typeof mimeTypes]["mimeType"];
  extension: (typeof mimeTypes)[keyof typeof mimeTypes]["extension"];
};

export type ProductImageLoadOptions = {
  fetcher?: typeof fetch;
  trustedHosts?: ReadonlySet<string>;
};

export class ProductImageLoadError extends Error {
  constructor(
    public readonly code: "INVALID_SOURCE" | "UNTRUSTED_HOST" | "UNAVAILABLE" | "INVALID_IMAGE",
    message: string,
  ) {
    super(message);
    this.name = "ProductImageLoadError";
  }
}

export function detectProductImageType(buffer: Buffer): LoadedProductImage["mimeType"] | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return mimeTypes.jpeg.mimeType;
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return mimeTypes.png.mimeType;
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return mimeTypes.webp.mimeType;
  }
  return null;
}

function getExtension(mimeType: LoadedProductImage["mimeType"]): LoadedProductImage["extension"] {
  if (mimeType === mimeTypes.jpeg.mimeType) return mimeTypes.jpeg.extension;
  if (mimeType === mimeTypes.png.mimeType) return mimeTypes.png.extension;
  return mimeTypes.webp.extension;
}

function getLocalProductImageFilename(image: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(image);
  } catch {
    throw new ProductImageLoadError("INVALID_SOURCE", "Product image path is invalid");
  }

  const match = /^\/?uploads\/products\/([^/\\?#]+)$/i.exec(decoded);
  if (!match) return null;

  const filename = match[1];
  if (!filename || !/^[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(filename)) {
    throw new ProductImageLoadError("INVALID_SOURCE", "Product image path is invalid");
  }
  return filename;
}

function isWithinDirectory(directory: string, filePath: string): boolean {
  const relativePath = path.relative(directory, filePath);
  return relativePath.length > 0
    && relativePath !== ".."
    && !relativePath.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relativePath);
}

async function loadLocalProductImage(filename: string): Promise<LoadedProductImage> {
  const root = await realpath(productImagesDirectory);
  const candidatePath = path.resolve(root, filename);
  const actualPath = await realpath(candidatePath);
  if (!isWithinDirectory(root, actualPath)) {
    throw new ProductImageLoadError("INVALID_SOURCE", "Product image path is outside product storage");
  }

  const fileStat = await stat(actualPath);
  if (!fileStat.isFile() || fileStat.size < 1 || fileStat.size > maxProductImageSize) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Product image size or file type is invalid");
  }

  const buffer = await readFile(actualPath);
  const mimeType = detectProductImageType(buffer);
  if (!mimeType) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Product image content is not a supported image");
  }
  return { buffer, mimeType, extension: getExtension(mimeType) };
}

async function readRemoteBody(response: Response): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxProductImageSize) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Remote product image exceeds the size limit");
  }
  if (!response.body) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Remote product image is empty");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxProductImageSize) {
        await reader.cancel();
        throw new ProductImageLoadError("INVALID_IMAGE", "Remote product image exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

function trustedImageHosts(): Set<string> {
  return new Set(
    env.IMAGE_SIMILARITY_ALLOWED_IMAGE_HOSTS
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

async function loadRemoteProductImage(
  image: string,
  fetcher: typeof fetch,
  allowedHosts: ReadonlySet<string>,
): Promise<LoadedProductImage> {
  let url: URL;
  try {
    url = new URL(image);
  } catch {
    throw new ProductImageLoadError("INVALID_SOURCE", "Product image URL is invalid");
  }

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port && url.port !== "443" ||
    !allowedHosts.has(url.hostname.toLowerCase())
  ) {
    throw new ProductImageLoadError("UNTRUSTED_HOST", "Product image host is not configured as trusted");
  }

  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { Accept: "image/jpeg,image/png,image/webp" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    console.warn("Remote product image download failed", {
      host: url.hostname,
      error: error instanceof Error ? error.name : "UnknownError",
    });
    throw new ProductImageLoadError("UNAVAILABLE", "Remote product image could not be downloaded");
  }

  if (!response.ok) {
    throw new ProductImageLoadError("UNAVAILABLE", "Remote product image returned an unsuccessful response");
  }

  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (!contentType || !Object.values(mimeTypes).some((type) => type.mimeType === contentType)) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Remote product image has an unsupported content type");
  }

  const buffer = await readRemoteBody(response);
  const mimeType = detectProductImageType(buffer);
  if (!mimeType || mimeType !== contentType) {
    throw new ProductImageLoadError("INVALID_IMAGE", "Remote product image content does not match its content type");
  }
  return { buffer, mimeType, extension: getExtension(mimeType) };
}

export async function loadProductImage(
  image: string,
  options: ProductImageLoadOptions = {},
): Promise<LoadedProductImage> {
  const filename = getLocalProductImageFilename(image);
  if (filename) return loadLocalProductImage(filename);
  return loadRemoteProductImage(
    image,
    options.fetcher ?? fetch,
    options.trustedHosts ?? trustedImageHosts(),
  );
}

export const maxSimilarityImageSize = maxProductImageSize;
