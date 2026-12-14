import "../src/configs/env.js";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import {
  LEGACY_UPLOADS_DIR,
  NON_RESUMABLE_THRESHOLD_BYTES,
  buildGcsObjectName,
  computeFileMd5Base64,
  getGcsBucket,
  getGcsBucketName,
  getGcsPrefix,
} from "../src/services/gcsStorage.service.js";

const DEFAULT_LOCK_FILE = path.join(os.tmpdir(), "waqtmoney-gcs-migration.lock");
const DEFAULT_SUMMARY_FILE = path.join(os.tmpdir(), "waqtmoney-gcs-migration-summary.json");
const DEFAULT_EXCLUDED_TOP_DIRS = new Set(["brand", "static"]);

const isProcessAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

export const acquireLockFile = (lockPath = DEFAULT_LOCK_FILE, meta = {}) => {
  const tryCreate = () => {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          ...meta,
        }),
        "utf8",
      );
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    } catch {
      existing = null;
    }

    if (existing?.pid && isProcessAlive(Number(existing.pid))) {
      throw new Error(
        `Migration lock already held by active PID ${existing.pid} (${lockPath})`,
      );
    }

    fs.unlinkSync(lockPath);
    tryCreate();
  }

  return () => {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (current?.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore missing lockfile during cleanup
      }
    }
  };
};

async function* walkFiles(rootDir, { excludeTopDirs = DEFAULT_EXCLUDED_TOP_DIRS } = {}) {
  const walk = async function* (currentDir, relPrefix = "") {
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!relPrefix && excludeTopDirs.has(entry.name.toLowerCase())) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        yield* walk(fullPath, relPath);
      } else if (entry.isFile()) {
        yield { fullPath, relativePath: relPath };
      }
    }
  };

  yield* walk(rootDir);
}

