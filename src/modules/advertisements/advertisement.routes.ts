import { Router } from "express";
import { env } from "../../config/env.js";
import { advertisementUploadMiddleware } from "../../middlewares/advertisement-upload.middleware.js";

const fields = [
  "category",
  "category_description",
  "gender",
  "product_name",
  "product_description",
  "brand_identity",
  "additional_instructions",
  "upscale",
] as const;

function getFieldValue(value: unknown, field: (typeof fields)[number]): string {
  if (typeof value === "string") return value;
  return field === "brand_identity" ? "{}" : field === "upscale" ? "false" : "";
}

export function createAdvertisementRouter(
  fetcher: typeof fetch = fetch,
  apiUrl = env.ADVERTISEMENT_API_URL,
  imagePublicUrl = env.IMAGE_API_PUBLIC_URL,
) {
  const router = Router();

  router.post("/generate", advertisementUploadMiddleware, async (req, res) => {
    if (!req.file) {
      res.status(400).json({ detail: "The image field is required." });
      return;
    }

    const category = getFieldValue(req.body.category, "category");
    if (!category.trim()) {
      res.status(400).json({ detail: "The category field is required." });
      return;
    }

    const form = new FormData();
    form.append(
      "image",
      new Blob([Uint8Array.from(req.file.buffer)], {
        type: req.file.mimetype,
      }),
      req.file.originalname,
    );
    for (const field of fields) {
      form.append(field, getFieldValue(req.body[field], field));
    }

    let upstream: Response;
    try {
      upstream = await fetcher(apiUrl, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: form,
        signal: AbortSignal.timeout(120_000),
        redirect: "error",
      });
    } catch (error) {
      console.error("Advertisement FastAPI request failed", {
        error: error instanceof Error ? error.name : "UnknownError",
      });
      res.status(502).json({ detail: "Advertisement service is unavailable." });
      return;
    }

    let payload: unknown;
    try {
      payload = await upstream.json();
    } catch (error) {
      console.error("Advertisement FastAPI returned an invalid JSON response", {
        status: upstream.status,
        error: error instanceof Error ? error.name : "UnknownError",
      });
      res.status(502).json({ detail: "Advertisement service returned an invalid response." });
      return;
    }

    if (!upstream.ok) {
      res.status(upstream.status).json(payload);
      return;
    }

    if (
      payload &&
      typeof payload === "object" &&
      "data" in payload &&
      payload.data &&
      typeof payload.data === "object" &&
      "advertisement_image" in payload.data &&
      typeof payload.data.advertisement_image === "string"
    ) {
      const imagePath = payload.data.advertisement_image;
      const data = payload.data as Record<string, unknown>;
      data.advertisement_image = new URL(
        imagePath,
        `${imagePublicUrl.replace(/\/+$/, "")}/`,
      ).toString();
    }

    res.status(upstream.status).json(payload);
  });

  return router;
}

export const advertisementRouter = createAdvertisementRouter();
