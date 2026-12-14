import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { Storage } from "@google-cloud/storage";
import logger from "../utils/logger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const LEGACY_UPLOADS_DIR = path.resolve(__dirname, "../../uploads");
export const UPLOAD_STAGING_DIR = path.join(os.tmpdir(), "payday-site-upload-staging");
export const GENERATED_CACHE_DIR = path.join(os.tmpdir(), "payday-site-generated-cache");
export const DEFAULT_GCS_BUCKET_NAME = "waqt-finance-loan-documents-prod";
export const DEFAULT_GCS_PREFIX = "waqtmoney-website/uploads";
export const NON_RESUMABLE_THRESHOLD_BYTES = 5 * 1024 * 1024;
export const DEFAULT_TEMP_CACHE_TTL_MS = 15 * 60 * 1000;

const FORBIDDEN_CRM_PREFIX = "waqtmoney-documents";

const MIME_BY_EXTENSION = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

const ALLOWED_EXTENSIONS_BY_KIND = {
  document: new Set([".pdf", ".jpg", ".jpeg", ".png", ".webp"]),
  image: new Set([".jpg", ".jpeg", ".png", ".webp"]),
  video: new Set([".mp4", ".mpeg", ".mpg", ".mov", ".webm"]),
};

const ALLOWED_MIMES_BY_KIND = {
  document: new Set([
    "application/pdf",
    "application/x-pdf",
    "image/jpeg",
    "image/pjpeg",
    "image/png",
    "image/webp",
  ]),
  image: new Set(["image/jpeg", "image/pjpeg", "image/png", "image/webp"]),
  video: new Set(["video/mp4", "video/mpeg", "video/quicktime", "video/webm"]),
};

const GENERIC_BROWSER_MIMES = new Set(["", "application/octet-stream", "binary/octet-stream"]);

let customStorageClient = null;
let cachedStorageClient = null;
let cachedStorageKey = "";
let lastCachePruneAt = 0;

export const setStorageClientForTests = (client) => {
  customStorageClient = client || null;
};

export const resetStorageClientCache = () => {
  cachedStorageClient = null;
  cachedStorageKey = "";
};

export const getGcsBucketName = () =>
  String(process.env.GCS_BUCKET_NAME || "").trim();

export const getGcsPrefix = () => {
  const raw = String(process.env.GCS_PREFIX || DEFAULT_GCS_PREFIX)
    .trim()
    .replace(/^\/+|\/+$/g, "");

  if (
    !raw ||
    raw === FORBIDDEN_CRM_PREFIX ||
    raw.startsWith(`${FORBIDDEN_CRM_PREFIX}/`)
  ) {
    throw new Error(
      `Refusing unsafe GCS_PREFIX "${raw}". Website uploads must remain strictly isolated from CRM prefix.`,
    );
  }

  return raw;
};

export const isGcsSyncEnabled = () =>
  String(process.env.ENABLE_GCS_SYNC || "").trim().toLowerCase() === "true" &&
  Boolean(getGcsBucketName());

export const ensureDirSync = (dirPath) => {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
};

export const getMulterUploadDestination = () =>
  isGcsSyncEnabled()
    ? ensureDirSync(UPLOAD_STAGING_DIR)
    : ensureDirSync(LEGACY_UPLOADS_DIR);

