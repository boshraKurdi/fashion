import { Router, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AppError } from "../auth/auth.service.js";
import { visualSearchUploadMiddleware } from "../../middlewares/visual-search-upload.middleware.js";
import { detectProductImageType, type LoadedProductImage } from "./image-similarity-image-source.js";
import {
  imageSimilarityJobs,
  type ImageSimilarityJobQueue,
} from "./image-similarity-jobs.js";
import {
  ImageSimilaritySearchError,
  searchImageSimilarity,
  type ImageSimilarityError,
  type ImageSimilaritySearchResult,
} from "./image-similarity-search.js";

const jobIdSchema = z.string().uuid();
const extensionByMimeType = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
} as const;
const rateLimitMessage =
  "AI usage quota has been exceeded. Please try the image search again later.";

type ImageSimilarityRunner = (referenceImage: LoadedProductImage) => Promise<ImageSimilaritySearchResult>;

type PublicSimilarityError = {
  product_id?: string;
  image_id?: string;
  filename?: string;
  code: string;
  message: string;
};

function getReferenceImage(req: Request): LoadedProductImage {
  const file = req.file;
  if (!file) {
    throw new AppError("Upload a reference image using the image or file field", 400);
  }

  const mimeType = detectProductImageType(file.buffer);
  if (!mimeType) {
    throw new AppError("Reference image must be a valid JPEG, PNG, or WebP image", 400);
  }
  return {
    buffer: file.buffer,
    mimeType,
    extension: extensionByMimeType[mimeType],
  };
}

function toPublicErrors(errors: ImageSimilarityError[]): PublicSimilarityError[] {
  const candidateBatches = new Set(
    errors.filter((error) => error.batch !== undefined && error.productId)
      .map((error) => error.batch),
  );
  return errors
    .filter((error) => error.productId || error.batch === undefined || !candidateBatches.has(error.batch))
    .map((error) => {
      const code = error.code === "RATE_LIMIT_EXCEEDED" ? "AI_RATE_LIMIT_EXCEEDED" : error.code;
      const message = error.code === "RATE_LIMIT_EXCEEDED"
        ? rateLimitMessage
        : error.code === "NO_PRODUCT_IMAGES"
          ? "This product has no usable images to compare"
          : error.code === "NO_PRODUCTS_FOUND"
            ? "No active products from approved shops are available for comparison"
            : error.code === "TIMEOUT"
              ? "Image comparison timed out"
              : error.productId
                ? "Product image comparison failed"
                : "Image similarity service could not complete the search";
      return {
        ...(error.productId ? { product_id: error.productId } : {}),
        ...(error.imageId ? { image_id: error.imageId } : {}),
        ...(error.filename ? { filename: error.filename } : {}),
        code,
        message,
      };
    });
}

function sendCompletedSearch(res: Response, result: ImageSimilaritySearchResult): void {
  const publicErrors = toPublicErrors(result.errors);
  const rateLimitError = result.errors.find((error) => error.code === "RATE_LIMIT_EXCEEDED");
  const rateLimitDiagnostics = rateLimitError?.diagnostics;
  const noProducts = result.meta.total_products === 0;
  const rateLimitSource = rateLimitDiagnostics?.httpStatus === 200 ? "groq" : "fastapi";
  res.status(200).json({
    success: true,
    message: rateLimitError
      ? "Image similarity search completed partially because the AI usage quota was exceeded"
      : noProducts
        ? "No eligible products were found for comparison"
        : "Image similarity search completed",
    ...(publicErrors.length > 0 ? { partial: result.results.length > 0 } : {}),
    ...(rateLimitError ? {
      code: "AI_RATE_LIMIT_EXCEEDED",
      retry_after_seconds: rateLimitDiagnostics?.retryAfterSeconds ?? null,
      source: rateLimitSource,
      stage: rateLimitDiagnostics?.stage ?? "candidate_comparison",
    } : {}),
    total_candidates: result.meta.total_candidate_images,
    successful_comparisons: result.meta.successful_comparisons,
    results: result.results,
    errors: publicErrors,
    meta: {
      total_products: result.meta.total_products,
      placeholder_images_skipped: result.meta.placeholder_images_skipped,
      completed_batches: result.meta.completed_batches,
      total_batches: result.meta.total_batches,
    },
  });
}

