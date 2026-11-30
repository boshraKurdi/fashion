import { z } from "zod";
import { env } from "../../config/env.js";
import type { LoadedProductImage } from "./image-similarity-image-source.js";

export type CandidateImageLink = {
  productId: string;
  imageId: string;
  imagePath: string;
  displayFilename: string;
};

export type CandidateImage = LoadedProductImage & CandidateImageLink & {
  filename: string;
  aliases: CandidateImageLink[];
};

const comparisonResultSchema = z.object({
  filename: z.string().min(1).max(200),
  similarity_score: z.number().finite().min(0).max(100),
  matching_features: z.array(z.string().max(500)).max(30).default([]),
  differences: z.array(z.string().max(500)).max(30).default([]),
  explanation: z.string().max(2000).default(""),
}).passthrough();

const searchResponseSchema = z.object({
  total_candidates: z.number().int().nonnegative(),
  successful_comparisons: z.number().int().nonnegative(),
  results: z.array(comparisonResultSchema).max(20),
  errors: z.array(z.string().max(2000)).max(100),
}).passthrough();

export type ComparisonResult = z.infer<typeof comparisonResultSchema>;
export type SimilaritySearchResponse = z.infer<typeof searchResponseSchema> & {
  retryAfterSeconds?: number | null;
};

export type SimilarityFailureStage =
  | "request"
  | "http_response"
  | "response_body"
  | "response_json"
  | "response_validation";

export type SimilarityFailureDiagnostics = {
  stage: SimilarityFailureStage;
  httpStatus?: number;
  candidateImagesSent: number;
  successfulComparisons: number;
  failedComparisons: number;
  remoteCode?: string;
  remoteMessage?: string;
  responseBody?: string;
  retryAfterSeconds?: number | null;
};

export class SimilarityServiceError extends Error {
  constructor(
    public readonly code:
      | "UNAVAILABLE"
      | "HTTP_ERROR"
      | "SERVER_ERROR"
      | "RATE_LIMIT_EXCEEDED"
      | "TIMEOUT"
      | "INVALID_RESPONSE",
    message: string,
    public readonly diagnostics: SimilarityFailureDiagnostics,
  ) {
    super(message);
    this.name = "SimilarityServiceError";
  }
}

export function parseRetryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);

  const retryAt = Date.parse(value);
  if (!Number.isFinite(retryAt)) return undefined;
  return Math.max(0, Math.ceil((retryAt - now) / 1000));
}

export function parseRetryDelaySeconds(message: string | undefined): number | undefined {
  if (!message || !/\b(?:rate[\s_-]?limit|try again|retry|wait)\b/i.test(message)) return undefined;

  const instruction = /\b(?:try again|retry|wait)(?:\s+(?:in|after))?\s+(.+)/i.exec(message)?.[1];
  if (!instruction) return undefined;

  let totalSeconds = 0;
  let matched = false;
  const durationPattern = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?=\s|[.,;]|$|\d)/gi;
  for (const match of instruction.matchAll(durationPattern)) {
    const amount = Number(match[1]);
    const unit = match[2]?.toLowerCase();
    const multiplier = unit?.startsWith("h") ? 3600 : unit?.startsWith("m") ? 60 : 1;
    totalSeconds += amount * multiplier;
    matched = true;
  }
  return matched && Number.isFinite(totalSeconds) ? Math.ceil(totalSeconds) : undefined;
}

function isRateLimitMessage(message: string | undefined): boolean {
  return Boolean(message && /rate[\s_-]?limit(?:[\s_-]?exceeded)?|error\s+code\s*[:=]?\s*429|\b429\b|too many requests/i.test(message));
}