export const getTempCacheTtlMs = () => {
  const parsed = Number.parseInt(
    String(process.env.GCS_TEMP_CACHE_TTL_MS || DEFAULT_TEMP_CACHE_TTL_MS),
    10,
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TEMP_CACHE_TTL_MS;
};

const resolveGcsCredentialsOptions = () => {
  const inlineJson = String(process.env.GCS_CREDENTIALS_JSON || "").trim();
  const keyFilename = String(
    process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GCS_KEY_FILE || "",
  ).trim();
  const projectId = String(process.env.GCS_PROJECT_ID || "").trim();

  if (inlineJson) {
    const decoded = inlineJson.startsWith("{")
      ? inlineJson
      : Buffer.from(inlineJson, "base64").toString("utf8");
    const credentials = JSON.parse(decoded);
    return {
      cacheKey: `json:${credentials.client_email || "inline"}:${projectId}`,
      options: {
        ...(projectId ? { projectId } : {}),
        credentials,
      },
    };
  }

  if (keyFilename) {
    return {
      cacheKey: `file:${keyFilename}:${projectId}`,
      options: {
        ...(projectId ? { projectId } : {}),
        keyFilename,
      },
    };
  }

  return {
    cacheKey: `adc:${projectId}`,
    options: projectId ? { projectId } : {},
  };
};

export const getStorageClient = () => {
  if (customStorageClient) return customStorageClient;

  const { cacheKey, options } = resolveGcsCredentialsOptions();
  if (!cachedStorageClient || cachedStorageKey !== cacheKey) {
    cachedStorageClient = new Storage(options);
    cachedStorageKey = cacheKey;
  }

  return cachedStorageClient;
};

export const getGcsBucket = () => {
  const bucketName = getGcsBucketName();
  if (!bucketName) {
    throw new Error("GCS_BUCKET_NAME is not configured");
  }
  return getStorageClient().bucket(bucketName);
};

export const createUploadError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

export const isAllowedUploadMimeOrExtension = (file, kind = "document") => {
  const allowedExtensions = ALLOWED_EXTENSIONS_BY_KIND[kind] || ALLOWED_EXTENSIONS_BY_KIND.document;
  const allowedMimes = ALLOWED_MIMES_BY_KIND[kind] || ALLOWED_MIMES_BY_KIND.document;
  const ext = path.extname(String(file?.originalname || "")).toLowerCase();
  const mime = String(file?.mimetype || "").trim().toLowerCase();

  if (allowedMimes.has(mime)) {
    return true;
  }

  if (GENERIC_BROWSER_MIMES.has(mime) && allowedExtensions.has(ext)) {
    return true;
  }

  return false;
};

export const detectMagicFileType = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }

  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    return { mime: "application/pdf", ext: ".pdf", category: "document" };
  }

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg", category: "image" };
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mime: "image/png", ext: ".png", category: "image" };
  }

  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mime: "image/webp", ext: ".webp", category: "image" };
  }

  if (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return { mime: "video/webm", ext: ".webm", category: "video" };
  }

  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand === "qt  ") {
      return { mime: "video/quicktime", ext: ".mov", category: "video" };
    }
    return { mime: "video/mp4", ext: ".mp4", category: "video" };
  }

  if (
    (buffer[0] === 0x00 &&
      buffer[1] === 0x00 &&
      buffer[2] === 0x01 &&
      (buffer[3] === 0xba || buffer[3] === 0xb3)) ||
    (buffer[0] === 0x47 && buffer.length >= 189 && buffer[188] === 0x47)
  ) {
    return { mime: "video/mpeg", ext: ".mpeg", category: "video" };
  }

  return null;
};

