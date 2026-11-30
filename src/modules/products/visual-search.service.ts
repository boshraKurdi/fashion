
import axios from "axios";
import { z } from "zod";

import { env } from "../../config/env.js";
import { AppError } from "../auth/auth.service.js";
import type { ClothingAttributes } from "./product-visual-match.js";

// ============================================
// Configuration
// ============================================

const groqApiUrl =
  "https://api.groq.com/openai/v1/chat/completions";

const groqModelsUrl =
  "https://api.groq.com/openai/v1/models";

const REQUEST_TIMEOUT = 30_000;
const MAX_IMAGE_SIZE = 20 * 1024 * 1024;

const SUPPORTED_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
];

// ============================================
// Zod Schemas
// ============================================

const groqResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string(),
      }),
      finish_reason: z.string().optional(),
    })
  ).min(1),
});

const groqErrorResponseSchema = z.object({
  error: z.union([
    z.string(),
    z.object({
      code: z.union([z.string(), z.number()]).optional(),
      message: z.string().optional(),
      type: z.string().optional(),
    }).passthrough(),
  ]).optional(),

  message: z.string().optional(),
});

const clothingAttributesSchema = z.object({
  category: z.string().trim().max(80).default(""),
  gender: z.string().trim().max(40).default(""),
  primary_color: z.string().trim().max(40).default(""),

  secondary_colors: z.array(
    z.string().trim().min(1).max(40)
  ).max(5).default([]),

  pattern: z.string().trim().max(60).default(""),
  style: z.string().trim().max(60).default(""),

  keywords: z.array(
    z.string().trim().min(1).max(60)
  ).max(10).default([]),
});

// ============================================
// Helpers
// ============================================

function getApiKey(): string {
  const apiKey = env.GROQ_API_KEY?.trim();

  if (!apiKey) {
    throw new AppError(
      "Image search is not configured",
      503
    );
  }

  return apiKey;
}

function getModel(): string {
  const model = env.GROQ_MODEL?.trim();

  if (!model) {
    throw new AppError(
      "Groq model is not configured",
      503
    );
  }

  return model;
}

