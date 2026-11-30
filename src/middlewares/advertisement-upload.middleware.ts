import type { RequestHandler } from "express";
import multer from "multer";

const maxImageSize = 4 * 1024 * 1024;
const allowedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxImageSize, files: 1, fields: 8, fieldSize: 64 * 1024 },
  fileFilter(_req, file, callback) {
    if (!allowedMimeTypes.has(file.mimetype)) {
      callback(new Error("Image must be a JPEG, PNG, or WebP file"));
      return;
    }
    callback(null, true);
  },
}).single("image");

function hasValidImageSignature(file: Express.Multer.File): boolean {
  const buffer = file.buffer;
  if (file.mimetype === "image/jpeg") {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (file.mimetype === "image/png") {
    return buffer.length >= 8
      && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  return buffer.length >= 12
    && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WEBP";
}

export const advertisementUploadMiddleware: RequestHandler = (req, res, next) => {
  upload(req, res, (error: unknown) => {
    if (error) {
      const isFileTooLarge = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE";
      const isTooManyFiles = error instanceof multer.MulterError && error.code === "LIMIT_FILE_COUNT";
      const status = isFileTooLarge ? 413 : 400;
      const detail = isFileTooLarge
        ? "Image must be 4 MiB or smaller."
        : isTooManyFiles
          ? "Upload exactly one image file using the image field."
        : error instanceof Error
          ? error.message
          : "Invalid multipart upload.";
      res.status(status).json({ detail });
      return;
    }

    if (req.file && !hasValidImageSignature(req.file)) {
      res.status(400).json({ detail: "Uploaded file content is not a valid JPEG, PNG, or WebP image." });
      return;
    }

    next();
  });
};