export const readFileHeader = async (filePath, length = 256) => {
  const handle = await fsp.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

export const validateStagedFileMagicBytes = async (filePath, kind = "document") => {
  const stats = await fsp.stat(filePath);
  if (!stats.size) {
    await fsp.unlink(filePath).catch(() => null);
    throw createUploadError("Uploaded file is empty", 400);
  }

  const header = await readFileHeader(filePath, 256);
  const detected = detectMagicFileType(header);
  const allowedMimes = ALLOWED_MIMES_BY_KIND[kind] || ALLOWED_MIMES_BY_KIND.document;

  if (!detected || !allowedMimes.has(detected.mime)) {
    await fsp.unlink(filePath).catch(() => null);
    const messageByKind = {
      document: "Invalid file contents. Only real PDF, JPG, PNG, or WEBP documents are allowed",
      image: "Invalid image contents. Only real JPG, PNG, or WEBP images are allowed",
      video: "Invalid video contents. Only real MP4, MPEG, MOV, or WEBM videos are allowed",
    };
    throw createUploadError(messageByKind[kind] || messageByKind.document, 400);
  }

  return {
    ...detected,
    size: stats.size,
  };
};

export const normalizeUploadRelativePath = (rawPath, { decodeUri = true } = {}) => {
  const text = String(rawPath || "").trim();
  if (!text || text.includes("\0")) return null;

  let decoded = text;
  if (decodeUri) {
    try {
      decoded = decodeURIComponent(text.replace(/%(?![0-9a-fA-F]{2})/g, "%25"));
    } catch {
      return null;
    }
  }

  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) {
    return null;
  }

  const withoutLeadingSlashes = decoded.replace(/^\/+/, "");
  const withoutUploadsPrefix = withoutLeadingSlashes.replace(/^uploads\/+/i, "");
  const segments = withoutUploadsPrefix.split("/").filter((segment) => segment.length > 0);

  if (segments.length === 0) return null;

  for (const segment of segments) {
    if (segment === "." || segment === ".." || segment.startsWith(".")) {
      return null;
    }
  }

  return segments.join("/");
};

export const buildGcsObjectName = (relativePath, { decodeUri = true } = {}) => {
  const safeRelative = normalizeUploadRelativePath(relativePath, { decodeUri });
  if (!safeRelative) {
    throw createUploadError("Invalid upload path", 400);
  }
  const prefix = getGcsPrefix();
  return `${prefix}/${safeRelative}`;
};

export const getMimeTypeForFilename = (filename, fallback = "application/octet-stream") => {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return MIME_BY_EXTENSION[ext] || fallback;
};

const moveFileSafe = async (sourcePath, targetPath) => {
  if (path.resolve(sourcePath) === path.resolve(targetPath)) {
    return targetPath;
  }

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });

  try {
    await fsp.rename(sourcePath, targetPath);
    return targetPath;
  } catch (err) {
    if (err?.code !== "EXDEV") {
      throw err;
    }
    await fsp.copyFile(sourcePath, targetPath);
    await fsp.unlink(sourcePath).catch(() => null);
    return targetPath;
  }
};

export const computeFileMd5Base64 = (filePath) =>
  new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("base64")));
    stream.on("error", reject);
  });

export const uploadToGCS = async (
  filePath,
  {
    relativePath,
    decodeUri = false,
    contentType,
    size,
    metadata = {},
  } = {},
) => {
  const bucket = getGcsBucket();
  const objectName = buildGcsObjectName(relativePath || path.basename(filePath), { decodeUri });
  const stats = size !== undefined ? { size } : await fsp.stat(filePath);
  const resolvedContentType = contentType || getMimeTypeForFilename(objectName);
  const resumable = stats.size >= NON_RESUMABLE_THRESHOLD_BYTES;

  const [uploadedFile, apiResponse] = await bucket.upload(filePath, {
    destination: objectName,
    resumable,
    validation: "md5",
    metadata: {
      contentType: resolvedContentType,
      metadata: {
        sourceSystem: "waqtmoney-website",
        ...metadata,
      },
    },
  });

  if (!uploadedFile || (uploadedFile.name && uploadedFile.name !== objectName)) {
    throw new Error(`GCS upload did not return a confirmed object for ${objectName}`);
  }

  return {
    confirmed: true,
    bucket: bucket.name,
    objectName,
    gcsUri: `gs://${bucket.name}/${objectName}`,
    size: Number(apiResponse?.size || stats.size || 0),
    md5Hash: apiResponse?.md5Hash || uploadedFile.metadata?.md5Hash || "",
    contentType: resolvedContentType,
    resumable,
  };
};

/**
 * Validates magic bytes on a staged Multer file, uploads to GCS when enabled,
 * and unlinks the staged file ONLY after uploadToGCS resolves with confirmation.
 * Falls back to local uploads/ on disabled or transient failure without losing data.
 */
