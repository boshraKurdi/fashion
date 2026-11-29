import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import test from "node:test";
import path from "node:path";
import { productImagesDirectory } from "../../middlewares/shop-image-upload.middleware.js";
import {
  detectProductImageType,
  loadProductImage,
  ProductImageLoadError,
} from "./image-similarity-image-source.js";

const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("detects only supported image signatures", () => {
  assert.equal(detectProductImageType(pngBytes), "image/png");
  assert.equal(detectProductImageType(Buffer.from("not an image")), null);
});

test("loads local product images from the product image directory", async () => {
  await mkdir(productImagesDirectory, { recursive: true });
  const filename = `similarity-test-${randomUUID()}.png`;
  const filePath = path.join(productImagesDirectory, filename);
  await writeFile(filePath, pngBytes);

  try {
    const image = await loadProductImage(`/uploads/products/${filename}`);
    assert.deepEqual(image.buffer, pngBytes);
    assert.equal(image.mimeType, "image/png");
    assert.equal(image.extension, "png");
  } finally {
    await rm(filePath, { force: true });
  }
});

test("rejects path traversal and remote hosts that are not configured", async () => {
  await assert.rejects(
    loadProductImage("/uploads/products/..%2f..%2f.env"),
    (error: unknown) => error instanceof ProductImageLoadError && error.code === "INVALID_SOURCE",
  );

  let fetchCalled = false;
  await assert.rejects(
    loadProductImage("http://127.0.0.1:8000/private", {
      trustedHosts: new Set(["127.0.0.1"]),
      fetcher: async () => {
        fetchCalled = true;
        return new Response();
      },
    }),
    (error: unknown) => error instanceof ProductImageLoadError && error.code === "UNTRUSTED_HOST",
  );
  assert.equal(fetchCalled, false);
});

test("downloads validated image bytes from explicitly trusted remote hosts", async () => {
  let requestedUrl = "";
  const image = await loadProductImage(
    "https://images.unsplash.com/photo.png",
    {
      trustedHosts: new Set(["images.unsplash.com"]),
      fetcher: async (input, init) => {
        requestedUrl = String(input);
        assert.equal(init?.redirect, "error");
        assert.ok(init?.signal);
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png", "content-length": String(pngBytes.length) },
        });
      },
    },
  );

  assert.equal(requestedUrl, "https://images.unsplash.com/photo.png");
  assert.deepEqual(image.buffer, pngBytes);
  assert.equal(image.mimeType, "image/png");
});
