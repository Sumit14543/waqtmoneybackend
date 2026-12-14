import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  GENERATED_CACHE_DIR,
  LEGACY_UPLOADS_DIR,
  UPLOAD_STAGING_DIR,
  buildGcsObjectName,
  finalizeStagedUpload,
  finalizeStagedUploadsParallel,
  getGcsPrefix,
  handleUploadsRequest,
  isAllowedUploadMimeOrExtension,
  normalizeUploadRelativePath,
  pruneGeneratedCacheDir,
  setStorageClientForTests,
  validateStagedFileMagicBytes,
  writeTempGeneratedFile,
} from "./gcsStorage.service.js";
import { createAndCacheSanctionLetterPdf } from "./sanctionLetter.service.js";
import { drainRequestBody } from "../utils/drainRequest.js";
import { acquireLockFile, runMigration } from "../../scripts/migrateUploadsToGcs.js";

const createMockBucket = () => {
  const objects = new Map();
  const uploadCalls = [];
  let failNextUpload = false;

  const makeFile = (objectName) => ({
    name: objectName,
    async getMetadata() {
      const entry = objects.get(objectName);
      if (!entry) {
        const err = new Error("Not found");
        err.code = 404;
        throw err;
      }
      return [{
        name: objectName,
        size: String(entry.buffer.length),
        contentType: entry.contentType,
        md5Hash: entry.md5Hash,
        etag: `"${entry.md5Hash}"`,
      }];
    },
    createReadStream(opts = {}) {
      const entry = objects.get(objectName);
      const stream = new PassThrough();
      queueMicrotask(() => {
        if (!entry) {
          const err = new Error("Not found");
          err.code = 404;
          stream.destroy(err);
          return;
        }
        const start = opts?.start ?? 0;
        const end = opts?.end !== undefined ? opts.end + 1 : entry.buffer.length;
        stream.end(entry.buffer.subarray(start, end));
      });
      return stream;
    },
    async download() {
      const entry = objects.get(objectName);
      if (!entry) {
        const err = new Error("Not found");
        err.code = 404;
        throw err;
      }
      return [entry.buffer];
    },
  });

  return {
    name: "test-bucket",
    objects,
    uploadCalls,
    setFailNextUpload(val) {
      failNextUpload = val;
    },
    file: makeFile,
    async upload(localPath, options = {}) {
      uploadCalls.push({ localPath, options });
      if (failNextUpload) {
        failNextUpload = false;
        throw new Error("Simulated GCS outage");
      }
      const buffer = await fsp.readFile(localPath);
      const md5Hash = crypto.createHash("md5").update(buffer).digest("base64");
      const objectName = options.destination;
      objects.set(objectName, {
        buffer,
        md5Hash,
        contentType: options.metadata?.contentType || "application/octet-stream",
      });
      return [
        {
          name: objectName,
          metadata: {
            size: String(buffer.length),
            md5Hash,
          },
        },
        {
          size: String(buffer.length),
          md5Hash,
        },
      ];
    },
  };
};

const createMockRes = () => {
  const headers = {};
  let statusCode = 200;
  const chunks = [];
  let finished = false;
  const emitter = new EventEmitter();

  const res = new EventEmitter();
  res.headersSent = false;
  res.statusCode = 200;
  res.headers = headers;
  res.finished = false;
  res.setHeader = (name, value) => {
    headers[name.toLowerCase()] = value;
  };
  res.getHeader = (name) => headers[name.toLowerCase()];
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.headersSent = true;
    res.body = payload;
    res.finished = true;
    res.emit("finish");
    return res;
  };
  res.end = (data) => {
    if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    res.headersSent = true;
    res.finished = true;
    res.emit("finish");
    return res;
  };
  res.write = (chunk) => {
    res.headersSent = true;
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  res.destroy = () => {
    res.finished = true;
  };
  Object.defineProperty(res, "buffer", {
    get() {
      return Buffer.concat(chunks);
    },
  });

  return res;
};

