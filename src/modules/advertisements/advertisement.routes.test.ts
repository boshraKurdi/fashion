import assert from "node:assert/strict";
import express, { type ErrorRequestHandler } from "express";
import { createServer } from "node:http";
import test from "node:test";
import { createAdvertisementRouter } from "./advertisement.routes.js";

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function createTestApp(fetcher: typeof fetch) {
  const app = express();
  app.use("/api/v1/advertisements", createAdvertisementRouter(
    fetcher,
    "http://127.0.0.1:8000/api/v1/advertisements/generate",
    "https://images.example.com",
  ));
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(500).json({ detail: error instanceof Error ? error.message : "Request failed" });
  };
  app.use(errorHandler);
  return app;
}

async function startTestServer(app: express.Express) {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

function createForm(fields: Record<string, string> = {}) {
  const form = new FormData();
  form.append("image", new Blob([pngBytes], { type: "image/png" }), "product.png");
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

function createPngOfSize(size: number) {
  const bytes = new Uint8Array(size);
  bytes.set(pngBytes);
  const form = new FormData();
  form.append("image", new Blob([bytes], { type: "image/png" }), "product.png");
  form.append("category", "Clothing");
  return form;
}

test("forwards the multipart contract and publishes the generated image URL", async () => {
  let upstreamUrl = "";
  let upstreamForm: FormData | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    upstreamUrl = String(input);
    assert.equal(init?.method, "POST");
    assert.deepEqual(init?.headers, { Accept: "application/json" });
    assert.ok(init?.signal instanceof AbortSignal);
    assert.ok(init?.body instanceof FormData);
    upstreamForm = init.body;
    return new Response(JSON.stringify({
      success: true,
      data: { advertisement_image: "/generated/ad.png" },
    }), { status: 201, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer(createTestApp(fetcher));

  try {
    const response = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createForm({
        category: "  Women's Clothing ",
        gender: "female",
        brand_identity: '{"primary_color":"#111111"}',
        upscale: "true",
      }),
    });

    assert.equal(response.status, 201);
    assert.equal(upstreamUrl, "http://127.0.0.1:8000/api/v1/advertisements/generate");
    assert.ok(upstreamForm);
    assert.equal((upstreamForm.get("image") as File).name, "product.png");
    assert.equal(upstreamForm.get("category"), "  Women's Clothing ");
    assert.equal(upstreamForm.get("category_description"), "");
    assert.equal(upstreamForm.get("gender"), "female");
    assert.equal(upstreamForm.get("brand_identity"), '{"primary_color":"#111111"}');
    assert.equal(upstreamForm.get("upscale"), "true");
    assert.deepEqual(await response.json(), {
      success: true,
      data: { advertisement_image: "https://images.example.com/generated/ad.png" },
    });
  } finally {
    await server.close();
  }
});

test("rejects requests without an image or category before calling FastAPI", async () => {
  let fetchCalls = 0;
  const fetcher: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response("{}");
  };
  const server = await startTestServer(createTestApp(fetcher));

  try {
    const missingImage = new FormData();
    missingImage.append("category", "Clothing");
    const imageResponse = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: missingImage,
    });
    assert.equal(imageResponse.status, 400);
    assert.deepEqual(await imageResponse.json(), { detail: "The image field is required." });

    const categoryResponse = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createForm({ category: " " }),
    });
    assert.equal(categoryResponse.status, 400);
    assert.deepEqual(await categoryResponse.json(), { detail: "The category field is required." });
    assert.equal(fetchCalls, 0);
  } finally {
    await server.close();
  }
});

test("preserves FastAPI validation status and payload", async () => {
  const fetcher: typeof fetch = async () => new Response(
    JSON.stringify({ detail: [{ loc: ["body", "gender"], msg: "invalid value" }] }),
    { status: 422, headers: { "content-type": "application/json" } },
  );
  const server = await startTestServer(createTestApp(fetcher));

  try {
    const response = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createForm({ category: "Clothing" }),
    });
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      detail: [{ loc: ["body", "gender"], msg: "invalid value" }],
    });
  } finally {
    await server.close();
  }
});

test("maps FastAPI connection failures to a 502 response", async () => {
  const fetcher: typeof fetch = async () => {
    throw new TypeError("private connection detail");
  };
  const server = await startTestServer(createTestApp(fetcher));

  try {
    const response = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createForm({ category: "Clothing" }),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { detail: "Advertisement service is unavailable." });
  } finally {
    await server.close();
  }
});

test("accepts images up to 4 MiB and rejects larger uploads", async () => {
  let fetchCalls = 0;
  const fetcher: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const server = await startTestServer(createTestApp(fetcher));

  try {
    const acceptedResponse = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createPngOfSize(4 * 1024 * 1024),
    });
    assert.equal(acceptedResponse.status, 200);

    const rejectedResponse = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: createPngOfSize(4 * 1024 * 1024 + 1),
    });
    assert.equal(rejectedResponse.status, 413);
    assert.deepEqual(await rejectedResponse.json(), { detail: "Image must be 4 MiB or smaller." });
    assert.equal(fetchCalls, 1);
  } finally {
    await server.close();
  }
});

test("explains when a multipart request contains more than one file", async () => {
  const fetcher: typeof fetch = async () => {
    throw new Error("FastAPI should not be called");
  };
  const server = await startTestServer(createTestApp(fetcher));
  const form = createForm({ category: "Clothing" });
  form.append("image", new Blob([pngBytes], { type: "image/png" }), "second.png");

  try {
    const response = await fetch(`${server.baseUrl}/api/v1/advertisements/generate`, {
      method: "POST",
      body: form,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      detail: "Upload exactly one image file using the image field.",
    });
  } finally {
    await server.close();
  }
});
