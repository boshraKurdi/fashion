import assert from "node:assert/strict";
import express, { type ErrorRequestHandler } from "express";
import { createServer } from "node:http";
import test from "node:test";
import { AppError } from "../auth/auth.service.js";
import { makeUploadsAbsolute } from "../../services/upload-url.js";
import type { LoadedProductImage } from "./image-similarity-image-source.js";
import { ImageSimilarityJobQueue } from "./image-similarity-jobs.js";
import { createImageSimilarityRouter } from "./image-similarity.routes.js";
import {
  ImageSimilaritySearchError,
  type ImageSimilarityBatchFailure,
  type ImageSimilaritySearchResult,
} from "./image-similarity-search.js";

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const result: ImageSimilaritySearchResult = {
  products: [],
  results: [{
    filename: "candidate.png",
    image_path: "/uploads/products/candidate.png",
    image_id: "43",
    product_id: "21",
    similarity_score: 92,
    matching_features: ["matching silhouette"],
    differences: [],
    explanation: "Strong visual match",
  }],
  errors: [],
  meta: {
    total_products: 1,
    total_candidate_images: 1,
    placeholder_images_skipped: 0,
    successful_comparisons: 1,
    completed_batches: 1,
    total_batches: 1,
  },
};

function createTestApp(
  jobs: ImageSimilarityJobQueue,
  runSearch: (referenceImage: LoadedProductImage) => Promise<ImageSimilaritySearchResult>,
) {
  const app = express();
  app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => originalJson(
      makeUploadsAbsolute(body, `${req.protocol}://${req.get("host")}`),
    )) as typeof res.json;
    next();
  });
  app.use("/api/v1/products", createImageSimilarityRouter(jobs, runSearch));
  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = error instanceof AppError ? error.statusCode : 500;
    res.status(status).json({ success: false, message: error instanceof Error ? error.message : "Request failed" });
  };
  app.use(errorHandler);
  return app;
}

async function postImage(baseUrl: string, route = "/api/v1/products/image-similarity-search") {
  const form = new FormData();
  form.append("image", new Blob([pngBytes], { type: "image/png" }), "reference.png");
  return fetch(`${baseUrl}${route}`, { method: "POST", body: form });
}

