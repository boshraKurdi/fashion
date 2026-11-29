import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import test from "node:test";
import type { LoadedProductImage } from "./image-similarity-image-source.js";
import {
  findEligibleSimilarityProducts,
  searchImageSimilarity,
  ImageSimilaritySearchError,
  type ImageSimilaritySearchDependencies,
  type ImageSimilarityProgress,
  type SimilarityProduct,
} from "./image-similarity-search.js";
import type { CandidateImage } from "./image-similarity-client.js";
import { ProductImageLoadError } from "./image-similarity-image-source.js";

const loadedImage: LoadedProductImage = {
  buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  mimeType: "image/png",
  extension: "png",
};

function product(id: number, imagePaths: string[]): SimilarityProduct {
  return {
    id: BigInt(id),
    name: `Product ${id}`,
    description: `Description for product ${id}`,
    price: new Prisma.Decimal(100 + id),
    sale_price: null,
    category: { id: 1n, name: "Clothing", slug: "clothing" },
    brand: { id: 1n, name: "Brand" },
    shop: { id: 1n, name: "Approved Shop", logo: null, is_verified: true },
    images: imagePaths.map((image, index) => ({
      id: BigInt(index + 1),
      image,
      is_primary: index === 0,
      sort_order: index,
    })),
  };
}

function dependencies(
  products: SimilarityProduct[],
  overrides: Partial<ImageSimilaritySearchDependencies> = {},
): ImageSimilaritySearchDependencies {
  return {
    findProducts: async () => products,
    loadImage: async () => loadedImage,
    compareBatch: async (_reference, candidates) => ({
      total_candidates: candidates.length,
      successful_comparisons: candidates.length,
      results: candidates.map((candidate) => ({
        filename: candidate.filename,
        similarity_score: 60,
        matching_features: ["matching silhouette"],
        differences: ["minor color difference"],
        explanation: "Similar item",
      })),
      errors: [],
    }),
    ...overrides,
  };
}

test("queries active products only from approved shops and retrieves their image relations", async () => {
  const expectedProducts = [product(1, ["product.png"])];
  let receivedEligibilityFilter: unknown;
  let selectedImages = false;

  const products = await findEligibleSimilarityProducts(async (query) => {
    receivedEligibilityFilter = {
      status: query.where.status,
      shop: query.where.shop,
    };
    selectedImages = Boolean(query.select.images);
    return expectedProducts;
  });

  assert.equal(products, expectedProducts);
  assert.deepEqual(receivedEligibilityFilter, {
    status: "ACTIVE",
    shop: { is: { status: "APPROVED" } },
  });
  assert.equal(selectedImages, true);
});

test("batches all candidate images and keeps each product's highest-ranked comparison", async () => {
  const repeatedPath = "https://images.unsplash.com/shared-image.png";
  const firstProduct = product(1, [
    repeatedPath,
    ...Array.from({ length: 19 }, (_, index) => `https://images.unsplash.com/a-${index}.png`),
    "https://images.unsplash.com/a-last.png",
  ]);
  const secondProduct = product(2, ["https://images.unsplash.com/b.png"]);
  const batches: string[][] = [];
  const loadedPaths = new Map<string, number>();
  const deps = dependencies([firstProduct, secondProduct], {
    loadImage: async (image) => {
      loadedPaths.set(image, (loadedPaths.get(image) ?? 0) + 1);
      return loadedImage;
    },
    compareBatch: async (_reference, candidates) => {
      batches.push(candidates.map((candidate) => candidate.filename));
      return {
        total_candidates: candidates.length,
        successful_comparisons: candidates.length,
        results: candidates.map((candidate) => {
          const isBestFirstProductImage = candidate.filename === "product_1_image_2.png";
          return {
            filename: candidate.filename,
            similarity_score: isBestFirstProductImage
              ? 99
              : candidate.productId === "2" ? 80 : 65,
            matching_features: [candidate.filename],
            differences: [],
            explanation: `Compared ${candidate.filename}`,
          };
        }),
        errors: [],
      };
    },
  });

  const result = await searchImageSimilarity(loadedImage, undefined, deps);

  assert.deepEqual(batches.map((batch) => batch.length), [20, 2]);
  assert.equal(batches.flat().length, 22);
  assert.equal(new Set(batches.flat()).size, 22);
  assert.equal(loadedPaths.get(repeatedPath), 1);
  assert.deepEqual(result.products.map((item) => item.id), ["1", "2"]);
  assert.equal(result.products[0]?.similarity_score, 99);
  assert.deepEqual(result.products[0]?.matching_features, ["product_1_image_2.png"]);
  assert.equal(result.products.length, 2);
  assert.equal(result.meta.total_candidate_images, 22);
  assert.equal(result.meta.placeholder_images_skipped, 0);
  assert.equal(result.meta.successful_comparisons, 22);
});

