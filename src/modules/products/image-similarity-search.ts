import { Prisma } from "@prisma/client";
import { prisma } from "../../config/database.js";
import { env } from "../../config/env.js";
import { AppError } from "../auth/auth.service.js";
import {
  compareImageBatch,
  getSafeSimilarityErrorMessage,
  getSafeSimilarityResponseBody,
  SimilarityServiceError,
  type CandidateImage,
  type CandidateImageLink,
  type SimilaritySearchResponse,
} from "./image-similarity-client.js";
import { loadProductImage, ProductImageLoadError, type LoadedProductImage } from "./image-similarity-image-source.js";
import { isPlaceholderProductImage } from "./product-images.js";

const similarityProductSelect = {
  id: true,
  name: true,
  description: true,
  price: true,
  sale_price: true,
  category: { select: { id: true, name: true, slug: true } },
  brand: { select: { id: true, name: true } },
  shop: { select: { id: true, name: true, logo: true, is_verified: true } },
  images: {
    orderBy: [{ sort_order: "asc" }, { id: "asc" }],
    select: { id: true, image: true, is_primary: true, sort_order: true },
  },
} satisfies Prisma.ProductSelect;

export type SimilarityProduct = Prisma.ProductGetPayload<{ select: typeof similarityProductSelect }>;

const eligibleSimilarityProductQuery = {
  where: {
    status: "ACTIVE",
    shop: { is: { status: "APPROVED" } },
  },
  orderBy: [{ created_at: "desc" }, { id: "desc" }],
  select: similarityProductSelect,
} satisfies Prisma.ProductFindManyArgs;

type EligibleProductFinder = (
  query: typeof eligibleSimilarityProductQuery,
) => Promise<SimilarityProduct[]>;

export async function findEligibleSimilarityProducts(
  findMany: EligibleProductFinder = (query) => prisma.product.findMany(query),
): Promise<SimilarityProduct[]> {
  return findMany(eligibleSimilarityProductQuery);
}

export type ImageSimilarityProgress = {
  stage: "loading_products" | "comparing";
  totalProducts: number;
  productsWithoutImages: number;
  placeholderImagesSkipped: number;
  totalImageReferences: number;
  processedImageReferences: number;
  usableCandidateImages: number;
  completedBatches: number;
  totalBatches: number;
  successfulComparisons: number;
};

export type ImageSimilarityError = {
  productId?: string;
  imageId?: string;
  filename?: string;
  batch?: number;
  code: string;
  message: string;
  diagnostics?: ImageSimilarityBatchFailure;
};

export type ImageSimilarityBatchFailure = {
  batch: number;
  stage: string;
  httpStatus: number | null;
  code: string;
  message: string;
  candidateImagesSent: number;
  successfulComparisons: number;
  failedComparisons: number;
  remoteCode?: string;
  responseBody?: string;
  retryAfterSeconds?: number | null;
};

export type RankedImageSimilarityProduct = Omit<SimilarityProduct, "id"> & {
  id: string;
  similarity_score: number;
  matching_features: string[];
  differences: string[];
  explanation: string;
};

export type ImageSimilarityMatch = {
  filename: string;
  image_path: string;
  image_id: string;
  product_id: string;
  similarity_score: number;
  matching_features: string[];
  differences: string[];
  explanation: string;
};

export type ImageSimilaritySearchResult = {
  products: RankedImageSimilarityProduct[];
  results: ImageSimilarityMatch[];
  errors: ImageSimilarityError[];
  meta: {
    total_products: number;
    total_candidate_images: number;
    placeholder_images_skipped: number;
    successful_comparisons: number;
    completed_batches: number;
    total_batches: number;
  };
};

type ImageReference = {
  product: SimilarityProduct;
  imageId: string;
  image: string;
  imageIndex: number;
  aliases: Array<{
    product: SimilarityProduct;
    imageId: string;
    image: string;
  }>;
};