export const finalizeStagedUpload = async (file, { kind = "document" } = {}) => {
  if (!file || !file.path) {
    throw createUploadError("Uploaded file is missing", 400);
  }

  const detected = await validateStagedFileMagicBytes(file.path, kind);
  const filename = file.filename || path.basename(file.path);
  const relativePath = `uploads/${filename}`;
  const publicUrl = `/uploads/${filename}`;

  if (!isGcsSyncEnabled()) {
    const localTarget = path.join(LEGACY_UPLOADS_DIR, filename);
    await moveFileSafe(file.path, localTarget);
    file.path = localTarget;
    file.detectedMime = detected.mime;
    return {
      storage: "local",
      filename,
      relativePath,
      publicUrl,
      localPath: localTarget,
      contentType: detected.mime,
      size: detected.size,
    };
  }

  try {
    const gcsResult = await uploadToGCS(file.path, {
      relativePath: filename,
      contentType: detected.mime,
      size: detected.size,
      metadata: {
        originalName: String(file.originalname || filename).slice(0, 180),
        uploadKind: kind,
      },
    });

    if (gcsResult?.confirmed) {
      await fsp.unlink(file.path).catch((unlinkErr) => {
        logger.warn("Failed to unlink staged temp file after GCS upload:", {
          file: filename,
          message: unlinkErr?.message,
        });
      });

      file.gcs = gcsResult;
      file.detectedMime = detected.mime;

      return {
        storage: "gcs",
        filename,
        relativePath,
        publicUrl,
        gcs: gcsResult,
        contentType: detected.mime,
        size: detected.size,
      };
    }

    throw new Error("GCS upload returned unconfirmed result");
  } catch (err) {
    logger.error("GCS upload failed; preserving file in local fallback:", {
      filename,
      message: err?.message,
    });

    let preservedPath = file.path;
    try {
      const localTarget = path.join(LEGACY_UPLOADS_DIR, filename);
      preservedPath = await moveFileSafe(file.path, localTarget);
      file.path = preservedPath;
    } catch (moveErr) {
      logger.warn("Could not move failed GCS upload to uploads/; keeping in staging:", {
        filename,
        message: moveErr?.message,
      });
    }

    file.detectedMime = detected.mime;
    return {
      storage: "local_fallback",
      filename,
      relativePath,
      publicUrl,
      localPath: preservedPath,
      contentType: detected.mime,
      size: detected.size,
      gcsError: err?.message || "GCS upload failed",
    };
  }
};

export const finalizeStagedUploadsParallel = async (files = [], { kind = "document" } = {}) => {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  if (list.length === 0) return [];
  return Promise.all(list.map((file) => finalizeStagedUpload(file, { kind })));
};

export const pruneGeneratedCacheDir = async ({ force = false, ttlMs = getTempCacheTtlMs() } = {}) => {
  const now = Date.now();
  if (!force && now - lastCachePruneAt < 60 * 1000) {
    return { pruned: 0, skipped: true };
  }
  lastCachePruneAt = now;

  let entries;
  try {
    entries = await fsp.readdir(GENERATED_CACHE_DIR, { withFileTypes: true });
  } catch {
    return { pruned: 0, skipped: false };
  }

  let pruned = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const entryPath = path.join(GENERATED_CACHE_DIR, entry.name);
    try {
      const stats = await fsp.stat(entryPath);
      if (now - stats.mtimeMs >= ttlMs) {
        await fsp.unlink(entryPath);
        pruned += 1;
      }
    } catch {
      // Ignore files deleted concurrently
    }
  }

  return { pruned, skipped: false };
};

