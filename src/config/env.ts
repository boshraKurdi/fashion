import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const dotenvConfig = config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../../.env") });
const fileGroqApiKey = dotenvConfig.parsed?.GROQ_API_KEY?.trim();
const processGroqApiKey = process.env.GROQ_API_KEY?.trim();
if (fileGroqApiKey && processGroqApiKey && fileGroqApiKey !== processGroqApiKey) {
  console.warn("GROQ_API_KEY from the process environment overrides the value in .env");
}

const environmentSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  IMAGE_SIMILARITY_API_URL: z.string().url().default("http://127.0.0.1:8000"),
  ADVERTISEMENT_API_URL: z.string().url()
    .default("http://127.0.0.1:8000/api/v1/advertisements/generate"),
  IMAGE_API_PUBLIC_URL: z.string().url().default("http://127.0.0.1:8000"),
  IMAGE_SIMILARITY_ALLOWED_IMAGE_HOSTS: z.string().default("images.unsplash.com"),
  IMAGE_SIMILARITY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(1800000).default(900000),
  GROQ_API_KEY: z.string().trim().min(1).optional(),
  GROQ_MODEL: z.string().trim().min(1).default("qwen/qwen3.8-27b"),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must contain at least 32 characters"),
  JWT_ACCESS_EXPIRES_IN: z
    .string()
    .regex(/^\d+[smhd]$/, "JWT_ACCESS_EXPIRES_IN must use s, m, h, or d (e.g. 30d)")
    .default("30d"),
  BCRYPT_ROUNDS: z.coerce.number().int().min(10).max(14).default(12),
  CORS_ORIGINS: z.string().default("http://localhost:3000,http://localhost:5173"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AUTH_REGISTER_LIMIT: z.coerce
    .number()
    .int()
    .min(1)
    .max(10000)
    .default(process.env.NODE_ENV === "production" ? 5 : 100),
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  SMTP_USER: z.string().trim().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.string().trim().min(1).optional(),
}).superRefine((value, context) => {
  if (value.SMTP_HOST && !value.SMTP_FROM) {
    context.addIssue({
      code: "custom",
      path: ["SMTP_FROM"],
      message: "SMTP_FROM is required when SMTP_HOST is configured",
    });
  }

  if (!value.SMTP_HOST && (value.SMTP_USER || value.SMTP_PASSWORD || value.SMTP_FROM)) {
    context.addIssue({
      code: "custom",
      path: ["SMTP_HOST"],
      message: "SMTP_HOST is required when SMTP settings are configured",
    });
  }

  if (Boolean(value.SMTP_USER) !== Boolean(value.SMTP_PASSWORD)) {
    context.addIssue({
      code: "custom",
      path: ["SMTP_PASSWORD"],
      message: "SMTP_USER and SMTP_PASSWORD must be configured together",
    });
  }

  const imageSimilarityUrl = new URL(value.IMAGE_SIMILARITY_API_URL);
  if (
    !["http:", "https:"].includes(imageSimilarityUrl.protocol) ||
    imageSimilarityUrl.username ||
    imageSimilarityUrl.password
  ) {
    context.addIssue({
      code: "custom",
      path: ["IMAGE_SIMILARITY_API_URL"],
      message: "Must be an HTTP(S) URL without embedded credentials",
    });
  }

  for (const [key, configuredUrl] of [
    ["ADVERTISEMENT_API_URL", value.ADVERTISEMENT_API_URL],
    ["IMAGE_API_PUBLIC_URL", value.IMAGE_API_PUBLIC_URL],
  ] as const) {
    const url = new URL(configuredUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      context.addIssue({
        code: "custom",
        path: [key],
        message: "Must be an HTTP(S) URL without embedded credentials",
      });
    }
  }
});

const parsedEnvironment = environmentSchema.safeParse(process.env);

if (!parsedEnvironment.success) {
  const details = parsedEnvironment.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  throw new Error(
    `Invalid environment configuration.\n` +
      `Set the required values in the hosting environment or add a .env file to the project root ` +
      `(copy .env.example to .env locally):\n` +
      details,
  );
}

export const env = parsedEnvironment.data;
export const corsOrigins = new Set(
  env.CORS_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
);

export function jwtExpiresInSeconds(): number {
  const match = /^(\d+)([smhd])$/.exec(env.JWT_ACCESS_EXPIRES_IN);

  if (!match) {
    throw new Error("JWT_ACCESS_EXPIRES_IN has an invalid duration");
  }

  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3600 : 86400;
  const seconds = amount * multiplier;

  if (!Number.isSafeInteger(seconds) || seconds < 1) {
    throw new Error("JWT_ACCESS_EXPIRES_IN is outside the supported range");
  }

  return seconds;
}