export type ImageSimilaritySearchDependencies = {
  findProducts: () => Promise<SimilarityProduct[]>;
  loadImage: (image: string) => Promise<LoadedProductImage>;
  compareBatch: (
    referenceImage: LoadedProductImage,
    candidates: CandidateImage[],
    timeoutMs?: number,
  ) => Promise<SimilaritySearchResponse>;
};

export class ImageSimilaritySearchError extends AppError {
  constructor(
    public readonly diagnostics: ImageSimilarityBatchFailure[],
    public readonly errors: ImageSimilarityError[] = [],
    public readonly totalCandidates = diagnostics.reduce(
      (total, failure) => total + failure.candidateImagesSent,
      0,
    ),
  ) {
    const firstFailure = diagnostics.find((failure) => failure.code === "RATE_LIMIT_EXCEEDED")
      ?? diagnostics[0];
    const summary = firstFailure
      ? `${firstFailure.httpStatus === null ? firstFailure.stage : `HTTP ${firstFailure.httpStatus}`} ${firstFailure.code}: ${firstFailure.message}`
      : "No comparison result was returned";
    const statusCode = firstFailure?.code === "RATE_LIMIT_EXCEEDED"
      ? 429
      : firstFailure?.code === "TIMEOUT"
        ? 504
        : firstFailure?.code === "UNAVAILABLE"
          ? 503
          : 502;
    super(`Image similarity service could not complete the search. ${summary}`, statusCode);
    this.name = "ImageSimilaritySearchError";
  }
}

const defaultDependencies: ImageSimilaritySearchDependencies = {
  findProducts: () => findEligibleSimilarityProducts(),
  loadImage: loadProductImage,
  compareBatch: (referenceImage, candidates, timeoutMs) =>
    compareImageBatch(referenceImage, candidates, fetch, timeoutMs),
};

function splitIntoBatches<T>(items: T[], batchSize: number): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    batches.push(items.slice(offset, offset + batchSize));
  }
  return batches;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      if (item !== undefined) results[index] = await mapper(item);
    }
  }));
  return results;
}

function readErrorFilename(error: unknown, candidates: Map<string, CandidateImage>): string | undefined {
  if (typeof error === "string") {
    return [...candidates.keys()].find((filename) => error.includes(filename));
  }
  if (!error || typeof error !== "object") return undefined;
  for (const key of ["filename", "candidate_filename"]) {
    const filename = Reflect.get(error, key);
    if (typeof filename === "string" && candidates.has(filename)) {
      return filename;
    }
  }
  return undefined;
}

function canonicalImageReference(image: string): string {
  const trimmed = image.trim();
  if (/^\/?uploads\/products\//i.test(trimmed)) {
    return `/${trimmed.replace(/^\/+/, "")}`;
  }
  try {
    const url = new URL(trimmed);
    url.hash = "";
    return url.toString();
  } catch {
    return trimmed;
  }
}