function getGroqHeaders() {
  return {
    Authorization: `Bearer ${getApiKey()}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "LamsetFanwood/1.0",
  };
}

function sanitizeError(message: string): string {
  return message
    .replace(/gsk_[A-Za-z0-9_-]+/gi, "[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function getGroqErrorDetail(data: unknown): string {
  const parsed = groqErrorResponseSchema.safeParse(data);

  if (!parsed.success) {
    return "Groq returned an unexpected error response";
  }

  const error = parsed.data.error;

  if (typeof error === "string") {
    return sanitizeError(error);
  }

  if (error) {
    const details = [
      error.code != null ? `Code: ${error.code}` : "",
      error.type ? `Type: ${error.type}` : "",
      error.message ?? "",
    ].filter(Boolean).join(" | ");

    if (details) {
      return sanitizeError(details);
    }
  }

  if (parsed.data.message) {
    return sanitizeError(parsed.data.message);
  }

  return "Unknown Groq error";
}

function getGroqErrorMessage(status?: number): string {
  switch (status) {
    case 400:
      return "Groq rejected the request. Check the request parameters and image format.";

    case 401:
      return "Groq rejected the API key. Check your configured API key.";

    case 403:
      return "Groq returned 403 Forbidden. Access to the request was denied. Check Cloudflare response and server network restrictions.";

    case 404:
      return "Groq model or endpoint was not found.";

    case 413:
      return "Image is too large for Groq.";

    case 429:
      return "Groq rate limit or quota exceeded.";

    case 500:
    case 502:
    case 503:
    case 504:
      return "Groq service is temporarily unavailable.";

    default:
      return `Image analysis service returned HTTP ${status ?? "unknown"}.`;
  }
}

function handleGroqError(error: unknown): never {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;

    const cfRay = error.response?.headers?.["cf-ray"];
    const cfMitigated =
      error.response?.headers?.["cf-mitigated"];

    const detail = getGroqErrorDetail(
      error.response?.data
    );

    console.error("GROQ AXIOS ERROR:", {
      status,
      statusText: error.response?.statusText,
      model: env.GROQ_MODEL,
      server: error.response?.headers?.server,
      cfRay,
      cfMitigated,
      detail,
      code: error.code,
    });

    throw new AppError(
      `${getGroqErrorMessage(status)} ${detail}`,
      502
    );
  }

  console.error("GROQ UNKNOWN ERROR:", error);

  throw new AppError(
    "Image analysis service could not be reached",
    502
  );
}

// ============================================
// Test Groq Connection
// ============================================

export async function testGroqConnection() {
  try {
    const response = await axios.get(
      groqModelsUrl,
      {
        headers: getGroqHeaders(),
        timeout: 15_000,

        // Return error responses instead of throwing.
        validateStatus: () => true,
      }
    );

    const models = Array.isArray(response.data?.data)
      ? response.data.data
      : [];

    const configuredModel = getModel();

    return {
      status: response.status,
      success: response.status >= 200 &&
        response.status < 300,

      model: configuredModel,

      modelAvailable: models.some(
        (item: { id?: string }) =>
          item.id === configuredModel
      ),

      server: response.headers["server"] ?? null,
      cfRay: response.headers["cf-ray"] ?? null,
      cfMitigated:
        response.headers["cf-mitigated"] ?? null,

      body: response.status >= 200 &&
        response.status < 300
        ? undefined
        : response.data,
    };

  } catch (error) {
    if (axios.isAxiosError(error)) {
      console.error("GROQ CONNECTION ERROR:", {
        message: error.message,
        code: error.code,
      });
    }

    throw new AppError(
      "Could not connect to Groq API",
      502
    );
  }
}

// ============================================
// Analyze Clothing Image
// ============================================

export async function analyzeClothingBuffer(
  buffer: Buffer,
  mimeType: string,
): Promise<ClothingAttributes> {

  // 1. Validate API configuration

  const apiKey = getApiKey();
  const model = getModel();

  // 2. Validate image

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError(
      "Invalid or empty image",
      400
    );
  }

  if (buffer.length > MAX_IMAGE_SIZE) {
    throw new AppError(
      "Image exceeds the maximum allowed size of 20MB",
      413
    );
  }

  if (!SUPPORTED_IMAGE_TYPES.includes(mimeType)) {
    throw new AppError(
      "Unsupported image format. Use JPEG, PNG or WEBP.",
      400
    );
  }

  // 3. Convert image to Base64

  const base64Image = buffer.toString("base64");

  const imageDataUrl =
    `data:${mimeType};base64,${base64Image}`;

  // 4. Prepare request

  const requestBody = {
    model,

    temperature: 0.2,

    max_completion_tokens: 1024,

    response_format: {
      type: "json_object" as const,
    },

    messages: [
      {
        role: "system" as const,

        content:
          "أنت مساعد خبير في تصنيف الأزياء. " +
          "حلل صورة اللباس وأرجع JSON فقط بالمفاتيح التالية: " +
          "category, gender, primary_color, secondary_colors, " +
          "pattern, style, keywords. " +
          "استخدم قيماً قصيرة تصف القطعة الرئيسية. " +
          "لا تضف أي نص خارج JSON. " +
          "إذا تعذر تحديد معلومة معينة أرجع قيمة فارغة مناسبة.",
      },

      {
        role: "user" as const,

        content: [
          {
            type: "text" as const,

            text:
              "استخرج خصائص القطعة الملبسية الرئيسية " +
              "في الصورة بدقة بصيغة JSON.",
          },

          {
            type: "image_url" as const,

            image_url: {
              url: imageDataUrl,
            },
          },
        ],
      },
    ],
  };

  // 5. Send request using Axios

  let responseData: unknown;

  try {
    const response = await axios.post(
      groqApiUrl,
      requestBody,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "LamsetFanwood/1.0",
        },

        timeout: REQUEST_TIMEOUT,

        // Keep Axios errors available for diagnostics.
        validateStatus: (status) =>
          status >= 200 && status < 300,

        maxBodyLength: 25 * 1024 * 1024,
        maxContentLength: 25 * 1024 * 1024,
      }
    );

    responseData = response.data;

  } catch (error) {
    handleGroqError(error);
  }

  // 6. Validate Groq response

  const parsedResponse =
    groqResponseSchema.safeParse(responseData);

  if (!parsedResponse.success) {
    console.error(
      "Invalid Groq response:",
      parsedResponse.error.issues
    );

    throw new AppError(
      "Image analysis service returned an invalid response",
      502
    );
  }

  const firstChoice = parsedResponse.data.choices[0];

  if (!firstChoice) {
    throw new AppError(
      "Image analysis service returned an empty response",
      502
    );
  }

  // 7. Parse model JSON content

  let modelContent: unknown;

  try {
    modelContent = JSON.parse(
      firstChoice.message.content
    );
  } catch {
    throw new AppError(
      "Image analysis service returned invalid JSON",
      502
    );
  }

  // 8. Validate clothing attributes

  const attributes =
    clothingAttributesSchema.safeParse(modelContent);

  if (!attributes.success) {
    console.error(
      "Invalid clothing attributes:",
      attributes.error.issues
    );

    throw new AppError(
      "Image analysis service returned invalid clothing attributes",
      502
    );
  }

  // 9. Return normalized attributes

  return attributes.data;
}