function sendSearchFailure(res: Response, error: ImageSimilaritySearchError): void {
  const rateLimitFailure = error.diagnostics.find((failure) => failure.code === "RATE_LIMIT_EXCEEDED");
  const primaryFailure = rateLimitFailure ?? error.diagnostics[0];
  const rateLimited = Boolean(rateLimitFailure);
  const rateLimitSource = rateLimitFailure?.httpStatus === 200 ? "groq" : "fastapi";
  const code = rateLimited
    ? "AI_RATE_LIMIT_EXCEEDED"
    : primaryFailure?.code === "TIMEOUT"
      ? "AI_SEARCH_TIMEOUT"
      : "AI_SERVICE_ERROR";
  const message = rateLimited
    ? rateLimitMessage
    : primaryFailure?.code === "TIMEOUT"
      ? "Image similarity search exceeded its time limit. Please try again later."
      : "The image similarity service could not complete the search. Please try again later.";
  const errors = toPublicErrors(error.errors);
  if (errors.length === 0) {
    errors.push({
      code,
      message,
    });
  }

  const failedComparisons = error.diagnostics.reduce(
    (total, failure) => total + failure.failedComparisons,
    0,
  );
  res.status(rateLimited ? 429 : primaryFailure?.code === "TIMEOUT" ? 504 : error.statusCode).json({
    success: false,
    code,
    message,
    ...(rateLimited ? {
      retry_after_seconds: rateLimitFailure?.retryAfterSeconds ?? null,
      source: rateLimitSource,
      stage: rateLimitFailure?.stage ?? "candidate_comparison",
    } : primaryFailure ? {
      source: "fastapi",
      stage: primaryFailure.stage,
    } : {}),
    data: {
      total_candidates: error.totalCandidates,
      successful_comparisons: 0,
      failed_comparisons: Math.min(error.totalCandidates, failedComparisons || error.totalCandidates),
      results: [],
      errors,
    },
  });
}

export function createImageSimilarityRouter(
  jobs: Pick<ImageSimilarityJobQueue, "start" | "get"> = imageSimilarityJobs,
  runSearch: ImageSimilarityRunner = searchImageSimilarity,
) {
  const router = Router();
  const imageSimilarityLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 3,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler(_req, res) {
      res.status(429).json({
        success: false,
        code: "IMAGE_SIMILARITY_REQUEST_LIMIT_EXCEEDED",
        message: "Too many image similarity searches. Try again later.",
      });
    },
  });

  router.post(
    "/image-similarity-search",
    imageSimilarityLimiter,
    visualSearchUploadMiddleware,
    async (req, res, next) => {
      try {
        const result = await runSearch(getReferenceImage(req));
        sendCompletedSearch(res, result);
      } catch (error) {
        if (error instanceof ImageSimilaritySearchError) {
          sendSearchFailure(res, error);
          return;
        }
        next(error);
      }
    },
  );

  router.post(
    "/image-similarity-search/jobs",
    imageSimilarityLimiter,
    visualSearchUploadMiddleware,
    (req, res) => {
      const job = jobs.start(getReferenceImage(req));
      res.status(202).json({
        success: true,
        message: "Image similarity search started",
        data: {
          jobId: job.jobId,
          status: job.status,
          statusUrl: `/api/v1/products/image-similarity-search/${job.jobId}`,
          progress: job.progress,
        },
      });
    },
  );

  router.get("/image-similarity-search/:jobId", (req, res) => {
    const parsedJobId = jobIdSchema.safeParse(req.params.jobId);
    if (!parsedJobId.success) {
      throw new AppError("Image search job was not found", 404);
    }

    const job = jobs.get(parsedJobId.data);
    if (!job) {
      throw new AppError("Image search job was not found or has expired", 404);
    }

    res.status(200).json({
      success: true,
      message: "Image similarity search status retrieved",
      data: job,
    });
  });

  return router;
}

export const imageSimilarityRouter = createImageSimilarityRouter();
