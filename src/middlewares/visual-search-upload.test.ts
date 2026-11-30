import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import type { Request, Response as ExpressResponse } from "express";
import { visualSearchUploadMiddleware } from "./visual-search-upload.middleware.js";

test("visual search accepts image uploads using image or file form fields", async () => {
  const server = createServer((request, response) => {
    const expressRequest = request as Request;
    visualSearchUploadMiddleware(expressRequest, response as ExpressResponse, (error?: unknown) => {
      if (error) {
        response.statusCode = 400;
        response.end("upload failed");
        return;
      }
      response.end(expressRequest.file?.fieldname ?? "missing");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    for (const fieldName of ["image", "file"]) {
      const form = new FormData();
      form.append(fieldName, new Blob([
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ], { type: "image/png" }), "sample.png");

      const uploadResponse: globalThis.Response = await fetch(`http://127.0.0.1:${address.port}`, {
        method: "POST",
        body: form,
      });

      assert.equal(uploadResponse.status, 200);
      assert.equal(await uploadResponse.text(), fieldName);
    }

    const invalidForm = new FormData();
    invalidForm.append("image", new Blob([new Uint8Array([0x00, 0x01, 0x02])], {
      type: "image/jpeg",
    }), "invalid.jpg");
    const invalidResponse = await fetch(`http://127.0.0.1:${address.port}`, {
      method: "POST",
      body: invalidForm,
    });
    assert.equal(invalidResponse.status, 400);
    assert.equal(await invalidResponse.text(), "upload failed");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