export const writeTempGeneratedFile = async (
  filename,
  buffer,
  { contentType, syncToGcs = true, ttlMs = getTempCacheTtlMs() } = {},
) => {
  const safeRel = normalizeUploadRelativePath(filename);
  if (!safeRel) {
    throw createUploadError("Invalid generated filename", 400);
  }

  await fsp.mkdir(GENERATED_CACHE_DIR, { recursive: true });
  await pruneGeneratedCacheDir({ ttlMs }).catch(() => null);

  const flatName = safeRel.replace(/\//g, "_");
  const tempFilePath = path.join(GENERATED_CACHE_DIR, `${Date.now()}-${crypto.randomUUID()}-${flatName}`);
  await fsp.writeFile(tempFilePath, buffer);

  const resolvedContentType = contentType || getMimeTypeForFilename(safeRel);
  let gcs = null;

  if (syncToGcs && isGcsSyncEnabled()) {
    try {
      gcs = await uploadToGCS(tempFilePath, {
        relativePath: safeRel,
        contentType: resolvedContentType,
        size: buffer.length,
        metadata: { generated: "true" },
      });
    } catch (err) {
      logger.error("Generated file GCS sync failed; temp cache preserved:", {
        filename: safeRel,
        message: err?.message,
      });
    }
  }

  return {
    tempFilePath,
    relativePath: `uploads/${safeRel}`,
    publicUrl: `/uploads/${safeRel}`,
    contentType: resolvedContentType,
    size: buffer.length,
    gcs,
  };
};

const parseByteRange = (rangeHeader, totalSize) => {
  if (!rangeHeader || !Number.isFinite(totalSize) || totalSize <= 0) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match) return { invalid: true };

  const [, startStr, endStr] = match;
  let start = startStr === "" ? undefined : Number.parseInt(startStr, 10);
  let end = endStr === "" ? undefined : Number.parseInt(endStr, 10);

  if (start === undefined && end === undefined) return { invalid: true };

  if (start === undefined) {
    const suffixLength = end;
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    if (end === undefined || end >= totalSize) {
      end = totalSize - 1;
    }
  }

  if (start < 0 || end < start || start >= totalSize) {
    return { invalid: true };
  }

  return { start, end };
};

const buildDownloadDisposition = (req, filename) => {
  const baseName = path.basename(filename).replace(/["\r\n]/g, "_");
  const isAttachment = req.query?.download === "1" || req.query?.download === "true";
  return `${isAttachment ? "attachment" : "inline"}; filename="${baseName}"`;
};

const resolveLocalFallbackFile = async (safeRelativePath) => {
  const candidates = [LEGACY_UPLOADS_DIR, UPLOAD_STAGING_DIR, GENERATED_CACHE_DIR];

  for (const baseDir of candidates) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, safeRelativePath);
    if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
      continue;
    }
    try {
      const stats = await fsp.stat(resolvedTarget);
      if (stats.isFile()) {
        return { filePath: resolvedTarget, stats };
      }
    } catch {
      // Try next location
    }
  }

  return null;
};

const sendStreamResponse = ({ req, res, totalSize, contentType, etag, filename, createStream }) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Disposition", buildDownloadDisposition(req, filename));
  if (etag) {
    res.setHeader("ETag", etag);
  }

  if (req.method === "HEAD") {
    if (Number.isFinite(totalSize) && totalSize >= 0) {
      res.setHeader("Content-Length", String(totalSize));
    }
    return res.status(200).end();
  }

  const parsedRange = parseByteRange(req.headers?.range, totalSize);
  if (parsedRange?.invalid) {
    res.setHeader("Content-Range", `bytes */${totalSize}`);
    return res.status(416).end();
  }

  let streamOptions;
  if (parsedRange) {
    const chunkSize = parsedRange.end - parsedRange.start + 1;
    res.status(206);
    res.setHeader("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`);
    res.setHeader("Content-Length", String(chunkSize));
    streamOptions = { start: parsedRange.start, end: parsedRange.end };
  } else {
    res.status(200);
    if (Number.isFinite(totalSize) && totalSize >= 0) {
      res.setHeader("Content-Length", String(totalSize));
    }
  }

  const readStream = createStream(streamOptions);
  let cleanedUp = false;
  const cleanupStream = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (typeof readStream.destroy === "function") {
      readStream.destroy();
    }
  };

  req.on("close", cleanupStream);
  res.on("finish", () => {
    req.removeListener("close", cleanupStream);
  });

  readStream.on("error", (streamErr) => {
    logger.error("Upload stream error:", {
      filename,
      message: streamErr?.message,
    });
    req.removeListener("close", cleanupStream);
    if (!res.headersSent) {
      res.status(streamErr?.code === 404 ? 404 : 502).json({
        success: false,
        message: streamErr?.code === 404 ? "File not found" : "Error streaming file",
      });
      return;
    }
    res.destroy();
  });

  readStream.pipe(res);
  return undefined;
};

