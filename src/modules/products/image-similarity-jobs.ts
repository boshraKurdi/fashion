import { randomUUID } from "node:crypto";
import { AppError } from "../auth/auth.service.js";
import type { LoadedProductImage } from "./image-similarity-image-source.js";
import type {
  ImageSimilarityBatchFailure,
  ImageSimilarityProgress,
  ImageSimilaritySearchResult,
} from "./image-similarity-search.js";
import { ImageSimilaritySearchError, searchImageSimilarity } from "./image-similarity-search.js";

export type ImageSimilarityJobStatus = "queued" | "running" | "completed" | "failed";

export type ImageSimilarityJobSnapshot = {
  jobId: string;
  status: ImageSimilarityJobStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  progress: ImageSimilarityProgress;
  result?: ImageSimilaritySearchResult;
  error?: string;
  errorDetails?: ImageSimilarityBatchFailure[];
};

type JobRecord = {
  id: string;
  status: ImageSimilarityJobStatus;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  referenceImage: LoadedProductImage | null;
  progress: ImageSimilarityProgress;
  result?: ImageSimilaritySearchResult;
  error?: string;
  errorDetails?: ImageSimilarityBatchFailure[];
};

export type ImageSimilarityExecutor = (
  referenceImage: LoadedProductImage,
  onProgress: (progress: ImageSimilarityProgress) => void,
) => Promise<ImageSimilaritySearchResult>;

const initialProgress: ImageSimilarityProgress = {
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
};

const maxAcceptedJobs = 5;
const completedJobRetentionMs = 30 * 60 * 1000;
const maxRetainedCompletedJobs = 50;

export class ImageSimilarityJobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly queue: string[] = [];
  private workerRunning = false;

  constructor(
    private readonly execute: ImageSimilarityExecutor = searchImageSimilarity,
    private readonly now: () => number = Date.now,
  ) {}

  start(referenceImage: LoadedProductImage): ImageSimilarityJobSnapshot {
    this.pruneExpiredJobs();
    const activeCount = [...this.jobs.values()].filter(
      (job) => job.status === "queued" || job.status === "running",
    ).length;
    if (activeCount >= maxAcceptedJobs) {
      throw new AppError("Too many image searches are queued; try again shortly", 429);
    }

    const job: JobRecord = {
      id: randomUUID(),
      status: "queued",
      createdAt: this.now(),
      referenceImage,
      progress: { ...initialProgress },
    };
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this.scheduleWorker();
    return this.toSnapshot(job);
  }

  get(jobId: string): ImageSimilarityJobSnapshot | null {
    this.pruneExpiredJobs();
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : null;
  }

  private scheduleWorker(): void {
    if (this.workerRunning) return;
    this.workerRunning = true;
    void this.processQueue();
  }

  private async processQueue(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const jobId = this.queue.shift();
        const job = jobId ? this.jobs.get(jobId) : undefined;
        if (!job || job.status !== "queued" || !job.referenceImage) continue;

        job.status = "running";
        job.startedAt = this.now();
        try {
          job.result = await this.execute(job.referenceImage, (progress) => {
            job.progress = { ...progress };
          });
          job.status = "completed";
        } catch (error) {
          job.status = "failed";
          job.error = error instanceof AppError
            ? error.message
            : "Image similarity search failed";
          if (error instanceof ImageSimilaritySearchError) {
            job.errorDetails = error.diagnostics.map((diagnostic) => ({ ...diagnostic }));
          }
          console.error("Image similarity search job failed", {
            jobId: job.id,
            error: error instanceof Error ? error.name : "UnknownError",
          });
        } finally {
          job.referenceImage = null;
          job.completedAt = this.now();
          this.pruneExpiredJobs();
        }
      }
    } finally {
      this.workerRunning = false;
      if (this.queue.length > 0) this.scheduleWorker();
    }
  }

  private pruneExpiredJobs(): void {
    const now = this.now();
    const completed = [...this.jobs.values()]
      .filter((job) => job.completedAt !== undefined)
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));

    for (const job of completed) {
      if (now - (job.completedAt ?? now) >= completedJobRetentionMs) {
        this.jobs.delete(job.id);
      }
    }

    const retained = [...this.jobs.values()]
      .filter((job) => job.completedAt !== undefined)
      .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
    while (retained.length > maxRetainedCompletedJobs) {
      const expired = retained.shift();
      if (expired) this.jobs.delete(expired.id);
    }
  }

  private toSnapshot(job: JobRecord): ImageSimilarityJobSnapshot {
    return {
      jobId: job.id,
      status: job.status,
      createdAt: new Date(job.createdAt).toISOString(),
      ...(job.startedAt !== undefined ? { startedAt: new Date(job.startedAt).toISOString() } : {}),
      ...(job.completedAt !== undefined ? { completedAt: new Date(job.completedAt).toISOString() } : {}),
      progress: { ...job.progress },
      ...(job.result ? { result: job.result } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.errorDetails
        ? { errorDetails: job.errorDetails.map((diagnostic) => ({ ...diagnostic })) }
        : {}),
    };
  }
}

export const imageSimilarityJobs = new ImageSimilarityJobQueue();