function getDisplayFilename(image: string): string {
  let pathname = image.split(/[?#]/, 1)[0] ?? image;
  try {
    pathname = new URL(image).pathname;
  } catch {
    // Product image paths are also stored as local /uploads paths.
  }
  const lastSegment = pathname.split(/[\\/]/).pop() || "product-image";
  try {
    return decodeURIComponent(lastSegment).slice(0, 200);
  } catch {
    return lastSegment.slice(0, 200);
  }
}

function getPublicImagePath(image: string): string {
  return /^\/?uploads\/products\//i.test(image)
    ? `/${image.replace(/^\/+/, "")}`
    : image;
}

function logImageLoadFailure(reference: ImageReference, error: unknown): string {
  const code = error instanceof ProductImageLoadError
    ? error.code
    : error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : error instanceof Error
        ? error.name
        : "UnknownError";
  console.warn("Product image skipped during similarity search", {
    productId: reference.product.id.toString(),
    imageId: reference.imageId,
    stage: "image_load",
    code,
  });
  return code;
}

function getCandidateLinks(candidate: CandidateImage): CandidateImageLink[] {
  return [
    {
      productId: candidate.productId,
      imageId: candidate.imageId,
      imagePath: candidate.imagePath,
      displayFilename: candidate.displayFilename,
    },
    ...candidate.aliases,
  ];
}

function logBatchFailure(
  batch: number,
  error: unknown,
  candidateImagesSent: number,
): ImageSimilarityBatchFailure {
  if (error instanceof SimilarityServiceError) {
    const failure: ImageSimilarityBatchFailure = {
      batch,
      code: error.code,
      stage: error.diagnostics.stage,
      httpStatus: error.diagnostics.httpStatus ?? null,
      message: error.diagnostics.remoteMessage ?? error.message,
      candidateImagesSent: error.diagnostics.candidateImagesSent,
      successfulComparisons: error.diagnostics.successfulComparisons,
      failedComparisons: error.diagnostics.failedComparisons,
      ...(error.diagnostics.remoteCode ? { remoteCode: error.diagnostics.remoteCode } : {}),
      ...(error.diagnostics.responseBody ? { responseBody: error.diagnostics.responseBody } : {}),
      ...(error.diagnostics.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: error.diagnostics.retryAfterSeconds }
        : {}),
    };
    console.error("Similarity comparison batch failed", {
      ...failure,
    });
    return failure;
  }

  const code = "BATCH_FAILED";
  const failure: ImageSimilarityBatchFailure = {
    batch,
    stage: "comparison",
    httpStatus: null,
    code,
    message: "Similarity service could not process this batch",
    candidateImagesSent,
    successfulComparisons: 0,
    failedComparisons: candidateImagesSent,
  };
  console.error("Similarity comparison batch failed", failure);
  return failure;
}

function getServiceErrorCode(message: string | undefined): string {
  if (message && /rate[\s_-]?limit(?:[\s_-]?exceeded)?|error\s+code\s*[:=]?\s*429|\b429\b|too many requests/i.test(message)) {
    return "RATE_LIMIT_EXCEEDED";
  }
  const knownCode = message?.match(/\b(INVALID_SOURCE|INVALID_IMAGE|UNAVAILABLE|INVALID_RESPONSE|TIMEOUT)\b/)?.[1];
  return knownCode ?? "COMPARISON_FAILED";
}

function makeResponseFailure(
  batch: number,
  candidatesSent: number,
  successfulComparisons: number,
  errors: string[],
  responseBody: string,
  fallbackMessage: string,
  fallbackCode: string,
  stage: string,
  retryAfterSeconds?: number | null,
): ImageSimilarityBatchFailure {
  const message = errors
    .map((error) => getSafeSimilarityErrorMessage(error))
    .filter((value): value is string => Boolean(value))
    .slice(0, 4)
    .join("; ") || fallbackMessage;
  const code = getServiceErrorCode(message) === "COMPARISON_FAILED"
    ? fallbackCode
    : getServiceErrorCode(message);
  return {
    batch,
    stage,
    httpStatus: 200,
    code,
    message,
    candidateImagesSent: candidatesSent,
    successfulComparisons,
    failedComparisons: Math.max(0, candidatesSent - successfulComparisons),
    responseBody,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function addComparisonError(
  error: unknown,
  diagnostics: ImageSimilarityBatchFailure,
  candidateByFilename: Map<string, CandidateImage>,
  errors: ImageSimilarityError[],
): void {
  const filename = readErrorFilename(error, candidateByFilename);
  const candidate = filename ? candidateByFilename.get(filename) : undefined;
  const message = getSafeSimilarityErrorMessage(error) ?? "Product image comparison failed";
  const code = getServiceErrorCode(message);
  if (candidate) {
    for (const link of getCandidateLinks(candidate)) {
      errors.push({
        productId: link.productId,
        imageId: link.imageId,
        filename: link.displayFilename,
        batch: diagnostics.batch,
        code,
        message,
        diagnostics: { ...diagnostics, code, message },
      });
    }
    return;
  }

  errors.push({
    batch: diagnostics.batch,
    code,
    message,
    diagnostics: { ...diagnostics, code, message },
  });
}

export async function searchImageSimilarity(
  referenceImage: LoadedProductImage,
  onProgress: (progress: ImageSimilarityProgress) => void = () => {},
  dependencies: ImageSimilaritySearchDependencies = defaultDependencies,
): Promise<ImageSimilaritySearchResult> {
  const searchStartedAt = Date.now();
  onProgress({
    stage: "loading_products",
    totalProducts: 0,
    productsWithoutImages: 0,
    placeholderImagesSkipped: 0,
    totalImageReferences: 0,
    processedImageReferences: 0,
    usableCandidateImages: 0,
    completedBatches: 0,
    totalBatches: 0,
    successfulComparisons: 0,
  });

  const products = await dependencies.findProducts();
  const references: ImageReference[] = [];
  const referencesByIdentity = new Map<string, ImageReference>();
  const errors: ImageSimilarityError[] = [];
  let productsWithoutImages = 0;
  let placeholderImagesSkipped = 0;

  for (const product of products) {
    const placeholderImages = product.images.filter((image) => isPlaceholderProductImage(image.image));
    placeholderImagesSkipped += placeholderImages.length;
    const seenImages = new Set<string>();
    const usableImages = product.images.filter((image) => {
      if (!image.image.trim() || isPlaceholderProductImage(image.image)) return false;
      const identity = canonicalImageReference(image.image);
      if (seenImages.has(identity)) return false;
      seenImages.add(identity);
      return true;
    });
    if (usableImages.length === 0) {
      productsWithoutImages += 1;
      errors.push({
        productId: product.id.toString(),
        code: "NO_PRODUCT_IMAGES",
        message: "Product has no non-placeholder images available for similarity comparison",
      });
      continue;
    }
    usableImages.forEach((image, index) => {
      const identity = canonicalImageReference(image.image);
      const existing = referencesByIdentity.get(identity);
      if (existing) {
        existing.aliases.push({
          product,
          imageId: image.id.toString(),
          image: image.image,
        });
        return;
      }

      const reference: ImageReference = {
        product,
        imageId: image.id.toString(),
        image: image.image,
        imageIndex: index + 1,
        aliases: [],
      };
      referencesByIdentity.set(identity, reference);
      references.push(reference);
    });
  }

  if (products.length === 0) {
    errors.push({
      code: "NO_PRODUCTS_FOUND",
      message: "No active products from approved shops are available for comparison",
    });
  }

  const imageBatches = splitIntoBatches(references, 20);
  const remainingUses = new Map<string, number>();
  for (const reference of references) {
    remainingUses.set(reference.image, (remainingUses.get(reference.image) ?? 0) + 1);
  }
  const imageCache = new Map<string, Promise<LoadedProductImage>>();
  const productsById = new Map(products.map((product) => [product.id.toString(), product]));
  const bestResultByProduct = new Map<string, RankedImageSimilarityProduct>();
  const results: ImageSimilarityMatch[] = [];
  let processedImageReferences = 0;
  let usableCandidateImages = 0;
  let completedBatches = 0;
  let successfulComparisons = 0;
  let totalCandidateImagesSent = 0;
  let successfulBatches = 0;
  const batchFailures: ImageSimilarityBatchFailure[] = [];

  const emitProgress = (stage: ImageSimilarityProgress["stage"]) => onProgress({
    stage,
    totalProducts: products.length,
    productsWithoutImages,
    placeholderImagesSkipped,
    totalImageReferences: references.length,
    processedImageReferences,
    usableCandidateImages,
    completedBatches,
    totalBatches: imageBatches.length,
    successfulComparisons,
  });

  emitProgress("comparing");

  for (const [batchIndex, imageReferences] of imageBatches.entries()) {
    if (env.IMAGE_SIMILARITY_TIMEOUT_MS - (Date.now() - searchStartedAt) <= 0) {
      const failure: ImageSimilarityBatchFailure = {
        batch: batchIndex + 1,
        stage: "search_timeout",
        httpStatus: null,
        code: "TIMEOUT",
        message: "Image similarity search exceeded its configured time limit",
        candidateImagesSent: 0,
        successfulComparisons: 0,
        failedComparisons: imageReferences.length,
      };
      batchFailures.push(failure);
      console.error("Similarity search exceeded its configured time limit", failure);
      for (const reference of imageReferences) {
        for (const link of [
          {
            productId: reference.product.id.toString(),
            imageId: reference.imageId,
            imagePath: getPublicImagePath(reference.image),
            displayFilename: getDisplayFilename(reference.image),
          },
          ...reference.aliases.map((alias) => ({
            productId: alias.product.id.toString(),
            imageId: alias.imageId,
            imagePath: getPublicImagePath(alias.image),
            displayFilename: getDisplayFilename(alias.image),
          })),
        ]) {
          errors.push({
            productId: link.productId,
            imageId: link.imageId,
            filename: link.displayFilename,
            batch: batchIndex + 1,
            code: failure.code,
            message: failure.message,
            diagnostics: failure,
          });
        }
      }
      break;
    }

    const loadedCandidates = await mapWithConcurrency(imageReferences, 4, async (reference) => {
      const cached = imageCache.get(reference.image);
      const imagePromise = cached ?? dependencies.loadImage(reference.image);
      if (!cached) imageCache.set(reference.image, imagePromise);

      try {
        const loaded = await imagePromise;
        const filename = `product_${reference.product.id}_image_${reference.imageIndex}.${loaded.extension}`;
        return {
          ...loaded,
          filename,
          productId: reference.product.id.toString(),
          imageId: reference.imageId,
          imagePath: getPublicImagePath(reference.image),
          displayFilename: getDisplayFilename(reference.image),
          aliases: reference.aliases.map((alias): CandidateImageLink => ({
            productId: alias.product.id.toString(),
            imageId: alias.imageId,
            imagePath: getPublicImagePath(alias.image),
            displayFilename: getDisplayFilename(alias.image),
          })),
        } satisfies CandidateImage;
      } catch (error) {
        const code = logImageLoadFailure(reference, error);
        for (const link of [
          {
            productId: reference.product.id.toString(),
            imageId: reference.imageId,
            imagePath: getPublicImagePath(reference.image),
            displayFilename: getDisplayFilename(reference.image),
          },
          ...reference.aliases.map((alias) => ({
            productId: alias.product.id.toString(),
            imageId: alias.imageId,
            imagePath: getPublicImagePath(alias.image),
            displayFilename: getDisplayFilename(alias.image),
          })),
        ]) {
          errors.push({
            productId: link.productId,
            imageId: link.imageId,
            filename: link.displayFilename,
            code,
            message: "Product image could not be loaded for similarity comparison",
          });
        }
        return null;
      }
    });

    for (const reference of imageReferences) {
      const remaining = (remainingUses.get(reference.image) ?? 1) - 1;
      if (remaining <= 0) {
        remainingUses.delete(reference.image);
        imageCache.delete(reference.image);
      } else {
        remainingUses.set(reference.image, remaining);
      }
    }

    const candidates = loadedCandidates.filter((candidate): candidate is CandidateImage => candidate !== null);
    usableCandidateImages += candidates.length;
    processedImageReferences += imageReferences.length;
    completedBatches += 1;

    if (candidates.length > 0) {
      const remainingTimeoutMs = env.IMAGE_SIMILARITY_TIMEOUT_MS - (Date.now() - searchStartedAt);
      if (remainingTimeoutMs <= 0) {
        const failure: ImageSimilarityBatchFailure = {
          batch: batchIndex + 1,
          stage: "search_timeout",
          httpStatus: null,
          code: "TIMEOUT",
          message: "Image similarity search exceeded its configured time limit",
          candidateImagesSent: 0,
          successfulComparisons: 0,
          failedComparisons: candidates.length,
        };
        batchFailures.push(failure);
        console.error("Similarity search exceeded its configured time limit", failure);
        for (const candidate of candidates) {
          for (const link of getCandidateLinks(candidate)) {
            errors.push({
              productId: link.productId,
              imageId: link.imageId,
              filename: link.displayFilename,
              batch: batchIndex + 1,
              code: failure.code,
              message: failure.message,
              diagnostics: failure,
            });
          }
        }
        break;
      }

      totalCandidateImagesSent += candidates.length;
      const candidateByFilename = new Map(candidates.map((candidate) => [candidate.filename, candidate]));
      let response: SimilaritySearchResponse;
      try {
        response = await dependencies.compareBatch(referenceImage, candidates, remainingTimeoutMs);
      } catch (error) {
        const failure = logBatchFailure(batchIndex + 1, error, candidates.length);
        batchFailures.push(failure);
        errors.push({
          batch: failure.batch,
          code: failure.code,
          message: failure.message,
          diagnostics: failure,
        });
        for (const candidate of candidates) {
          errors.push({
            productId: candidate.productId,
            imageId: candidate.imageId,
            filename: candidate.displayFilename,
            batch: batchIndex + 1,
            code: failure.code,
            message: failure.message,
            diagnostics: failure,
          });
        }
        emitProgress("comparing");
        if (failure.code !== "BATCH_FAILED") break;
        continue;
      }

      const responseBody = getSafeSimilarityResponseBody({
        total_candidates: response.total_candidates,
        successful_comparisons: response.successful_comparisons,
        errors: response.errors,
      }) ?? "{}";
      const responseIndicatesFailure = response.successful_comparisons !== response.results.length
        || response.errors.length > 0
        || response.total_candidates !== candidates.length
        || response.successful_comparisons > candidates.length;

      if (
        responseIndicatesFailure
        || response.successful_comparisons === 0
      ) {
        console.warn("FastAPI image similarity batch reported failures", {
          batch: batchIndex + 1,
          stage: "candidate_comparison",
          httpStatus: 200,
          candidateImagesSent: candidates.length,
          totalCandidatesReported: response.total_candidates,
          successfulComparisons: response.successful_comparisons,
          failedComparisons: Math.max(candidates.length - response.successful_comparisons, response.errors.length),
          responseBody,
          retryAfterSeconds: response.retryAfterSeconds ?? null,
          fastApiMessages: response.errors
            .map((error) => getSafeSimilarityErrorMessage(error))
            .filter((message): message is string => Boolean(message))
            .slice(0, 4),
        });
      }

      let mappedResultCount = 0;
      const matchedFilenames = new Set<string>();
      if (response.successful_comparisons > 0 && response.results.length > 0) {
        for (const result of response.results) {
          const candidate = candidateByFilename.get(result.filename);
          if (!candidate || matchedFilenames.has(result.filename)) {
            errors.push({
              batch: batchIndex + 1,
              ...(candidate ? {
                productId: candidate.productId,
                imageId: candidate.imageId,
                filename: candidate.displayFilename,
              } : {}),
              code: candidate ? "DUPLICATE_RESULT_FILENAME" : "UNKNOWN_RESULT_FILENAME",
              message: "Similarity service returned an unrecognized image result",
            });
            console.warn("Similarity service returned an unknown candidate filename", {
              batch: batchIndex + 1,
              stage: "response_validation",
              httpStatus: 200,
            });
            continue;
          }

          matchedFilenames.add(result.filename);
          mappedResultCount += 1;
          successfulComparisons += 1;
          for (const link of getCandidateLinks(candidate)) {
            const product = productsById.get(link.productId);
            if (!product) continue;
            results.push({
              filename: link.displayFilename,
              image_path: link.imagePath,
              image_id: link.imageId,
              product_id: link.productId,
              similarity_score: result.similarity_score,
              matching_features: result.matching_features,
              differences: result.differences,
              explanation: result.explanation,
            });
            const existing = bestResultByProduct.get(link.productId);
            if (existing && existing.similarity_score >= result.similarity_score) continue;
            bestResultByProduct.set(link.productId, {
              ...product,
              id: product.id.toString(),
              similarity_score: result.similarity_score,
              matching_features: result.matching_features,
              differences: result.differences,
              explanation: result.explanation,
            });
          }
        }
      }

      const batchHasUsableResults = response.successful_comparisons > 0 && mappedResultCount > 0;
      if (batchHasUsableResults) successfulBatches += 1;

      const responseFailure: ImageSimilarityBatchFailure | undefined = !batchHasUsableResults
        ? makeResponseFailure(
            batchIndex + 1,
            candidates.length,
            mappedResultCount,
            response.errors,
            responseBody,
            response.successful_comparisons === 0
              ? "FastAPI returned HTTP 200 without a successful comparison result"
              : "FastAPI reported successful comparisons but returned no usable results",
            response.successful_comparisons === 0 ? "NO_SUCCESSFUL_COMPARISONS" : "INVALID_RESPONSE",
            response.errors.length > 0 ? "candidate_comparison" : "response_validation",
            response.retryAfterSeconds,
          )
        : responseIndicatesFailure
          ? makeResponseFailure(
              batchIndex + 1,
              candidates.length,
              mappedResultCount,
              response.errors,
              responseBody,
              `FastAPI reported ${mappedResultCount} usable results out of ${candidates.length} candidates`,
              "PARTIAL_COMPARISON_FAILURE",
              response.errors.length > 0 ? "candidate_comparison" : "response_validation",
              response.retryAfterSeconds,
            )
          : undefined;

      if (responseFailure) {
        batchFailures.push(responseFailure);
        errors.push({
          batch: responseFailure.batch,
          code: responseFailure.code,
          message: responseFailure.message,
          diagnostics: responseFailure,
        });
      }

      for (const serviceError of response.errors) {
        const perImageFailure = makeResponseFailure(
          batchIndex + 1,
          candidates.length,
          mappedResultCount,
          [serviceError],
          responseBody,
          "FastAPI reported an image comparison failure",
          "COMPARISON_FAILED",
          "candidate_comparison",
          response.retryAfterSeconds,
        );
        addComparisonError(serviceError, perImageFailure, candidateByFilename, errors);
      }

      const hasRateLimitError = response.errors.some((serviceError) =>
        getServiceErrorCode(getSafeSimilarityErrorMessage(serviceError)) === "RATE_LIMIT_EXCEEDED",
      );
      if (
        hasRateLimitError
        || response.total_candidates !== candidates.length
        || response.successful_comparisons !== response.results.length
        || response.successful_comparisons > candidates.length
        || (!batchHasUsableResults && response.results.length > 0)
        || (!batchHasUsableResults && response.errors.length === 0)
      ) {
        emitProgress("comparing");
        break;
      }
    }
    emitProgress("comparing");
  }

  if (batchFailures.length > 0 && successfulBatches === 0) {
    throw new ImageSimilaritySearchError(batchFailures, errors, totalCandidateImagesSent);
  }

  const rankedProducts = [...bestResultByProduct.values()].sort(
    (left, right) => right.similarity_score - left.similarity_score || left.id.localeCompare(right.id),
  );
  results.sort(
    (left, right) => right.similarity_score - left.similarity_score
      || left.product_id.localeCompare(right.product_id)
      || left.image_id.localeCompare(right.image_id),
  );
  return {
    products: rankedProducts,
    results,
    errors,
    meta: {
      total_products: products.length,
      total_candidate_images: totalCandidateImagesSent,
      placeholder_images_skipped: placeholderImagesSkipped,
      successful_comparisons: successfulComparisons,
      completed_batches: completedBatches,
      total_batches: imageBatches.length,
    },
  };
}