export const handleUploadsRequest = async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).json({ success: false, message: "Method not allowed" });
  }

  const safeRelative = normalizeUploadRelativePath(req.path || req.params?.[0] || "");
  if (!safeRelative) {
    return res.status(400).json({ success: false, message: "Invalid file path" });
  }

  if (isGcsSyncEnabled()) {
    try {
      const bucket = getGcsBucket();
      const objectName = buildGcsObjectName(safeRelative);
      const file = bucket.file(objectName);
      const [metadata] = await file.getMetadata();

      const totalSize = Number.parseInt(String(metadata?.size || "0"), 10);
      const contentType = metadata?.contentType || getMimeTypeForFilename(safeRelative);

      return sendStreamResponse({
        req,
        res,
        totalSize: Number.isFinite(totalSize) ? totalSize : undefined,
        contentType,
        etag: metadata?.etag,
        filename: safeRelative,
        createStream: (opts) => file.createReadStream(opts),
      });
    } catch (gcsErr) {
      if (gcsErr?.code !== 404) {
        logger.warn("GCS fetch failed; checking local fallback:", {
          path: safeRelative,
          code: gcsErr?.code,
          message: gcsErr?.message,
        });
      }
    }
  }

  const localMatch = await resolveLocalFallbackFile(safeRelative);
  if (localMatch) {
    return sendStreamResponse({
      req,
      res,
      totalSize: localMatch.stats.size,
      contentType: getMimeTypeForFilename(safeRelative),
      etag: `"${localMatch.stats.size}-${Math.trunc(localMatch.stats.mtimeMs)}"`,
      filename: safeRelative,
      createStream: (opts) => fs.createReadStream(localMatch.filePath, opts),
    });
  }

  return res.status(404).json({ success: false, message: "File not found" });
};

export const fetchUploadBufferFromGCSOrLocal = async (rawPath) => {
  const safeRelative = normalizeUploadRelativePath(rawPath);
  if (!safeRelative) {
    throw createUploadError("Invalid upload path", 400);
  }

  if (isGcsSyncEnabled()) {
    try {
      const bucket = getGcsBucket();
      const file = bucket.file(buildGcsObjectName(safeRelative));
      const [buffer] = await file.download();
      const [metadata] = await file.getMetadata().catch(() => [{}]);
      return {
        buffer,
        contentType: metadata?.contentType || getMimeTypeForFilename(safeRelative),
        source: "gcs",
      };
    } catch (gcsErr) {
      if (gcsErr?.code !== 404) {
        logger.warn("GCS buffer download failed; checking local fallback:", {
          path: safeRelative,
          message: gcsErr?.message,
        });
      }
    }
  }

  const localMatch = await resolveLocalFallbackFile(safeRelative);
  if (localMatch) {
    const buffer = await fsp.readFile(localMatch.filePath);
    return {
      buffer,
      contentType: getMimeTypeForFilename(safeRelative),
      source: "local",
    };
  }

  return null;
};

export const getCleanupCommandSuggestion = () => {
  const uploadsPath = "/home/waqtmoney/public_html/backend/uploads";
  return `find ${uploadsPath} -mindepth 1 -maxdepth 1 ! -name 'brand' ! -name 'static' -exec rm -rf {} +`;
};
