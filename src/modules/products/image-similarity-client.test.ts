import assert from "node:assert/strict";
import test from "node:test";
import {
  compareImageBatch,
  SimilarityServiceError,
  type CandidateImage,
} from "./image-similarity-client.js";
import type { LoadedProductImage } from "./image-similarity-image-source.js";

const referenceImage: LoadedProductImage = {
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  mimeType: "image/png",
  extension: "png",
};

function candidate(filename: string, productId: string): CandidateImage {
  return {
    ...referenceImage,
    filename,
    productId,
    imageId: `${productId}-image`,
    imagePath: `/uploads/products/${filename}`,
    displayFilename: filename,
    aliases: [],
  };
}

test("sends multipart reference and repeated candidate fields to the FastAPI contract", async () => {
  let requestUrl = "";
  let requestForm: FormData | undefined;
  let contentType: string | null = null;
  const fetcher: typeof fetch = async (input, init) => {
    requestUrl = String(input);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.body instanceof FormData);
    assert.equal(init?.headers, undefined);
    contentType = new Request(input, init).headers.get("content-type");
    requestForm = init.body;
    return new Response(JSON.stringify({
      total_candidates: 2,
      successful_comparisons: 2,
      results: [
        {
          filename: "product_1_image_1.png",
          similarity_score: 88,
          matching_features: ["similar silhouette"],
          differences: ["different neckline"],
          explanation: "Highly similar garments",
        },
      ],
      errors: [],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const response = await compareImageBatch(referenceImage, [
    candidate("product_1_image_1.png", "1"),
    candidate("product_2_image_1.png", "2"),
  ], fetcher);

  assert.equal(new URL(requestUrl).pathname, "/api/images/search");
  assert.match(contentType ?? "", /^multipart\/form-data; boundary=/);
  assert.ok(requestForm);
  const referenceFile = requestForm.get("reference_image") as File;
  assert.equal(referenceFile.name, "reference.png");
  assert.equal(referenceFile.type, "image/png");
  assert.deepEqual(
    requestForm.getAll("candidate_images").map((file) => (file as File).name),
    ["product_1_image_1.png", "product_2_image_1.png"],
  );
  assert.ok(requestForm.getAll("candidate_images").every((file) => (file as File).type === "image/png"));
  assert.equal(requestForm.get("top_k"), "20");
  assert.equal(response.successful_comparisons, 2);
  assert.equal(response.results[0]?.similarity_score, 88);
});

test("rejects unexpected FastAPI response structures", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });
  await assert.rejects(
    compareImageBatch(referenceImage, [], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "INVALID_RESPONSE"
      && error.diagnostics.stage === "response_validation"
      && error.diagnostics.httpStatus === 200,
  );
});

test("surfaces FastAPI connection failures as a safe service error", async () => {
  const fetcher: typeof fetch = async () => {
    throw new Error("private connection details");
  };
  await assert.rejects(
    compareImageBatch(referenceImage, [], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.message === "Similarity service could not be reached"
      && error.diagnostics.stage === "request"
      && error.diagnostics.candidateImagesSent === 0,
  );
});

test("preserves FastAPI HTTP errors and reports status, stage, and safe message", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "INVALID_SOURCE: candidate path is not a supported image",
  }), { status: 422, headers: { "content-type": "application/json" } });

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("invalid.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.diagnostics.stage === "http_response"
      && error.diagnostics.httpStatus === 422
      && error.diagnostics.candidateImagesSent === 1
      && error.diagnostics.failedComparisons === 1
      && error.diagnostics.remoteMessage === "INVALID_SOURCE: candidate path is not a supported image",
  );
});

test("redacts credentials, organization identifiers, and URLs from FastAPI diagnostics", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "rate_limit_exceeded organization org_private access_token=hidden https://provider.example/settings",
  }), { status: 429, headers: { "content-type": "application/json" } });

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("private.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.diagnostics.remoteMessage?.includes("rate_limit_exceeded") === true
      && !error.diagnostics.remoteMessage?.includes("org_private")
      && !error.diagnostics.remoteMessage?.includes("hidden")
      && !error.diagnostics.remoteMessage?.includes("provider.example"),
  );
});