function redactDiagnosticMessage(message: string): string {
  return message
    .replace(/[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(?:gsk|sk|pk)_[A-Za-z0-9_-]{16,}\b/gi, "[REDACTED]")
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret)\b\s*[:=]\s*["']?[^,\s"'"]+/gi, "$1=[REDACTED]")
    .replace(/\borganization\s+`[^`]+`/gi, "organization [REDACTED]")
    .replace(/\borg_[A-Za-z0-9_-]+\b/gi, "[REDACTED]")
    .replace(/\bmodel\s+`[^`]+`/gi, "model [REDACTED]")
    .replace(/\bservice tier\s+`[^`]+`/gi, "service tier [REDACTED]")
    .replace(/\b(Limit|Used|Requested)\s+\d+\b/gi, "$1 [REDACTED]")
    .replace(/https?:\/\/[^\s'"})]+/gi, "[URL]")
    .replace(/[A-Za-z0-9+/_=-]{160,}/g, "[REDACTED_DATA]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export function getSafeSimilarityErrorMessage(value: unknown): string | undefined {
  if (typeof value === "string") {
    const message = redactDiagnosticMessage(value);
    return message || undefined;
  }
  if (Array.isArray(value)) {
    const messages = value
      .map((item) => getSafeSimilarityErrorMessage(item))
      .filter((message): message is string => Boolean(message));
    return messages.length > 0 ? messages.slice(0, 4).join("; ").slice(0, 500) : undefined;
  }
  if (!value || typeof value !== "object") return undefined;

  const record = value as Record<string, unknown>;
  for (const key of ["detail", "message", "msg", "error"]) {
    const message = getSafeSimilarityErrorMessage(record[key]);
    if (message) return message;
  }
  return undefined;
}

function redactSafeResponseValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (typeof value === "string") return redactDiagnosticMessage(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 4).map((item) => redactSafeResponseValue(item, depth + 1));
  }
  if (!value || typeof value !== "object") return undefined;

  const record = value as Record<string, unknown>;
  const safeFields = [
    "code",
    "detail",
    "error",
    "errors",
    "message",
    "msg",
    "type",
    "total_candidates",
    "successful_comparisons",
  ];
  return Object.fromEntries(
    safeFields
      .filter((key) => Object.hasOwn(record, key))
      .map((key) => [key, redactSafeResponseValue(record[key], depth + 1)]),
  );
}

export function getSafeSimilarityResponseBody(value: unknown): string | undefined {
  const safeValue = redactSafeResponseValue(value);
  if (safeValue === undefined) return undefined;
  const responseBody = JSON.stringify(safeValue);
  return responseBody ? responseBody.slice(0, 1000) : undefined;
}

function getRemoteCode(value: unknown): string | undefined {
  if (typeof value === "string") {
    const explicitCode = /['"]code['"]\s*:\s*['"]([a-z0-9_-]{2,80})['"]/i.exec(value)?.[1];
    if (explicitCode) return explicitCode.toUpperCase();
    const knownCode = /\b(INVALID_SOURCE|INVALID_IMAGE|UNAVAILABLE|TIMEOUT|RATE_LIMIT_EXCEEDED)\b/i.exec(value)?.[1];
    return knownCode?.toUpperCase() ?? (/error\s+code\s*[:=]?\s*429|\b429\b/i.test(value) ? "429" : undefined);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const code = getRemoteCode(item);
      if (code) return code;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;

  const record = value as Record<string, unknown>;
  if (typeof record.code === "string" && /^[a-z0-9_-]{2,80}$/i.test(record.code)) {
    return record.code.toUpperCase();
  }
  for (const key of ["detail", "error", "errors", "message", "msg"]) {
    const code = getRemoteCode(record[key]);
    if (code) return code;
  }
  return undefined;
}

async function readTextLimited(
  response: Response,
  maxBytes: number,
  candidateImagesSent: number,
): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new SimilarityServiceError("INVALID_RESPONSE", "Similarity service response is too large", {
      stage: "response_body",
      httpStatus: response.status,
      candidateImagesSent,
      successfulComparisons: 0,
      failedComparisons: candidateImagesSent,
    });
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new SimilarityServiceError("INVALID_RESPONSE", "Similarity service response is too large", {
          stage: "response_body",
          httpStatus: response.status,
          candidateImagesSent,
          successfulComparisons: 0,
          failedComparisons: candidateImagesSent,
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

export async function compareImageBatch(
  referenceImage: LoadedProductImage,
  candidates: CandidateImage[],
  fetcher: typeof fetch = fetch,
  timeoutMs = env.IMAGE_SIMILARITY_TIMEOUT_MS,
): Promise<SimilaritySearchResponse> {
  const form = new FormData();
  form.append(
    "reference_image",
    new Blob([Uint8Array.from(referenceImage.buffer)], { type: referenceImage.mimeType }),
    `reference.${referenceImage.extension}`,
  );
  for (const candidate of candidates) {
    form.append(
      "candidate_images",
      new Blob([Uint8Array.from(candidate.buffer)], { type: candidate.mimeType }),
      candidate.filename,
    );
  }
  form.append("top_k", "20");

  const endpoint = new URL("/api/images/search", env.IMAGE_SIMILARITY_API_URL);
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
      redirect: "error",
    });
  } catch (error) {
    const timedOut = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
    throw new SimilarityServiceError(
      timedOut ? "TIMEOUT" : "UNAVAILABLE",
      timedOut ? "Similarity service request timed out" : "Similarity service could not be reached",
      {
      stage: "request",
      candidateImagesSent: candidates.length,
      successfulComparisons: 0,
      failedComparisons: candidates.length,
      ...(timedOut ? { remoteMessage: "Request timed out" } : {}),
      },
    );
  }

  if (!response.ok) {
    let responseText = "";
    try {
      responseText = await readTextLimited(response, 64 * 1024, candidates.length);
    } catch {
      responseText = "";
    }

    let remoteError: unknown = responseText;
    try {
      remoteError = responseText ? JSON.parse(responseText) : responseText;
    } catch {
      remoteError = responseText;
    }
    const remoteMessage = getSafeSimilarityErrorMessage(remoteError);
    const remoteCode = getRemoteCode(remoteError);
    const responseBody = getSafeSimilarityResponseBody(remoteError);
    const code = response.status === 429 || isRateLimitMessage(remoteMessage)
      ? "RATE_LIMIT_EXCEEDED"
      : response.status >= 500
        ? "SERVER_ERROR"
        : "HTTP_ERROR";
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"))
      ?? parseRetryDelaySeconds(remoteMessage);
    throw new SimilarityServiceError(code, `Similarity service returned HTTP ${response.status}`, {
      stage: "http_response",
      httpStatus: response.status,
      candidateImagesSent: candidates.length,
      successfulComparisons: 0,
      failedComparisons: candidates.length,
      ...(remoteCode ? { remoteCode } : {}),
      ...(remoteMessage ? { remoteMessage } : {}),
      ...(responseBody ? { responseBody } : {}),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }

  let body: unknown;
  let responseText: string;
  try {
    responseText = await readTextLimited(response, 2 * 1024 * 1024, candidates.length);
  } catch (error) {
    throw new SimilarityServiceError(
      "INVALID_RESPONSE",
      error instanceof Error ? error.message : "Similarity service response could not be read",
      {
        stage: "response_body",
        httpStatus: response.status,
        candidateImagesSent: candidates.length,
        successfulComparisons: 0,
        failedComparisons: candidates.length,
      },
    );
  }

  try {
    body = JSON.parse(responseText);
  } catch {
    const remoteMessage = getSafeSimilarityErrorMessage(responseText);
    const responseBody = getSafeSimilarityResponseBody(responseText);
    throw new SimilarityServiceError("INVALID_RESPONSE", "Similarity service returned invalid JSON", {
      stage: "response_json",
      httpStatus: response.status,
      candidateImagesSent: candidates.length,
      successfulComparisons: 0,
      failedComparisons: candidates.length,
      ...(responseBody ? { responseBody } : {}),
      ...(remoteMessage ? { remoteMessage } : {}),
    });
  }

  const parsed = searchResponseSchema.safeParse(body);
  if (!parsed.success) {
    const remoteMessage = getSafeSimilarityErrorMessage(body);
    const responseBody = getSafeSimilarityResponseBody(body);
    const remoteCode = getRemoteCode(body);
    throw new SimilarityServiceError("INVALID_RESPONSE", "Similarity service returned an unexpected response", {
      stage: "response_validation",
      httpStatus: response.status,
      candidateImagesSent: candidates.length,
      successfulComparisons: 0,
      failedComparisons: candidates.length,
      ...(remoteCode ? { remoteCode } : {}),
      ...(remoteMessage ? { remoteMessage } : {}),
      ...(responseBody ? { responseBody } : {}),
    });
  }
  const retryDelays = parsed.data.errors
    .map((message) => parseRetryDelaySeconds(message))
    .filter((seconds): seconds is number => seconds !== undefined);
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"))
    ?? (retryDelays.length > 0 ? Math.max(...retryDelays) : null);
  return { ...parsed.data, retryAfterSeconds };
}