test("deduplicates repeated images per product and returns correctly linked sorted image results", async () => {
  const firstPath = "https://images.unsplash.com/item-first.png";
  const secondPath = "https://images.unsplash.com/item-second.png";
  const productWithDuplicate = product(21, [firstPath, firstPath, secondPath]);
  let sentCandidates: CandidateImage[] = [];
  const result = await searchImageSimilarity(loadedImage, undefined, dependencies([productWithDuplicate], {
    compareBatch: async (_reference, candidates) => {
      sentCandidates = candidates;
      return {
        total_candidates: candidates.length,
        successful_comparisons: candidates.length,
        results: candidates.map((candidate) => ({
          filename: candidate.filename,
          similarity_score: candidate.imagePath === secondPath ? 91 : 42,
          matching_features: [candidate.imageId],
          differences: [],
          explanation: candidate.imagePath,
        })),
        errors: [],
      };
    },
  }));

  assert.equal(sentCandidates.length, 2);
  assert.deepEqual(result.results.map((match) => match.similarity_score), [91, 42]);
  assert.deepEqual(result.results[0], {
    filename: "item-second.png",
    image_path: secondPath,
    image_id: "3",
    product_id: "21",
    similarity_score: 91,
    matching_features: ["3"],
    differences: [],
    explanation: secondPath,
  });
  assert.equal(result.meta.total_candidate_images, 2);
});

test("sends a shared image once but preserves every product and image association", async () => {
  const sharedImage = "https://images.unsplash.com/shared-product.png";
  const secondProduct = product(2, [sharedImage]);
  secondProduct.images[0] = { ...secondProduct.images[0]!, id: 2n };
  let requests = 0;
  const result = await searchImageSimilarity(
    loadedImage,
    undefined,
    dependencies([product(1, [sharedImage]), secondProduct], {
      compareBatch: async (_reference, candidates) => {
        requests += 1;
        assert.equal(candidates.length, 1);
        return {
          total_candidates: 1,
          successful_comparisons: 1,
          results: [{
            filename: candidates[0]!.filename,
            similarity_score: 83,
            matching_features: ["same garment"],
            differences: [],
            explanation: "Matching shared image",
          }],
          errors: [],
        };
      },
    }),
  );

  assert.equal(requests, 1);
  assert.equal(result.meta.total_candidate_images, 1);
  assert.equal(result.meta.successful_comparisons, 1);
  assert.deepEqual(result.results.map((match) => match.product_id), ["1", "2"]);
  assert.deepEqual(result.results.map((match) => match.image_id), ["1", "2"]);
  assert.deepEqual(result.products.map((item) => item.id), ["1", "2"]);
});