test("classifies HTTP 429 and retains a sanitized response body", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "rate_limit_exceeded organization org_private access_token=hidden",
    code: "rate_limit_exceeded",
  }), { status: 429, headers: { "content-type": "application/json" } });

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "RATE_LIMIT_EXCEEDED"
      && error.diagnostics.httpStatus === 429
      && error.diagnostics.remoteCode === "RATE_LIMIT_EXCEEDED"
      && error.diagnostics.failedComparisons === 1
      && error.diagnostics.responseBody?.includes("rate_limit_exceeded") === true
      && !error.diagnostics.responseBody?.includes("org_private")
      && !error.diagnostics.responseBody?.includes("hidden"),
  );
});

test("extracts Retry-After and Groq retry delays without retrying the request", async () => {
  let fetchCalls = 0;
  const fetcher: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({
      detail: "rate_limit_exceeded; Please try again in 2 minutes",
    }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "75" },
    });
  };

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "RATE_LIMIT_EXCEEDED"
      && error.diagnostics.retryAfterSeconds === 75,
  );
  assert.equal(fetchCalls, 1);

  const messageDelayFetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "rate_limit_exceeded; try again in 1 minute 5 seconds",
  }), { status: 429, headers: { "content-type": "application/json" } });
  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], messageDelayFetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.diagnostics.retryAfterSeconds === 65,
  );

  const compactDelayFetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "Error code: 429. Rate limit reached for model `private-model` in organization `org_private`, Limit 200000, Used 198103, Requested 4576. Please try again in 19m17.328s.",
  }), { status: 429, headers: { "content-type": "application/json" } });
  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], compactDelayFetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.diagnostics.retryAfterSeconds === 1158
      && error.diagnostics.remoteMessage?.includes("private-model") === false
      && error.diagnostics.remoteMessage?.includes("org_private") === false
      && error.diagnostics.responseBody?.includes("198103") === false,
  );
});

test("extracts a rate-limit delay from HTTP 200 per-image errors", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    total_candidates: 1,
    successful_comparisons: 0,
    results: [],
    errors: ["candidate.png: RATE_LIMIT_EXCEEDED; try again in 22 seconds"],
  }), {
    status: 200,
    headers: { "content-type": "application/json", "retry-after": "17" },
  });

  const response = await compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher);
  assert.equal(response.retryAfterSeconds, 17);
  assert.equal(response.successful_comparisons, 0);
});

test("classifies FastAPI 5xx responses separately", async () => {
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    detail: "comparison engine unavailable",
  }), { status: 500, headers: { "content-type": "application/json" } });

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "SERVER_ERROR"
      && error.diagnostics.httpStatus === 500
      && error.diagnostics.remoteMessage === "comparison engine unavailable",
  );
});

test("aborts a FastAPI request at the remaining search timeout", async () => {
  const fetcher: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error("Missing timeout signal"));
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher, 5),
    (error: unknown) => error instanceof SimilarityServiceError && error.code === "TIMEOUT",
  );
});

test("distinguishes request timeouts", async () => {
  const fetcher: typeof fetch = async () => {
    throw new DOMException("request took too long", "TimeoutError");
  };

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "TIMEOUT"
      && error.diagnostics.stage === "request"
      && error.diagnostics.candidateImagesSent === 1,
  );
});

test("retains a safe body summary when FastAPI returns malformed JSON", async () => {
  const fetcher: typeof fetch = async () => new Response(
    "upstream failure access_token=hidden",
    { status: 200 },
  );

  await assert.rejects(
    compareImageBatch(referenceImage, [candidate("candidate.png", "1")], fetcher),
    (error: unknown) => error instanceof SimilarityServiceError
      && error.code === "INVALID_RESPONSE"
      && error.diagnostics.stage === "response_json"
      && error.diagnostics.httpStatus === 200
      && error.diagnostics.responseBody?.includes("upstream failure") === true
      && !error.diagnostics.responseBody?.includes("hidden"),
  );
});