test("returns final image matches directly from the synchronous POST", async () => {
  let searchCalls = 0;
  const queue = new ImageSimilarityJobQueue(async () => result);
  const app = createTestApp(queue, async () => {
    searchCalls += 1;
    return result;
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const response = await postImage(baseUrl);
    assert.equal(response.status, 200);
    const body = await response.json() as {
      success: boolean;
      total_candidates: number;
      successful_comparisons: number;
      results: Array<Record<string, unknown>>;
      errors: unknown[];
      data?: unknown;
      statusUrl?: unknown;
      jobId?: unknown;
    };

    assert.equal(searchCalls, 1);
    assert.equal(body.success, true);
    assert.equal(body.total_candidates, 1);
    assert.equal(body.successful_comparisons, 1);
    assert.equal(body.results[0]?.product_id, "21");
    assert.equal(body.results[0]?.image_id, "43");
    assert.equal(body.results[0]?.image_path, `${baseUrl}/uploads/products/candidate.png`);
    assert.equal("data" in body, false);
    assert.equal("statusUrl" in body, false);
    assert.equal("jobId" in body, false);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

test("returns an explicit AI rate-limit response with retry details when no result exists", async () => {
  const failureDetails: ImageSimilarityBatchFailure[] = [{
    batch: 1,
    stage: "http_response",
    httpStatus: 429,
    code: "RATE_LIMIT_EXCEEDED",
    message: "rate_limit_exceeded",
    candidateImagesSent: 2,
    successfulComparisons: 0,
    failedComparisons: 2,
    retryAfterSeconds: 845,
  }];
  const searchError = new ImageSimilaritySearchError(failureDetails, [
    {
      productId: "21",
      imageId: "43",
      filename: "candidate.png",
      batch: 1,
      code: "RATE_LIMIT_EXCEEDED",
      message: "rate_limit_exceeded",
      diagnostics: failureDetails[0]!,
    },
  ], 2);
  const queue = new ImageSimilarityJobQueue(async () => result);
  const app = createTestApp(queue, async () => {
    throw searchError;
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await postImage(`http://127.0.0.1:${address.port}`);
    assert.equal(response.status, 429);
    const body = await response.json() as {
      success: boolean;
      code: string;
      retry_after_seconds: number | null;
      source: string;
      stage: string;
      data: { total_candidates: number; successful_comparisons: number; failed_comparisons: number };
    };
    assert.equal(body.success, false);
    assert.equal(body.code, "AI_RATE_LIMIT_EXCEEDED");
    assert.equal(body.retry_after_seconds, 845);
    assert.equal(body.source, "fastapi");
    assert.equal(body.stage, "http_response");
    assert.deepEqual(body.data, {
      total_candidates: 2,
      successful_comparisons: 0,
      failed_comparisons: 2,
      results: [],
      errors: [{
        product_id: "21",
        image_id: "43",
        filename: "candidate.png",
        code: "AI_RATE_LIMIT_EXCEEDED",
        message: "AI usage quota has been exceeded. Please try the image search again later.",
      }],
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

test("maps FastAPI HTTP 200 rate-limit errors with zero results to an AI 429", async () => {
  const diagnostics: ImageSimilarityBatchFailure[] = [{
    batch: 1,
    stage: "candidate_comparison",
    httpStatus: 200,
    code: "RATE_LIMIT_EXCEEDED",
    message: "rate_limit_exceeded",
    candidateImagesSent: 1,
    successfulComparisons: 0,
    failedComparisons: 1,
    retryAfterSeconds: 1158,
  }];
  const searchError = new ImageSimilaritySearchError(diagnostics, [{
    productId: "21",
    imageId: "43",
    filename: "candidate.png",
    batch: 1,
    code: "RATE_LIMIT_EXCEEDED",
    message: "rate_limit_exceeded org_private",
    diagnostics: diagnostics[0]!,
  }], 1);
  const queue = new ImageSimilarityJobQueue(async () => result);
  const app = createTestApp(queue, async () => {
    throw searchError;
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await postImage(`http://127.0.0.1:${address.port}`);
    assert.equal(response.status, 429);
    const body = await response.json() as {
      code: string;
      retry_after_seconds: number;
      source: string;
      stage: string;
      data: { successful_comparisons: number; errors: Array<{ message: string }> };
    };
    assert.equal(body.code, "AI_RATE_LIMIT_EXCEEDED");
    assert.equal(body.retry_after_seconds, 1158);
    assert.equal(body.source, "groq");
    assert.equal(body.stage, "candidate_comparison");
    assert.equal(body.data.successful_comparisons, 0);
    assert.equal(body.data.errors[0]?.message.includes("org_private"), false);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

test("keeps successful results and marks rate-limited comparisons as partial", async () => {
  const partialResult: ImageSimilaritySearchResult = {
    ...result,
    errors: [{
      productId: "22",
      imageId: "44",
      filename: "limited.png",
      code: "RATE_LIMIT_EXCEEDED",
      message: "rate_limit_exceeded",
      diagnostics: {
        batch: 1,
        stage: "candidate_comparison",
        httpStatus: 200,
        code: "RATE_LIMIT_EXCEEDED",
        message: "rate_limit_exceeded",
        candidateImagesSent: 2,
        successfulComparisons: 1,
        failedComparisons: 1,
        retryAfterSeconds: 60,
      },
    }],
  };
  const queue = new ImageSimilarityJobQueue(async () => partialResult);
  const app = createTestApp(queue, async () => partialResult);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await postImage(`http://127.0.0.1:${address.port}`);
    assert.equal(response.status, 200);
    const body = await response.json() as {
      success: boolean;
      partial: boolean;
      code: string;
      retry_after_seconds: number | null;
      source: string;
      results: unknown[];
      errors: Array<{ code: string }>;
    };
    assert.equal(body.success, true);
    assert.equal(body.partial, true);
    assert.equal(body.code, "AI_RATE_LIMIT_EXCEEDED");
    assert.equal(body.retry_after_seconds, 60);
    assert.equal(body.source, "groq");
    assert.equal(body.results.length, 1);
    assert.equal(body.errors[0]?.code, "AI_RATE_LIMIT_EXCEEDED");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

test("keeps the existing background-job workflow under the jobs route", async () => {
  const queue = new ImageSimilarityJobQueue(async () => result);
  const app = createTestApp(queue, async () => result);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const response = await postImage(baseUrl, "/api/v1/products/image-similarity-search/jobs");
    assert.equal(response.status, 202);
    const started = await response.json() as { data: { jobId: string; statusUrl: string } };
    assert.match(started.data.jobId, /^[0-9a-f-]{36}$/i);
    assert.equal(started.data.statusUrl, `/api/v1/products/image-similarity-search/${started.data.jobId}`);

    let statusBody: { data: { status: string; result?: ImageSimilaritySearchResult } } | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const statusResponse = await fetch(`${baseUrl}${started.data.statusUrl}`);
      assert.equal(statusResponse.status, 200);
      statusBody = await statusResponse.json() as typeof statusBody;
      if (statusBody?.data.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    assert.equal(statusBody?.data.status, "completed");
    assert.deepEqual(statusBody?.data.result, makeUploadsAbsolute(result, baseUrl));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});

test("rejects an invalid uploaded image before calling the search service", async () => {
  const queue = new ImageSimilarityJobQueue(async () => result);
  const app = createTestApp(queue, async () => result);
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array([0x00])], { type: "image/gif" }), "invalid.gif");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/products/image-similarity-search`, {
      method: "POST",
      body: form,
    });
    assert.equal(response.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
});