test("returns a public upload path instead of a server filesystem path", async () => {
  const result = await searchImageSimilarity(
    loadedImage,
    undefined,
    dependencies([product(5, ["uploads/products/local-item.webp"])]),
  );
  assert.equal(result.results[0]?.image_path, "/uploads/products/local-item.webp");
  assert.doesNotMatch(result.results[0]?.image_path ?? "", /^[A-Za-z]:|^\/(?:var|home)\//i);
});

test("excludes stored placeholder images before loading comparison candidates", async () => {
  const placeholders = product(6, [
    "/uploads/product-placeholder.jpg",
    "https://api.example.test/api/v1/product-placeholder.svg",
  ]);
  const realProduct = product(1, ["/uploads/products/real-product.png"]);
  const loadedPaths: string[] = [];
  let progress: ImageSimilarityProgress | undefined;
  const deps = dependencies([placeholders, realProduct], {
    loadImage: async (image) => {
      loadedPaths.push(image);
      return loadedImage;
    },
  });

  const result = await searchImageSimilarity(loadedImage, (value) => {
    progress = value;
  }, deps);

  assert.deepEqual(loadedPaths, ["/uploads/products/real-product.png"]);
  assert.equal(result.meta.total_candidate_images, 1);
  assert.equal(result.meta.placeholder_images_skipped, 2);
  assert.equal(progress?.placeholderImagesSkipped, 2);
  assert.ok(result.errors.some((error) => error.productId === "6" && error.code === "NO_PRODUCT_IMAGES"));
  assert.ok(!result.errors.some((error) => error.code === "INVALID_SOURCE"));
});

test("returns successful matches alongside missing-image and candidate failures", async () => {
  const products = [
    product(1, ["https://images.unsplash.com/success.png"]),
    product(2, ["https://images.unsplash.com/failed.png"]),
    product(3, []),
  ];
  const deps = dependencies(products, {
    compareBatch: async (_reference, candidates) => ({
      total_candidates: candidates.length,
      successful_comparisons: 1,
      results: [{
        filename: candidates[0]!.filename,
        similarity_score: 90,
        matching_features: ["same shape"],
        differences: [],
        explanation: "Strong match",
      }],
      errors: [`${candidates[1]!.filename}: comparison failed`],
    }),
  });

  const result = await searchImageSimilarity(loadedImage, undefined, deps);

  assert.deepEqual(result.products.map((item) => item.id), ["1"]);
  assert.ok(result.errors.some((error) => error.code === "NO_PRODUCT_IMAGES" && error.productId === "3"));
  assert.ok(result.errors.some((error) => error.code === "COMPARISON_FAILED" && error.productId === "2"));
  const comparisonFailure = result.errors.find((error) => error.productId === "2");
  assert.equal(comparisonFailure?.diagnostics?.httpStatus, 200);
  assert.equal(comparisonFailure?.diagnostics?.candidateImagesSent, 2);
  assert.equal(comparisonFailure?.diagnostics?.successfulComparisons, 1);
  assert.equal(comparisonFailure?.diagnostics?.failedComparisons, 1);
});

test("retains FastAPI candidate error details and logs batch diagnostics", async () => {
  const products = [
    product(1, ["first.png"]),
    product(2, ["second.png"]),
  ];
  const logEntries: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    logEntries.push(args);
  };
  try {
    const result = await searchImageSimilarity(loadedImage, undefined, dependencies(products, {
      compareBatch: async (_reference, candidates) => ({
        total_candidates: candidates.length,
        successful_comparisons: 1,
        results: [{
          filename: candidates[0]!.filename,
          similarity_score: 90,
          matching_features: ["same shape"],
          differences: [],
          explanation: "Strong match",
        }],
        errors: [`${candidates[1]!.filename}: INVALID_SOURCE - image bytes could not be decoded`],
      }),
    }));

    const failed = result.errors.find((error) => error.productId === "2");
    assert.equal(failed?.code, "INVALID_SOURCE");
    assert.equal(failed?.message, "product_2_image_1.png: INVALID_SOURCE - image bytes could not be decoded");
  } finally {
    console.warn = originalWarn;
  }

  const diagnostics = JSON.stringify(logEntries);
  assert.match(diagnostics, /candidate_comparison/);
  assert.match(diagnostics, /httpStatus/);
  assert.match(diagnostics, /candidateImagesSent/);
  assert.match(diagnostics, /successfulComparisons/);
  assert.match(diagnostics, /failedComparisons/);
  assert.match(diagnostics, /INVALID_SOURCE - image bytes could not be decoded/);
});

