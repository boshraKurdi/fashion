export function normalizeMultipartFields(body: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...body };

  for (const key of ["price", "salePrice", "sortOrder"]) {
    if (typeof normalized[key] === "string" && normalized[key].trim()) {
      normalized[key] = Number(normalized[key]);
    }
  }

  if (typeof normalized.isPrimary === "string") {
    normalized.isPrimary = normalized.isPrimary === "true";
  }

  if (normalized.imageMetadata && Array.isArray(normalized.imageMetadata)) {
    normalized.imageMetadata = normalized.imageMetadata.map((item) => {
      if (!item || typeof item !== "object") return item;
      const metadata = { ...(item as Record<string, unknown>) };
      if (typeof metadata.isPrimary === "string") metadata.isPrimary = metadata.isPrimary === "true";
      if (typeof metadata.sortOrder === "string" && metadata.sortOrder.trim()) metadata.sortOrder = Number(metadata.sortOrder);
      return metadata;
    });
  }

  return normalized;
}
