import { z } from "zod";
import { env } from "../../config/env.js";
import { AppError } from "../auth/auth.service.js";
import type { ClothingAttributes } from "./product-visual-match.js";

const groqApiUrl = "https://api.groq.com/openai/v1/chat/completions";
const groqResponseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({ content: z.string() }),
  })).min(1),
});
const groqErrorResponseSchema = z.object({
  error: z.object({
    code: z.union([z.string(), z.number()]).optional(),
    message: z.string().optional(),
  }).optional(),
});
const clothingAttributesSchema = z.object({
  category: z.string().trim().max(80).default(""),
  gender: z.string().trim().max(40).default(""),
  primary_color: z.string().trim().max(40).default(""),
  secondary_colors: z.array(z.string().trim().min(1).max(40)).max(5).default([]),
  pattern: z.string().trim().max(60).default(""),
  style: z.string().trim().max(60).default(""),
  keywords: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
});

export async function testGroqConnection() {
  if (!env.GROQ_API_KEY) {
    throw new AppError("Image search is not configured", 503);
  }

  const response = await fetch("https://api.groq.com/openai/v1/models", {
    method: "GET",
    headers: {
      Authorization: `Bearer ${env.GROQ_API_KEY.trim()}`,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();

  return {
    status: response.status,
    server: response.headers.get("server"),
    cfRay: response.headers.get("cf-ray"),
    cfMitigated: response.headers.get("cf-mitigated"),
    body: body.slice(0, 1000),
  };
}

function getGroqErrorMessage(status: number): string {
  if (status === 401) {
    return "Groq HTTP 401: API key rejected; the running server is not using a valid active key";
  }
  if (status === 403) {
    return "Groq HTTP 403: this API key is not allowed to use the configured model";
  }
  if (status === 404) {
    return "Configured Groq model was not found";
  }
  if (status === 400) {
    return "Groq rejected the request; check that the configured model supports image input";
  }
  if (status === 429) {
    return "Groq quota or rate limit exceeded";
  }
  return `Image analysis service returned an error (HTTP ${status})`;
}

export async function analyzeClothingBuffer(
  buffer: Buffer,
  mimeType: string,
): Promise<ClothingAttributes> {
  if (!env.GROQ_API_KEY) {
    throw new AppError("Image search is not configured", 503);
  }

  let response: Response;
  try {
    response = await fetch(groqApiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        model: env.GROQ_MODEL,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "أنت مساعد خبير في تصنيف الأزياء. حلل صورة اللباس وأرجع JSON فقط بالمفاتيح التالية: category, gender, primary_color, secondary_colors, pattern, style, keywords. استخدم قيماً قصيرة تصف القطعة الرئيسية.",
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: "استخرج خصائص القطعة الملبسية الرئيسية في الصورة بدقة بصيغة JSON.",
              },
              {
                type: "image_url",
                image_url: {
                  url: `data:${mimeType};base64,${buffer.toString("base64")}`,
                },
              },
            ],
          },
        ],
      }),
    });
  } catch {
    throw new AppError("Image analysis service could not be reached", 502);
  }

  if (!response.ok) {
    let detail = "Groq error response could not be parsed";
    try {
      const errorResponse = groqErrorResponseSchema.safeParse(await response.json());
      if (errorResponse.success) {
        const code = errorResponse.data.error?.code;
        const message = errorResponse.data.error?.message;
        detail = [code != null ? `code ${code}` : "", message ?? ""]
          .filter(Boolean)
          .join(": ")
          .replace(/gsk_[A-Za-z0-9_-]+/gi, "[redacted]")
          .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
          .replace(/\s+/g, " ")
          .slice(0, 300);
      }
    } catch {
      detail = "Groq error response could not be read";
    }
    throw new AppError(`${getGroqErrorMessage(response.status)}: ${detail}`, 502);
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    throw new AppError("Image analysis service returned invalid JSON", 502);
  }

  const parsedResponse = groqResponseSchema.safeParse(responseBody);
  if (!parsedResponse.success) {
    throw new AppError("Image analysis service returned an invalid response", 502);
  }

  const firstChoice = parsedResponse.data.choices[0];
  if (!firstChoice) {
    throw new AppError("Image analysis service returned an invalid response", 502);
  }

  let modelContent: unknown;
  try {
    modelContent = JSON.parse(firstChoice.message.content);
  } catch {
    throw new AppError("Image analysis service returned invalid JSON", 502);
  }

  const attributes = clothingAttributesSchema.safeParse(modelContent);
  if (!attributes.success) {
    throw new AppError("Image analysis service returned invalid clothing attributes", 502);
  }

  return attributes.data;
}