test("classifies and redacts upstream rate-limit errors", async () => {
  const result = await searchImageSimilarity(
    loadedImage,
    undefined,
    dependencies([product(1, ["first.png"]), product(2, ["second.png"])], {
      compareBatch: async (_reference, candidates) => ({
        total_candidates: candidates.length,
        successful_comparisons: 1,
        results: [{
          filename: candidates[0]!.filename,
          similarity_score: 80,
          matching_features: [],
          differences: [],
          explanation: "Match",
        }],
        errors: [
          `${candidates[1]!.filename}: rate_limit_exceeded organization org_private access_token=hidden https://provider.example/settings`,
        ],
      }),
    }),
  );

  const failure = result.errors.find((error) => error.productId === "2");
  assert.equal(failure?.code, "RATE_LIMIT_EXCEEDED");
  assert.ok(failure?.message.includes("rate_limit_exceeded"));
  assert.ok(!failure?.message.includes("org_private"));
  assert.ok(!failure?.message.includes("hidden"));
  assert.ok(!failure?.message.includes("provider.example"));
});

test("treats HTTP 200 with zero successful comparisons as a failed search with details", async () => {
  const deps = dependencies([product(1, ["candidate.png"])], {
    compareBatch: async () => ({
      total_candidates: 1,
      successful_comparisons: 0,
      results: [],
      errors: ["rate_limit_exceeded organization org_private access_token=hidden https://provider.example/settings"],
    }),
  });

  await assert.rejects(
    searchImageSimilarity(loadedImage, undefined, deps),
    (error: unknown) => error instanceof ImageSimilaritySearchError
      && error.message.includes("HTTP 200")
      && error.message.includes("RATE_LIMIT_EXCEEDED")
      && error.diagnostics[0]?.stage === "candidate_comparison"
      && error.diagnostics[0]?.httpStatus === 200
      && error.diagnostics[0]?.candidateImagesSent === 1
      && error.diagnostics[0]?.successfulComparisons === 0
      && error.diagnostics[0]?.failedComparisons === 1
      && error.diagnostics[0]?.responseBody?.includes("rate_limit_exceeded") === true
      && !error.diagnostics[0]?.responseBody?.includes("org_private")
      && !error.diagnostics[0]?.responseBody?.includes("hidden"),
  );
});

test("stops later batches when HTTP 200 reports a Groq rate limit", async () => {
  let requests = 0;
  const candidates = Array.from({ length: 21 }, (_, index) => `candidate-${index}.png`);
  const deps = dependencies([product(1, candidates)], {
    compareBatch: async (_reference, batch) => {
      requests += 1;
      return {
        total_candidates: batch.length,
        successful_comparisons: 0,
        results: [],
        errors: [`${batch[0]!.filename}: Error code: 429 - rate_limit_exceeded; try again in 45 seconds`],
        retryAfterSeconds: 45,
      };
    },
  });

  await assert.rejects(
    searchImageSimilarity(loadedImage, undefined, deps),
    (error: unknown) => error instanceof ImageSimilaritySearchError
      && error.statusCode === 429
      && error.diagnostics[0]?.code === "RATE_LIMIT_EXCEEDED"
      && error.diagnostics[0]?.retryAfterSeconds === 45
      && error.totalCandidates === 20,
  );
  assert.equal(requests, 1);
});

test("keeps successful comparisons and does not send later batches after a partial rate limit", async () => {
  let requests = 0;
  const candidates = Array.from({ length: 21 }, (_, index) => `candidate-${index}.png`);
  const result = await searchImageSimilarity(loadedImage, undefined, dependencies([product(1, candidates)], {
    compareBatch: async (_reference, batch) => {
      requests += 1;
      return {
        total_candidates: batch.length,
        successful_comparisons: 1,
        results: [{
          filename: batch[0]!.filename,
          similarity_score: 88,
          matching_features: ["same shape"],
          differences: [],
          explanation: "Strong match",
        }],
        errors: [`${batch[1]!.filename}: RATE_LIMIT_EXCEEDED, try again in 30 seconds`],
        retryAfterSeconds: 30,
      };
    },
  }));

  assert.equal(requests, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]?.similarity_score, 88);
  assert.equal(result.meta.total_candidate_images, 20);
  assert.equal(result.errors.find((error) => error.code === "RATE_LIMIT_EXCEEDED")?.diagnostics?.retryAfterSeconds, 30);
});