const writeSummaryAtomic = async (summaryFile, summary) => {
  if (!summaryFile) return;
  await fsp.mkdir(path.dirname(summaryFile), { recursive: true });
  const tempPath = `${summaryFile}.${process.pid}.tmp`;
  await fsp.writeFile(tempPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  await fsp.rename(tempPath, summaryFile);
};

const getRemoteMetadataSafe = async (file) => {
  try {
    const [metadata] = await file.getMetadata();
    return metadata;
  } catch (err) {
    if (err?.code === 404) return null;
    throw err;
  }
};

const remoteMatchesLocal = (metadata, localSize, localMd5) => {
  if (!metadata) return false;
  const remoteSize = Number.parseInt(String(metadata.size || "-1"), 10);
  if (remoteSize !== localSize) return false;
  if (metadata.md5Hash && localMd5 && metadata.md5Hash !== localMd5) {
    return false;
  }
  return Boolean(metadata.md5Hash);
};

export const runMigration = async ({
  mode = "verify",
  sourceDir = LEGACY_UPLOADS_DIR,
  concurrency = 6,
  dryRun = false,
  excludeDirs = [...DEFAULT_EXCLUDED_TOP_DIRS],
  summaryFile = DEFAULT_SUMMARY_FILE,
  lockFile = DEFAULT_LOCK_FILE,
  bucketOverride = null,
  prefixOverride = null,
  silent = false,
} = {}) => {
  if (!["backfill", "verify"].includes(mode)) {
    throw new Error(`Unsupported mode "${mode}". Use --backfill or --verify.`);
  }

  const bucket = bucketOverride || getGcsBucket();
  const bucketName = bucket?.name || getGcsBucketName();
  const prefix = prefixOverride || getGcsPrefix();

  if (!bucketName) {
    throw new Error("GCS_BUCKET_NAME must be configured.");
  }

  const excludeTopDirs = new Set(excludeDirs.map((d) => String(d).trim().toLowerCase()).filter(Boolean));
  const releaseLock = acquireLockFile(lockFile, { mode, sourceDir, prefix });
  const startedAt = new Date().toISOString();

  const summary = {
    mode,
    dryRun,
    bucket: bucketName,
    prefix,
    sourceDir,
    startedAt,
    finishedAt: null,
    complete: false,
    totalFiles: 0,
    totalBytes: 0,
    uploaded: 0,
    skippedAlreadySynced: 0,
    verified: 0,
    missing: 0,
    mismatched: 0,
    failed: 0,
    errors: [],
  };

  const log = (...args) => {
    if (!silent) console.log(...args);
  };

  try {
    const files = [];
    for await (const item of walkFiles(sourceDir, { excludeTopDirs })) {
      files.push(item);
    }

    summary.totalFiles = files.length;
    let cursor = 0;
    let lastProgressAt = Date.now();

    const processOne = async ({ fullPath, relativePath }) => {
      let objectName = "";

      try {
        objectName = prefixOverride
          ? `${prefix.replace(/^\/+|\/+$/g, "")}/${relativePath}`
          : buildGcsObjectName(relativePath, { decodeUri: false });
        const stats = await fsp.stat(fullPath);
        summary.totalBytes += stats.size;
        const localMd5 = await computeFileMd5Base64(fullPath);
        const gcsFile = bucket.file(objectName);
        const existingMeta = await getRemoteMetadataSafe(gcsFile);

        if (mode === "verify") {
          if (!existingMeta) {
            summary.missing += 1;
            summary.failed += 1;
            if (summary.errors.length < 100) {
              summary.errors.push({ file: relativePath, objectName, reason: "missing_in_gcs" });
            }
            return;
          }

          if (!remoteMatchesLocal(existingMeta, stats.size, localMd5)) {
            summary.mismatched += 1;
            summary.failed += 1;
            if (summary.errors.length < 100) {
              summary.errors.push({
                file: relativePath,
                objectName,
                reason: "checksum_or_size_mismatch",
                localSize: stats.size,
                remoteSize: Number(existingMeta.size || 0),
                localMd5,
                remoteMd5: existingMeta.md5Hash || "",
              });
            }
            return;
          }

          summary.verified += 1;
          return;
        }

        // mode === "backfill"
        if (remoteMatchesLocal(existingMeta, stats.size, localMd5)) {
          summary.skippedAlreadySynced += 1;
          summary.verified += 1;
          return;
        }

        if (dryRun) {
          summary.uploaded += 1;
          return;
        }

        const resumable = stats.size >= NON_RESUMABLE_THRESHOLD_BYTES;
        const [uploadedFile, apiResponse] = await bucket.upload(fullPath, {
          destination: objectName,
          resumable,
          validation: "md5",
          metadata: {
            metadata: {
              sourceSystem: "waqtmoney-website",
              migratedFrom: "local_uploads_backfill",
            },
          },
        });

        const uploadedMeta = apiResponse || uploadedFile?.metadata || (await getRemoteMetadataSafe(gcsFile));
        if (!remoteMatchesLocal(uploadedMeta, stats.size, localMd5)) {
          throw new Error(`Post-upload MD5/size verification failed for ${objectName}`);
        }

        summary.uploaded += 1;
        summary.verified += 1;
      } catch (err) {
        summary.failed += 1;
        if (summary.errors.length < 100) {
          summary.errors.push({
            file: relativePath,
            objectName,
            reason: err?.message || "unknown_error",
          });
        }
      }
    };

    const workerCount = Math.max(1, Math.min(concurrency, files.length || 1));
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= files.length) break;

        await processOne(files[index]);

        const processed = summary.verified + summary.failed + (dryRun ? summary.uploaded : 0);
        if (Date.now() - lastProgressAt >= 5000 || processed === files.length) {
          lastProgressAt = Date.now();
          await writeSummaryAtomic(summaryFile, summary).catch(() => null);
          log(
            `[gcs:${mode}] processed=${Math.min(processed, files.length)}/${files.length} uploaded=${summary.uploaded} skipped=${summary.skippedAlreadySynced} verified=${summary.verified} failed=${summary.failed}`,
          );
        }
      }
    });

    await Promise.all(workers);

    summary.finishedAt = new Date().toISOString();
    summary.complete =
      summary.failed === 0 &&
      summary.missing === 0 &&
      summary.mismatched === 0 &&
      (dryRun || summary.verified === summary.totalFiles);

    await writeSummaryAtomic(summaryFile, summary);
    return summary;
  } finally {
    releaseLock();
  }
};

const parseCliArgs = (argv) => {
  const opts = {
    mode: "",
    sourceDir: LEGACY_UPLOADS_DIR,
    concurrency: 6,
    dryRun: false,
    json: false,
    summaryFile: DEFAULT_SUMMARY_FILE,
    lockFile: DEFAULT_LOCK_FILE,
    excludeDirs: [...DEFAULT_EXCLUDED_TOP_DIRS],
  };

  for (const arg of argv) {
    if (arg === "--backfill") opts.mode = "backfill";
    else if (arg === "--verify") opts.mode = "verify";
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--dir=")) opts.sourceDir = path.resolve(arg.slice(6));
    else if (arg.startsWith("--concurrency=")) opts.concurrency = Number.parseInt(arg.slice(14), 10) || 6;
    else if (arg.startsWith("--summary-file=")) opts.summaryFile = path.resolve(arg.slice(15));
    else if (arg.startsWith("--lock-file=")) opts.lockFile = path.resolve(arg.slice(12));
    else if (arg.startsWith("--exclude=")) {
      opts.excludeDirs = arg
        .slice(10)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  return opts;
};

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.mode) {
    console.error(
      "Usage: node scripts/migrateUploadsToGcs.js <--backfill|--verify> [--dir=path] [--concurrency=6] [--summary-file=path] [--lock-file=path] [--exclude=brand,static] [--dry-run] [--json]",
    );
    process.exit(1);
  }

  runMigration(opts)
    .then((summary) => {
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log("Migration summary:", JSON.stringify(summary, null, 2));
      }
      process.exit(summary.complete && summary.failed === 0 ? 0 : 1);
    })
    .catch((err) => {
      console.error("Migration error:", err?.message || err);
      process.exit(1);
    });
}