const withEnv = async (overrides, fn) => {
  const previous = {};
  for (const [k, v] of Object.entries(overrides)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("GCS prefix isolation strictly blocks CRM prefix", async () => {
  await withEnv({ GCS_PREFIX: "waqtmoney-documents/uploads" }, () => {
    assert.throws(() => getGcsPrefix(), /isolated/i);
  });
  await withEnv({ GCS_PREFIX: "waqtmoney-website/uploads" }, () => {
    assert.equal(getGcsPrefix(), "waqtmoney-website/uploads");
    assert.equal(
      buildGcsObjectName("uploads/doc-1.pdf"),
      "waqtmoney-website/uploads/doc-1.pdf",
    );
  });
});

test("isAllowedUploadMimeOrExtension handles browser MIME quirks safely", () => {
  assert.equal(
    isAllowedUploadMimeOrExtension({ originalname: "slip.pdf", mimetype: "" }, "document"),
    true,
  );
  assert.equal(
    isAllowedUploadMimeOrExtension(
      { originalname: "slip.pdf", mimetype: "application/octet-stream" },
      "document",
    ),
    true,
  );
  assert.equal(
    isAllowedUploadMimeOrExtension(
      { originalname: "slip.pdf", mimetype: "application/x-pdf" },
      "document",
    ),
    true,
  );
  assert.equal(
    isAllowedUploadMimeOrExtension(
      { originalname: "selfie.jpg", mimetype: "image/pjpeg" },
      "document",
    ),
    true,
  );
  assert.equal(
    isAllowedUploadMimeOrExtension(
      { originalname: "payload.html", mimetype: "application/octet-stream" },
      "document",
    ),
    false,
  );
});

test("validateStagedFileMagicBytes accepts real PDF/JPEG/WEBM and rejects spoofed files", async () => {
  await fsp.mkdir(UPLOAD_STAGING_DIR, { recursive: true });
  const pdfPath = path.join(UPLOAD_STAGING_DIR, `test-${Date.now()}.pdf`);
  const fakePdfPath = path.join(UPLOAD_STAGING_DIR, `fake-${Date.now()}.pdf`);
  const webmPath = path.join(UPLOAD_STAGING_DIR, `test-${Date.now()}.webm`);

  await fsp.writeFile(pdfPath, Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF"));
  await fsp.writeFile(fakePdfPath, Buffer.from("<html><script>alert(1)</script></html>"));
  await fsp.writeFile(webmPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]));

  try {
    const pdfRes = await validateStagedFileMagicBytes(pdfPath, "document");
    assert.equal(pdfRes.mime, "application/pdf");

    const webmRes = await validateStagedFileMagicBytes(webmPath, "video");
    assert.equal(webmRes.mime, "video/webm");

    await assert.rejects(
      () => validateStagedFileMagicBytes(fakePdfPath, "document"),
      /Invalid file contents/,
    );
    assert.equal(fs.existsSync(fakePdfPath), false);
  } finally {
    await fsp.unlink(pdfPath).catch(() => null);
    await fsp.unlink(fakePdfPath).catch(() => null);
    await fsp.unlink(webmPath).catch(() => null);
  }
});

test("finalizeStagedUpload uses resumable:false <5MB, parallel uploads, and preserves file on failure", async () => {
  const mockBucket = createMockBucket();
  setStorageClientForTests({ bucket: () => mockBucket });

  await fsp.mkdir(UPLOAD_STAGING_DIR, { recursive: true });
  const jpg1 = path.join(UPLOAD_STAGING_DIR, `selfie-${Date.now()}.jpg`);
  const pdf1 = path.join(UPLOAD_STAGING_DIR, `slip-${Date.now()}.pdf`);
  const jpgFail = path.join(UPLOAD_STAGING_DIR, `fail-${Date.now()}.jpg`);

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n%%EOF");

  await fsp.writeFile(jpg1, jpegBytes);
  await fsp.writeFile(pdf1, pdfBytes);
  await fsp.writeFile(jpgFail, jpegBytes);

  let fallbackPathToClean = "";
  try {
    await withEnv(
      {
        ENABLE_GCS_SYNC: "true",
        GCS_BUCKET_NAME: "test-bucket",
        GCS_PREFIX: "waqtmoney-website/uploads",
      },
      async () => {
        const results = await finalizeStagedUploadsParallel(
          [
            { path: jpg1, filename: path.basename(jpg1), originalname: "selfie.jpg" },
            { path: pdf1, filename: path.basename(pdf1), originalname: "slip.pdf" },
          ],
          { kind: "document" },
        );

        assert.equal(results.length, 2);
        assert.equal(results[0].storage, "gcs");
        assert.equal(results[1].storage, "gcs");
        assert.equal(mockBucket.uploadCalls[0].options.resumable, false);
        assert.equal(mockBucket.uploadCalls[1].options.resumable, false);
        // Staged temp files unlinked only after confirmed GCS upload
        assert.equal(fs.existsSync(jpg1), false);
        assert.equal(fs.existsSync(pdf1), false);

        // Simulated GCS outage: must preserve file and keep local fallback working
        mockBucket.setFailNextUpload(true);
        const failFile = {
          path: jpgFail,
          filename: path.basename(jpgFail),
          originalname: "fail.jpg",
        };
        const fallbackResult = await finalizeStagedUpload(failFile, { kind: "document" });
        assert.equal(fallbackResult.storage, "local_fallback");
        assert.equal(fs.existsSync(fallbackResult.localPath), true);
        fallbackPathToClean = fallbackResult.localPath;
      },
    );
  } finally {
    setStorageClientForTests(null);
    await fsp.unlink(jpg1).catch(() => null);
    await fsp.unlink(pdf1).catch(() => null);
    await fsp.unlink(jpgFail).catch(() => null);
    if (fallbackPathToClean) await fsp.unlink(fallbackPathToClean).catch(() => null);
  }
});

test("handleUploadsRequest streams GCS first for GET/HEAD/Range, rejects traversal, and falls back to local", async () => {
  const mockBucket = createMockBucket();
  setStorageClientForTests({ bucket: () => mockBucket });

  const gcsKey = "waqtmoney-website/uploads/sample-video.webm";
  const videoBytes = Buffer.from("0123456789ABCDEF");
  mockBucket.objects.set(gcsKey, {
    buffer: videoBytes,
    md5Hash: crypto.createHash("md5").update(videoBytes).digest("base64"),
    contentType: "video/webm",
  });

  await fsp.mkdir(LEGACY_UPLOADS_DIR, { recursive: true });
  const legacyName = `legacy-${Date.now()}.txt`;
  const legacyPath = path.join(LEGACY_UPLOADS_DIR, legacyName);
  await fsp.writeFile(legacyPath, "legacy-content");

  try {
    await withEnv(
      {
        ENABLE_GCS_SYNC: "true",
        GCS_BUCKET_NAME: "test-bucket",
        GCS_PREFIX: "waqtmoney-website/uploads",
      },
      async () => {
        // Traversal rejected
        assert.equal(normalizeUploadRelativePath("../.env"), null);
        assert.equal(normalizeUploadRelativePath("%2e%2e/.env"), null);

        const traversalReq = Object.assign(new EventEmitter(), {
          method: "GET",
          path: "/..%2f.env",
          query: {},
          headers: {},
        });
        const traversalRes = createMockRes();
        await handleUploadsRequest(traversalReq, traversalRes);
        assert.equal(traversalRes.statusCode, 400);

        // HEAD from GCS
        const headReq = Object.assign(new EventEmitter(), {
          method: "HEAD",
          path: "/sample-video.webm",
          query: {},
          headers: {},
        });
        const headRes = createMockRes();
        await handleUploadsRequest(headReq, headRes);
        assert.equal(headRes.statusCode, 200);
        assert.equal(headRes.getHeader("content-type"), "video/webm");
        assert.equal(headRes.getHeader("content-length"), "16");
        assert.equal(headRes.buffer.length, 0);

        // Range GET from GCS
        const rangeReq = Object.assign(new EventEmitter(), {
          method: "GET",
          path: "/sample-video.webm",
          query: {},
          headers: { range: "bytes=0-3" },
        });
        const rangeRes = createMockRes();
        await new Promise((resolve) => {
          rangeRes.on("finish", resolve);
          handleUploadsRequest(rangeReq, rangeRes);
        });
        assert.equal(rangeRes.statusCode, 206);
        assert.equal(rangeRes.getHeader("content-range"), "bytes 0-3/16");
        assert.equal(rangeRes.buffer.toString("utf8"), "0123");

        // Legacy local fallback when missing in GCS
        const fallbackReq = Object.assign(new EventEmitter(), {
          method: "GET",
          path: `/${legacyName}`,
          query: { download: "1" },
          headers: {},
        });
        const fallbackRes = createMockRes();
        await new Promise((resolve) => {
          fallbackRes.on("finish", resolve);
          handleUploadsRequest(fallbackReq, fallbackRes);
        });
        assert.equal(fallbackRes.statusCode, 200);
        assert.match(String(fallbackRes.getHeader("content-disposition")), /^attachment;/);
        assert.equal(fallbackRes.buffer.toString("utf8"), "legacy-content");
      },
    );
  } finally {
    setStorageClientForTests(null);
    await fsp.unlink(legacyPath).catch(() => null);
  }
});

test("temp generated files cache in os.tmpdir(), sync to GCS, and prune by TTL", async () => {
  const mockBucket = createMockBucket();
  setStorageClientForTests({ bucket: () => mockBucket });

  let createdTempPath = "";
  try {
    await withEnv(
      {
        ENABLE_GCS_SYNC: "true",
        GCS_BUCKET_NAME: "test-bucket",
        GCS_PREFIX: "waqtmoney-website/uploads",
      },
      async () => {
        const result = await createAndCacheSanctionLetterPdf({
          application: {
            id: 42,
            application_id: "WAQTMN-PD-000042",
            full_name: "Test Borrower",
            loan_amount: 25000,
          },
        });
        createdTempPath = result.tempFilePath;
        assert.equal(createdTempPath.startsWith(GENERATED_CACHE_DIR), true);
        assert.equal(fs.existsSync(createdTempPath), true);
        assert.equal(
          mockBucket.objects.has("waqtmoney-website/uploads/sanction-letter-WAQTMN-PD-000042.pdf"),
          true,
        );

        // Force TTL expiry on temp file and prune
        const oldDate = new Date(Date.now() - 20 * 60 * 1000);
        await fsp.utimes(createdTempPath, oldDate, oldDate);
        await pruneGeneratedCacheDir({ force: true, ttlMs: 15 * 60 * 1000 });
        assert.equal(fs.existsSync(createdTempPath), false);

        // Also test writeTempGeneratedFile directly
        const extra = await writeTempGeneratedFile("gen-check.pdf", Buffer.from("%PDF-1.4\n%%EOF"));
        createdTempPath = extra.tempFilePath;
        assert.equal(fs.existsSync(createdTempPath), true);
      },
    );
  } finally {
    setStorageClientForTests(null);
    if (createdTempPath) await fsp.unlink(createdTempPath).catch(() => null);
  }
});

test("drainRequestBody drains unread multipart streams cleanly", async () => {
  const req = new PassThrough();
  req.headers = { "content-type": "multipart/form-data; boundary=---abc" };
  req.complete = false;

  const drainPromise = drainRequestBody(req, { maxBytes: 1024 * 1024, timeoutMs: 1000 });
  req.write(Buffer.from("part-1-data"));
  req.end(Buffer.from("part-2-data"));

  const result = await drainPromise;
  assert.equal(result.drained, true);
  assert.equal(result.bytesRead, 22);
  assert.equal(result.reason, "end");
});

test("migrateUploadsToGcs --backfill and --verify are idempotent, respect lockfile and brand/, and verify MD5", async () => {
  const mockBucket = createMockBucket();
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "waqtmoney-mig-test-"));
  const sourceDir = path.join(tempRoot, "uploads");
  const brandDir = path.join(sourceDir, "brand");
  const lockFile = path.join(tempRoot, "migration.lock");
  const summaryFile = path.join(tempRoot, "summary.json");

  await fsp.mkdir(brandDir, { recursive: true });
  await fsp.writeFile(path.join(brandDir, "logo.png"), "brand-asset");
  await fsp.writeFile(path.join(sourceDir, "doc-a.pdf"), "%PDF-1.4\ndoc-a");
  await fsp.writeFile(path.join(sourceDir, "doc-b.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  await fsp.writeFile(path.join(sourceDir, "100%_doc..final.pdf"), "%PDF-1.4\nspecial");

  try {
    // 1. Verify before backfill -> missing
    const verifyBefore = await runMigration({
      mode: "verify",
      sourceDir,
      lockFile,
      summaryFile,
      bucketOverride: mockBucket,
      prefixOverride: "waqtmoney-website/uploads",
      silent: true,
    });
    assert.equal(verifyBefore.complete, false);
    assert.equal(verifyBefore.totalFiles, 3); // brand/ excluded
    assert.equal(verifyBefore.missing, 3);
    assert.equal(verifyBefore.failed, 3);

    // 2. Backfill -> uploads all 3 including special-char filename, preserves local files
    const backfill1 = await runMigration({
      mode: "backfill",
      sourceDir,
      lockFile,
      summaryFile,
      bucketOverride: mockBucket,
      prefixOverride: "waqtmoney-website/uploads",
      silent: true,
    });
    assert.equal(backfill1.complete, true);
    assert.equal(backfill1.uploaded, 3);
    assert.equal(backfill1.failed, 0);
    assert.equal(mockBucket.objects.has("waqtmoney-website/uploads/brand/logo.png"), false);
    assert.equal(fs.existsSync(path.join(sourceDir, "doc-a.pdf")), true);

    // 3. Second backfill -> idempotent skip
    const backfill2 = await runMigration({
      mode: "backfill",
      sourceDir,
      lockFile,
      summaryFile,
      bucketOverride: mockBucket,
      prefixOverride: "waqtmoney-website/uploads",
      silent: true,
    });
    assert.equal(backfill2.uploaded, 0);
    assert.equal(backfill2.skippedAlreadySynced, 3);
    assert.equal(backfill2.complete, true);

    // 4. Verify after backfill -> complete: true, failed: 0
    const verifyAfter = await runMigration({
      mode: "verify",
      sourceDir,
      lockFile,
      summaryFile,
      bucketOverride: mockBucket,
      prefixOverride: "waqtmoney-website/uploads",
      silent: true,
    });
    assert.equal(verifyAfter.complete, true);
    assert.equal(verifyAfter.failed, 0);
    assert.equal(verifyAfter.verified, 3);

    // 5. Lockfile prevents concurrent execution
    const release = acquireLockFile(lockFile, { mode: "backfill" });
    try {
      assert.throws(() => acquireLockFile(lockFile), /lock already held/i);
    } finally {
      release();
    }
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => null);
  }
});