test("rejects HTTP 200 responses with success counts but no result entries", async () => {
  const deps = dependencies([product(1, ["candidate.png"])], {
    compareBatch: async () => ({
      total_candidates: 1,
      successful_comparisons: 1,
      results: [],
      errors: [],
    }),
  });

  await assert.rejects(
    searchImageSimilarity(loadedImage, undefined, deps),
    (error: unknown) => error instanceof ImageSimilaritySearchError
      && error.diagnostics[0]?.stage === "response_validation"
      && error.diagnostics[0]?.httpStatus === 200
      && error.diagnostics[0]?.code === "INVALID_RESPONSE",
  );
});

test("stops batching on HTTP 200 with no results and no per-image errors", async () => {
  let requests = 0;
  await assert.rejects(
    searchImageSimilarity(
      loadedImage,
      undefined,
      dependencies([product(1, Array.from({ length: 21 }, (_, index) => `image-${index}.png`))], {
        compareBatch: async (_reference, candidates) => {
          requests += 1;
          return {
            total_candidates: candidates.length,
            successful_comparisons: 0,
            results: [],
            errors: [],
          };
        },
      }),
    ),
    (error: unknown) => error instanceof ImageSimilaritySearchError
      && error.diagnostics[0]?.code === "NO_SUCCESSFUL_COMPARISONS",
  );
  assert.equal(requests, 1);
});

test("returns a clear empty result when no eligible products or usable images exist", async () => {
  const noProducts = await searchImageSimilarity(loadedImage, undefined, dependencies([]));
  assert.equal(noProducts.meta.total_candidate_images, 0);
  assert.deepEqual(noProducts.results, []);
  assert.ok(noProducts.errors.some((error) => error.code === "NO_PRODUCTS_FOUND"));

  const placeholders = await searchImageSimilarity(
    loadedImage,
    undefined,
    dependencies([product(7, ["/uploads/product-placeholder.jpg"])]),
  );
  assert.equal(placeholders.meta.total_candidate_images, 0);
  assert.equal(placeholders.meta.placeholder_images_skipped, 1);
  assert.ok(placeholders.errors.some((error) => error.code === "NO_PRODUCT_IMAGES"));
});

test("skips an unavailable product image without discarding other candidates", async () => {
  const deps = dependencies([product(1, ["unavailable.png", "available.png"])], {
    loadImage: async (image) => {
      if (image === "unavailable.png") {
        throw new ProductImageLoadError("UNAVAILABLE", "private download details");
      }
      return loadedImage;
    },
  });

  const result = await searchImageSimilarity(loadedImage, undefined, deps);

  assert.equal(result.products.length, 1);
  assert.ok(result.errors.some((error) => error.code === "UNAVAILABLE" && error.productId === "1"));
});

test("keeps successful batches when another candidate batch fails", async () => {
  const products = [product(1, Array.from({ length: 21 }, (_, index) => `image-${index}`))];
  let batchNumber = 0;
  const deps = dependencies(products, {
    compareBatch: async (_reference, candidates) => {
      batchNumber += 1;
      if (batchNumber === 1) throw new Error("private FastAPI details");
      return {
        total_candidates: candidates.length,
        successful_comparisons: 1,
        results: [{
          filename: candidates[0]!.filename,
          similarity_score: 75,
          matching_features: [],
          differences: [],
          explanation: "Match",
        }],
        errors: [],
      };
    },
  });

  const result = await searchImageSimilarity(loadedImage, undefined, deps);

  assert.equal(batchNumber, 2);
  assert.equal(result.products.length, 1);
  assert.ok(result.errors.some((error) => error.batch === 1 && error.code === "BATCH_FAILED"));
});

test("does not turn a complete FastAPI outage into empty search results", async () => {
  const deps = dependencies([product(1, ["available.png"])], {
    compareBatch: async () => {
      throw new Error("private FastAPI details");
    },
  });
  await assert.rejects(
    searchImageSimilarity(loadedImage, undefined, deps),
    (error: unknown) => error instanceof ImageSimilaritySearchError
      && error.statusCode === 502
      && error.diagnostics[0]?.code === "BATCH_FAILED",
  );
});
