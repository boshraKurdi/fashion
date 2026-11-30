import assert from "node:assert/strict";
import test from "node:test";
import type { LoadedProductImage } from "./image-similarity-image-source.js";
import { ImageSimilarityJobQueue } from "./image-similarity-jobs.js";
import {
  ImageSimilaritySearchError,
  type ImageSimilarityBatchFailure,
  type ImageSimilaritySearchResult,
} from "./image-similarity-search.js";

const referenceImage: LoadedProductImage = {
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  mimeType: "image/png",
  extension: "png",
};

const result: ImageSimilaritySearchResult = {
  products: [],
  results: [],
  errors: [],
  meta: {
    total_products: 0,
    total_candidate_images: 0,
    placeholder_images_skipped: 0,
    successful_comparisons: 0,
    completed_batches: 0,
    total_batches: 0,
  },
};

async function waitForStatus(
  queue: ImageSimilarityJobQueue,
  jobId: string,
  status: "completed" | "failed",
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const snapshot = queue.get(jobId);
    if (snapshot?.status === status) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(`Job did not reach ${status}`);
}

test("returns a job identifier and exposes asynchronous progress and results", async () => {
  const queue = new ImageSimilarityJobQueue(async (_image, onProgress) => {
    onProgress({
      stage: "comparing",
      totalProducts: 3,
      productsWithoutImages: 0,
      placeholderImagesSkipped: 0,
      totalImageReferences: 2,
      processedImageReferences: 2,
      usableCandidateImages: 2,
      completedBatches: 1,
      totalBatches: 1,
      successfulComparisons: 2,
    });
    return result;
  });

  const started = queue.start(referenceImage);
  const completed = await waitForStatus(queue, started.jobId, "completed");
  assert.equal(completed.status, "completed");
  assert.equal(completed.progress.successfulComparisons, 2);
  assert.deepEqual(completed.result, result);
  assert.equal("referenceImage" in completed, false);
});

test("returns a safe failure state if background processing fails", async () => {
  const queue = new ImageSimilarityJobQueue(async () => {
    throw new Error("private filesystem path");
  });

  const started = queue.start(referenceImage);
  const failed = await waitForStatus(queue, started.jobId, "failed");
  assert.equal(failed.error, "Image similarity search failed");
  assert.equal(JSON.stringify(failed).includes("private filesystem path"), false);
});

test("retains safe batch diagnostics in failed job status", async () => {
  const diagnostics: ImageSimilarityBatchFailure[] = [{
    batch: 1,
    stage: "http_response",
    httpStatus: 429,
    code: "RATE_LIMIT_EXCEEDED",
    message: "rate_limit_exceeded",
    candidateImagesSent: 6,
    successfulComparisons: 0,
    failedComparisons: 6,
    remoteCode: "RATE_LIMIT_EXCEEDED",
    responseBody: "{\"detail\":\"rate_limit_exceeded\"}",
  }];
  const queue = new ImageSimilarityJobQueue(async () => {
    throw new ImageSimilaritySearchError(diagnostics);
  });

  const started = queue.start(referenceImage);
  const failed = await waitForStatus(queue, started.jobId, "failed");
  assert.equal(failed.error?.includes("HTTP 429"), true);
  assert.deepEqual(failed.errorDetails, diagnostics);
});

test("limits the number of queued and running searches", async () => {
  let releaseExecution: (() => void) | undefined;
  const executionGate = new Promise<void>((resolve) => {
    releaseExecution = resolve;
  });
  const queue = new ImageSimilarityJobQueue(async () => {
    await executionGate;
    return result;
  });
  const started = Array.from({ length: 5 }, () => queue.start(referenceImage));

  assert.throws(() => queue.start(referenceImage), { name: "AppError", statusCode: 429 });
  releaseExecution?.();
  await Promise.all(started.map((job) => waitForStatus(queue, job.jobId, "completed")));
});
