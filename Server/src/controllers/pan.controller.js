import db from "../configs/db.js";
import {
  CASHFREE_VERIFICATION_API_VERSION,
  CASHFREE_VERIFICATION_PAN_URL,
  DIGITAP_API_URL,
  DIGITAP_CLIENT_ID,
  DIGITAP_CLIENT_SECRET,
  INDIA_POST_PINCODE_API_URL,
  PAN_DETAILS_API_URL,
  PINCODES_INFO_API_URL,
} from "../configs/integrations.js";
import { getApplicationUanById, saveApplicationUanById } from "../services/application.service.js";
import { checkActiveApplicationInCRM } from "../services/crm.service.js";
import { extractUanNumber, fetchUanByMobile } from "../services/uan.service.js";
import logger from "../utils/logger.js";

const APPLICATION_TABLE = "waqt_money_loan_applications";
const LEGACY_APPLICATION_TABLE = "loan_applications";

const isProduction = () => process.env.NODE_ENV === "production" || process.env.APP_ENV === "production";

const isLocalPanMockEnabled = () =>
  process.env.PAN_MOCK_IN_LOCAL === "true" ||
  (!isProduction() && process.env.PAN_MOCK_IN_LOCAL !== "false");

const buildApplicationLookup = (value) => {
  const lookupValue = String(value || "").trim();

  if (/^\d+$/.test(lookupValue)) {
    return {
      clause: "(id = ? OR application_id = ?)",
      values: [Number(lookupValue), lookupValue],
    };
  }

  return {
    clause: "application_id = ?",
    values: [lookupValue],
  };
};

const createLocalPanDetails = (pan) => ({
  result: {},
  fullName: "WAQT MONEY TEST USER",
  dob: "1990-01-01",
  fatherName: "TEST FATHER",
  gender: "Male",
  aadhaarMasked: "XXXXXXXX1234",
  uanNumber: "",
});

const ensureApplicationColumns = async (columns) => {
  const [existingColumns] = await db.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?`,
    [APPLICATION_TABLE]
  );

  const existingNames = new Set(existingColumns.map((column) => column.COLUMN_NAME));

  for (const [name, definition] of columns) {
    if (!existingNames.has(name)) {
      await db.execute(`ALTER TABLE ${APPLICATION_TABLE} ADD COLUMN ${name} ${definition}`);
    }
  }
};

const tableExists = async (tableName) => {
  const [rows] = await db.execute(
    `SELECT TABLE_NAME
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
     LIMIT 1`,
    [tableName]
  );

  return rows.length > 0;
};

const getLegacyUanByApplicationId = async (applicationId) => {
  if (!applicationId || !(await tableExists(LEGACY_APPLICATION_TABLE))) return "";

  const [rows] = await db.execute(
    `SELECT uan_number
     FROM ${LEGACY_APPLICATION_TABLE}
     WHERE application_id = ?
     LIMIT 1`,
    [applicationId]
  );

  return rows[0]?.uan_number || "";
};

const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim();

const findValueByKeys = (source, keys) => {
  if (!source || typeof source !== "object") return "";

  const normalizeKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  const normalizedKeys = keys.map(normalizeKey);

  for (const key of keys) {
    if (source[key]) return source[key];
  }

  for (const [key, value] of Object.entries(source)) {
    if (normalizedKeys.includes(normalizeKey(key)) && value) return value;
  }

  for (const value of Object.values(source)) {
    const nestedValue = findValueByKeys(value, keys);
    if (nestedValue) return nestedValue;
  }

  return "";
};

const formatDate = (date) => {
  if (!date) return "";

  if (date instanceof Date) {
    if (Number.isNaN(date.getTime()) || date.getFullYear() < 1900) {
      return "";
    }
    const year = String(date.getFullYear());
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  const rawDate = String(date).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return rawDate;
  if (/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(rawDate)) {
    const parts = rawDate.split(/[-/]/);
    return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
  }

  const parsedDate = new Date(rawDate);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.getFullYear() < 1900) {
    return "";
  }

  return parsedDate.toISOString().split("T")[0];
};

const maskAadhaar = (value) => {
  const compact = String(value || "").replace(/\s/g, "");
  const digits = compact.replace(/\D/g, "");

  if (/^\d{12}$/.test(digits)) return `XXXXXXXX${digits.slice(-4)}`;
  if (/^X{8,}\d{4}$/i.test(compact)) return `XXXXXXXX${compact.slice(-4)}`;
  if (/^\d{2}X{8}\d{2}$/i.test(compact)) return `${compact.slice(0, 2)}XXXXXXXX${compact.slice(-2)}`;
  if (/^\d+X+\d{1,3}$/i.test(compact)) {
    const lastDigits = compact.match(/\d{1,3}$/)?.[0] || "";
    return compact.length >= 4 && lastDigits.length === 2
      ? `${compact.slice(0, 2)}XXXXXXXX${lastDigits}`
      : "";
  }

  const trailingDigits = compact.match(/\d{4}$/);
  if (trailingDigits) return `XXXXXXXX${trailingDigits[0]}`;

  return "";
};

export const parsePanApiResponse = (data) => {
  const result = data?.data?.result || data?.result || data?.data || data || {};
  const nameParts = result.name && typeof result.name === "object" ? result.name : {};

  const fullName = normalizeText(
    result.full_name ||
      result.fullName ||
      result.registered_name ||
      result.name_pan_card ||
      result.name_on_card ||
      result.fullname ||
      result.pan_name ||
      (typeof result.name === "string" && result.name !== "Y" && result.name !== "N" ? result.name : "") ||
      [nameParts.first_name, nameParts.middle_name, nameParts.last_name].filter(Boolean).join(" ") ||
      [result.first_name, result.middle_name, result.last_name].filter(Boolean).join(" ") ||
      findValueByKeys(result, [
        "registered_name",
        "name_pan_card",
        "name_on_card",
        "fullname",
        "full_name",
        "fullName",
        "pan_name",
        "pan_holder_name",
        "holder_name",
        "name_on_pan",
        "customer_name",
      ])
  );

  const rawDob = result.dob !== "Y" && result.dob !== "N"
    ? (result.dob || result.date_of_birth || result.dateOfBirth)
    : "";
  const dob = formatDate(rawDob);

  const fatherName = normalizeText(
    result.father_name ||
      result.fatherName ||
      result.father_full_name ||
      result.fatherFullName ||
      findValueByKeys(result, [
        "fathers_name",
        "fathersName",
        "father_full_name",
        "fatherFullName",
        "father",
        "fatherNameOnPan",
        "father_name_on_pan",
        "father_or_spouse_name",
        "fatherOrSpouseName",
        "parent_name",
        "parentName",
        "guardian_name",
        "guardianName",
      ]) ||
      findValueByKeys(data, [
        "father_name",
        "fatherName",
        "fathers_name",
        "fathersName",
        "father_full_name",
        "fatherFullName",
        "father",
        "fatherNameOnPan",
        "father_name_on_pan",
        "father_or_spouse_name",
        "fatherOrSpouseName",
        "parent_name",
        "parentName",
        "guardian_name",
        "guardianName",
      ])
  );

  const gender = normalizeText(
    result.gender ||
      findValueByKeys(result, ["gender_name", "genderName", "sex"]) ||
      findValueByKeys(data, ["gender", "gender_name", "genderName", "sex"])
  );

  const aadhaarMasked = maskAadhaar(
    result.masked_aadhaar_number ||
      result.masked_aadhaar ||
      result.maskedAadhaar ||
      result.masked_aadhar ||
      result.maskedAadhar ||
      result.aadhaar_number ||
      findValueByKeys(result, [
        "masked_aadhaar_number",
        "aadhaar",
        "aadhar",
        "aadhaar_number",
        "aadhar_number",
        "aadhaarNumber",
        "aadharNumber",
        "aadhaar_masked",
        "aadhar_masked",
        "uid",
        "uidai",
      ]) ||
      findValueByKeys(data, [
        "masked_aadhaar_number",
        "masked_aadhaar",
        "masked_aadhar",
        "maskedAadhaar",
        "maskedAadhar",
        "aadhaar",
        "aadhar",
        "aadhaar_number",
        "aadhar_number",
        "aadhaarNumber",
        "aadharNumber",
        "aadhaar_masked",
        "aadhar_masked",
        "uid",
        "uidai",
      ])
  );

  return {
    result,
    fullName,
    dob,
    fatherName,
    gender,
    aadhaarMasked,
  };
};

export const getCashfreeVerificationCredentials = () => {
  const clientId = String(
    process.env.CASHFREE_VERIFICATION_CLIENT_ID ||
      process.env.CASHFREE_PAN_CLIENT_ID ||
      process.env.CASHFREE_SECURE_ID_CLIENT_ID ||
      ""
  ).trim();
  const clientSecret = String(
    process.env.CASHFREE_VERIFICATION_CLIENT_SECRET ||
      process.env.CASHFREE_PAN_CLIENT_SECRET ||
      process.env.CASHFREE_SECURE_ID_CLIENT_SECRET ||
      ""
  ).trim();

  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
  };
};

export const getCashfreePanApiUrl = () => {
  const configuredUrl = String(
    process.env.CASHFREE_VERIFICATION_PAN_URL ||
      CASHFREE_VERIFICATION_PAN_URL ||
      "https://api.cashfree.com/verification/pan"
  )
    .trim()
    .replace(/\/$/, "");

  if (process.env.CASHFREE_USE_PAN_360 === "true") {
    return configuredUrl;
  }

  return configuredUrl.replace(/\/pan\/advance$/i, "/pan");
};

const sanitizePanHolderName = (value) =>
  String(value || "")
    .replace(/[^a-zA-Z.\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);

export const callCashfreePanApi = async ({ pan, applicationId, name = "", fetchImpl = fetch }) => {
  const { configured, clientId, clientSecret } = getCashfreeVerificationCredentials();
  const apiUrl = getCashfreePanApiUrl();
  const apiVersion = String(
    process.env.CASHFREE_VERIFICATION_API_VERSION ||
      CASHFREE_VERIFICATION_API_VERSION ||
      "2024-12-01"
  ).trim();

  if (!configured) {
    return {
      configured: false,
      success: false,
      error: "Cashfree verification credentials not configured",
    };
  }

  const cleanName = sanitizePanHolderName(name);
  const isSimplePanEndpoint = /\/verification\/pan$/i.test(apiUrl);
  let attemptSeq = 0;

  logger.info("Cashfree PAN verification requested", {
    pan,
    applicationId,
    apiUrl,
  });

  const executeAttempt = async ({ includeVerificationId = true, includeApiVersion = true, includeName = false }) => {
    attemptSeq += 1;
    const verificationId = `${applicationId || "WM"}_${Date.now()}_${attemptSeq}`
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 50);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const headers = {
      "Content-Type": "application/json",
      "x-client-id": clientId,
      "x-client-secret": clientSecret,
      ...(includeApiVersion && apiVersion ? { "x-api-version": apiVersion } : {}),
    };
    const bodyPayload = {
      ...(includeVerificationId ? { verification_id: verificationId } : {}),
      pan,
      ...(includeName && cleanName ? { name: cleanName } : {}),
    };

    try {
      const response = await fetchImpl(apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);
      const text = await response.text();
      logger.debug("Cashfree PAN response received:", {
        status: response.status,
        contentLength: text.length,
        includeVerificationId,
        includeApiVersion,
        includeName,
      });

      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return {
          configured: true,
          success: false,
          status: response.status,
          message: `Invalid JSON from Cashfree PAN API (HTTP ${response.status})`,
        };
      }

      if (response.status === 403 || data?.code === "ip_validation_failed") {
        const msg = data?.message || "Forbidden: IP not whitelisted";
        const ipBlocked = data?.code === "ip_validation_failed" || /ip not whitelisted/i.test(msg);
        logger.warn("Cashfree PAN 403 Forbidden:", { msg, ipBlocked, code: data?.code });
        return {
          configured: true,
          success: false,
          status: response.status,
          code: data?.code || "",
          ipBlocked,
          message: ipBlocked
            ? `Cashfree PAN Error: ${msg}. Server IP must be whitelisted in Cashfree Secure ID.`
            : msg,
          data,
        };
      }

      const normalizedPanStatus = String(data?.status || data?.pan_status || "")
        .trim()
        .toUpperCase();
      const msg = data?.message || data?.error_msg || data?.error || "Cashfree PAN verification failed";
      const isInvalidPanStatus = Boolean(
        data?.valid === false ||
          (normalizedPanStatus && !["VALID", "SUCCESS", "E", "EXISTING AND VALID"].includes(normalizedPanStatus)) ||
          ((response.status === 400 || response.status === 404 || response.status === 422) &&
            /invalid\s*pan|pan.*invalid|pan not found|does not exist/i.test(msg))
      );

      if (!response.ok || isInvalidPanStatus) {
        return {
          configured: true,
          success: false,
          invalidPan: isInvalidPanStatus,
          status: response.status,
          code: data?.code || data?.type || "",
          message: isInvalidPanStatus ? "Invalid PAN number or PAN details not found." : msg,
          data,
        };
      }

      const parsed = parsePanApiResponse(data);
      if (!parsed.fullName) {
        logger.warn("Cashfree PAN 200 response missing holder name:", {
          responseKeys: data && typeof data === "object" ? Object.keys(data) : [],
          hasValidFlag: typeof data?.valid === "boolean" ? data.valid : undefined,
          panStatus: normalizedPanStatus || undefined,
        });
        return {
          configured: true,
          success: false,
          missingHolderName: true,
          status: response.status,
          code: data?.code || "",
          message: "PAN holder name not returned by provider",
          data,
        };
      }

      return {
        configured: true,
        success: true,
        status: 200,
        data,
        parsed,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      logger.error("Cashfree PAN request error:", err.message);
      return {
        configured: true,
        success: false,
        status: 500,
        message: err.name === "AbortError" ? "Cashfree PAN request timed out" : err.message,
      };
    }
  };

  // Classic /verification/pan accepts { pan, name? } without verification_id or x-api-version;
  // VRS 2024-12-01 also supports verification_id + x-api-version. Try primary shape and retry on 400/422 schema errors.
  let attempt = await executeAttempt({
    includeVerificationId: true,
    includeApiVersion: true,
    includeName: false,
  });

  if (
    !attempt.success &&
    !attempt.invalidPan &&
    !attempt.ipBlocked &&
    isSimplePanEndpoint &&
    (attempt.status === 400 || attempt.status === 422)
  ) {
    logger.warn("Cashfree simple PAN retrying with minimal { pan } payload:", {
      status: attempt.status,
      code: attempt.code,
      message: attempt.message,
    });
    attempt = await executeAttempt({
      includeVerificationId: false,
      includeApiVersion: false,
      includeName: false,
    });
  } else if (!attempt.success && attempt.missingHolderName && isSimplePanEndpoint) {
    // Cashfree /verification/pan intermittently returns Valid with blank registered_name;
    // one short automatic retry often routes to an upstream gateway that returns registered_name.
    await new Promise((resolve) => setTimeout(resolve, 250));
    logger.warn("Cashfree simple PAN retrying after 200 response with empty holder name", {
      pan,
      applicationId,
    });
    attempt = await executeAttempt({
      includeVerificationId: true,
      includeApiVersion: true,
      includeName: false,
    });
  }

  return attempt;
};

const callDigitapPanApi = async ({ pan, applicationId }) => {
  const clientId = (process.env.DIGITAP_CLIENT_ID || DIGITAP_CLIENT_ID || "").trim();
  const clientSecret = (process.env.DIGITAP_CLIENT_SECRET || DIGITAP_CLIENT_SECRET || "").trim();
  const apiUrl = (process.env.DIGITAP_API_URL || DIGITAP_API_URL || "https://svc.digitap.ai/credit_analytics/v2/cf").trim();

  if (!clientId || !clientSecret) {
    return {
      configured: false,
      error: "Digitap credentials not configured",
    };
  }

  const authHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  const clientRefNum = `${applicationId || "WM"}_${Date.now()}`.slice(0, 45);

  const payload = {
    client_ref_num: clientRefNum,
    pan,
    father_name: "true",
    consent: "Y",
    consent_text:
      "We confirm and undertake that valid end-user consent has been obtained for fetching PAN DETAILS using PAN NUMBER.",
  };

  logger.info("Digitap PAN verification requested", {
    pan,
    applicationId,
    apiUrl,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const text = await response.text();
    logger.debug("Digitap PAN response received:", {
      status: response.status,
      contentLength: text.length,
    });

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return {
        configured: true,
        success: false,
        status: response.status,
        message: "Invalid JSON from Digitap API",
      };
    }

    if (response.status === 403) {
      const msg = data?.message || "Forbidden: IP not allowed";
      logger.warn("Digitap 403 Forbidden:", { msg, hint: "Server IP must be whitelisted in Digitap portal" });
      return {
        configured: true,
        success: false,
        status: 403,
        ipBlocked: true,
        message: `Digitap Error: ${msg}. Server IP must be whitelisted in Digitap.`,
      };
    }

    if (
      !response.ok ||
      data?.error === true ||
      (data?.result_code && data?.result_code !== 101 && data?.result_code !== 100)
    ) {
      const msg = data?.message || data?.error_msg || data?.msg || "Digitap PAN verification failed";
      return {
        configured: true,
        success: false,
        status: response.status,
        message: msg,
        data,
      };
    }

    const parsed = parsePanApiResponse(data);
    return {
      configured: true,
      success: true,
      status: 200,
      data,
      parsed,
    };
  } catch (err) {
    clearTimeout(timeoutId);
    logger.error("Digitap PAN verification request error:", err.message);
    return {
      configured: true,
      success: false,
      status: 500,
      message: err.name === "AbortError" ? "Digitap request timed out" : err.message,
    };
  }
};

const savePanVerification = async ({ applicationId, pan, fullName, dob, uanNumber, aadhaarMasked }) => {
  if (!applicationId) {
    const error = new Error("Application session not found. Please start application again.");
    error.statusCode = 400;
    throw error;
  }

  await ensureApplicationColumns([
    ["uan_number", "varchar(20) NULL"],
    ["pan_aadhaar_masked", "varchar(20) NULL"],
  ]);

  const lookup = buildApplicationLookup(applicationId);
  const [result] = await db.execute(
    `UPDATE ${APPLICATION_TABLE}
     SET pan_number = ?,
         full_name = ?,
         dob = COALESCE(?, dob),
         uan_number = COALESCE(?, uan_number),
         pan_aadhaar_masked = ?,
         current_step = 'pan_verify',
         last_activity_at = NOW()
     WHERE ${lookup.clause}`,
    [pan, fullName, dob || null, uanNumber || null, aadhaarMasked || null, ...lookup.values]
  );

  if (result.affectedRows === 0) {
    const error = new Error("Application not found in local database. Please start a fresh application.");
    error.statusCode = 400;
    throw error;
  }
};

const panAppAttemptBuckets = new Map();
const panNumberAttemptBuckets = new Map();
const panMobileAttemptBuckets = new Map();
const MAX_PAN_ATTEMPTS_PER_APP = 3;
const MAX_PAN_ATTEMPTS_PER_PAN = 2;
const MAX_PAN_ATTEMPTS_PER_MOBILE = 3;
const PAN_APP_WINDOW_MS = 15 * 60 * 1000;
const PAN_LONG_WINDOW_MS = 60 * 60 * 1000;

export const checkRateLimitBucket = (buckets, key, maxAttempts, windowMs, now = Date.now()) => {
  if (!key) return { allowed: true, retryAfter: 0 };

  const entry = buckets.get(key);
  if (entry && entry.resetAt > now && entry.count >= maxAttempts) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  return { allowed: true, retryAfter: 0 };
};

export const incrementRateLimitBucket = (buckets, key, windowMs, now = Date.now()) => {
  if (!key) return;

  const entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
  } else {
    entry.count += 1;
  }
};

const pruneExpiredBuckets = (buckets, now) => {
  for (const [key, bucket] of buckets.entries()) {
    if (bucket.resetAt <= now) {
      buckets.delete(key);
    }
  }
};

setInterval(() => {
  const now = Date.now();
  pruneExpiredBuckets(panAppAttemptBuckets, now);
  pruneExpiredBuckets(panNumberAttemptBuckets, now);
  pruneExpiredBuckets(panMobileAttemptBuckets, now);
}, 5 * 60 * 1000).unref();

const findRecentlyVerifiedPanInDb = async (panNumber) => {
  if (!panNumber) return null;

  try {
    await ensureApplicationColumns([
      ["uan_number", "varchar(20) NULL"],
      ["pan_aadhaar_masked", "varchar(20) NULL"],
    ]);

    const [rows] = await db.execute(
      `SELECT full_name, dob, uan_number, pan_aadhaar_masked
       FROM ${APPLICATION_TABLE}
       WHERE pan_number = ?
         AND full_name IS NOT NULL
         AND TRIM(full_name) <> ''
         AND last_activity_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       ORDER BY id DESC
       LIMIT 1`,
      [panNumber]
    );

    return rows[0] || null;
  } catch (err) {
    logger.warn("Recent verified PAN cache lookup warning:", err.message);
    return null;
  }
};

const sendPanVerificationResponse = (res, {
  pan,
  fullName,
  dob,
  fatherName = "",
  gender = "",
  uanNumber = "",
  aadhaarMasked = "",
  localMock = false,
  provider = "",
}) => res.json({
  success: true,
  status: "success",
  pan,
  name: fullName,
  full_name: fullName,
  dob,
  father_name: fatherName,
  fatherName,
  gender,
  uan_number: uanNumber,
  uanNumber,
  aadhaarMasked,
  aadhaar_masked: aadhaarMasked,
  localMock,
  provider,
});

export const verifyPan = async (req, res) => {
  const PAN_Number = String(req.body.PAN_Number || req.body.pan || "").trim().toUpperCase();
  const applicationId = req.body.applicationId || req.body.id || null;
  logger.debug("PAN verification requested:", { hasPan: Boolean(PAN_Number), hasApplicationId: Boolean(applicationId) });

  if (!PAN_Number) {
    return res.status(400).json({ message: "PAN is required" });
  }

  if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(PAN_Number)) {
    return res.status(400).json({ message: "Invalid PAN format" });
  }

  if (!applicationId) {
    return res.status(400).json({ message: "Application session ID is required" });
  }

  const now = Date.now();
  const initialAppKey = `app:${applicationId}`;
  const initialAppLimit = checkRateLimitBucket(
    panAppAttemptBuckets,
    initialAppKey,
    MAX_PAN_ATTEMPTS_PER_APP,
    PAN_APP_WINDOW_MS,
    now
  );
  if (!initialAppLimit.allowed) {
    res.setHeader("Retry-After", String(initialAppLimit.retryAfter));
    return res.status(429).json({
      success: false,
      message: "Too many PAN verification attempts for this application. Please try again after 15 minutes.",
    });
  }

  // Validate application state in database before invoking 3rd party paid API
  let existingApp = null;
  try {
    await ensureApplicationColumns([
      ["uan_number", "varchar(20) NULL"],
      ["pan_aadhaar_masked", "varchar(20) NULL"],
    ]);

    const lookup = buildApplicationLookup(applicationId);
    const [appRows] = await db.execute(
      `SELECT id, application_id, mobile, email, pan_number, current_step, dob, full_name, uan_number, pan_aadhaar_masked
       FROM ${APPLICATION_TABLE}
       WHERE ${lookup.clause}
       LIMIT 1`,
      lookup.values
    );

    existingApp = appRows[0];
    if (!existingApp) {
      return res.status(404).json({
        message: "Application not found. Please start a fresh application.",
      });
    }

    if (existingApp.current_step === "otp_pending") {
      return res.status(403).json({
        message: "Please complete mobile OTP verification before proceeding with PAN verification.",
      });
    }

    if (existingApp.pan_number && existingApp.pan_number !== PAN_Number) {
      return res.status(400).json({
        message: "A different PAN is already linked to this application.",
      });
    }
  } catch (dbErr) {
    logger.warn("Pre-verification application check warning:", dbErr.message);
  }

  try {
    await checkActiveApplicationInCRM({
      phone: existingApp?.mobile || req.headers["x-application-mobile"] || "",
      mobile: existingApp?.mobile || req.headers["x-application-mobile"] || "",
      email: existingApp?.email || req.headers["x-application-email"] || "",
      pan: PAN_Number,
      sourceSystem: "waqtmoney",
      source: "waqtmoney",
      loanType: "payday",
      loan_type: "payday",
    });

    // Return cached verified details on the same application without re-hitting paid APIs
    if (existingApp?.pan_number === PAN_Number && String(existingApp.full_name || "").trim()) {
      logger.info("Returning cached PAN verification for existing application:", {
        applicationId: existingApp.application_id || applicationId,
        pan: PAN_Number,
      });
      return sendPanVerificationResponse(res, {
        pan: PAN_Number,
        fullName: existingApp.full_name,
        dob: "",
        uanNumber: existingApp.uan_number || "",
        aadhaarMasked: existingApp.pan_aadhaar_masked || "",
        provider: "cache",
      });
    }

    // Reuse recently verified PAN from DB (within 7 days) so repeated applications don't re-bill Cashfree
    const recentVerifiedPan = await findRecentlyVerifiedPanInDb(PAN_Number);
    if (recentVerifiedPan?.full_name) {
      const cachedUan = recentVerifiedPan.uan_number || existingApp?.uan_number || "";
      const cachedAadhaarMasked = recentVerifiedPan.pan_aadhaar_masked || "";

      if (applicationId) {
        await savePanVerification({
          applicationId,
          pan: PAN_Number,
          fullName: recentVerifiedPan.full_name,
          dob: null,
          uanNumber: cachedUan,
          aadhaarMasked: cachedAadhaarMasked,
        });
      }

      logger.info("Returning recently verified PAN from DB cache:", {
        applicationId: existingApp?.application_id || applicationId,
        pan: PAN_Number,
      });

      return sendPanVerificationResponse(res, {
        pan: PAN_Number,
        fullName: recentVerifiedPan.full_name,
        dob: "",
        uanNumber: cachedUan,
        aadhaarMasked: cachedAadhaarMasked,
        provider: "cache",
      });
    }

    // Enforce multi-key rate limits (application, PAN number, and mobile) before calling paid 3rd-party APIs
    const canonicalAppKey = `app:${existingApp?.application_id || applicationId}`;
    const panLimitKey = `pan:${PAN_Number}`;
    const mobileLimitKey = existingApp?.mobile ? `mobile:${existingApp.mobile}` : "";

    const limitChecks = [
      {
        check: checkRateLimitBucket(panAppAttemptBuckets, canonicalAppKey, MAX_PAN_ATTEMPTS_PER_APP, PAN_APP_WINDOW_MS, now),
        message: "Too many PAN verification attempts for this application. Please try again after 15 minutes.",
      },
      {
        check: checkRateLimitBucket(panNumberAttemptBuckets, panLimitKey, MAX_PAN_ATTEMPTS_PER_PAN, PAN_LONG_WINDOW_MS, now),
        message: "Too many PAN verification attempts for this PAN number. Please try again after 1 hour.",
      },
      {
        check: checkRateLimitBucket(panMobileAttemptBuckets, mobileLimitKey, MAX_PAN_ATTEMPTS_PER_MOBILE, PAN_LONG_WINDOW_MS, now),
        message: "Too many PAN verification attempts for this mobile number. Please try again after 1 hour.",
      },
    ];

    const blockedLimit = limitChecks.find((item) => !item.check.allowed);
    if (blockedLimit) {
      res.setHeader("Retry-After", String(blockedLimit.check.retryAfter));
      return res.status(429).json({
        success: false,
        message: blockedLimit.message,
      });
    }

    incrementRateLimitBucket(panAppAttemptBuckets, canonicalAppKey, PAN_APP_WINDOW_MS, now);
    if (canonicalAppKey !== initialAppKey) {
      incrementRateLimitBucket(panAppAttemptBuckets, initialAppKey, PAN_APP_WINDOW_MS, now);
    }
    incrementRateLimitBucket(panNumberAttemptBuckets, panLimitKey, PAN_LONG_WINDOW_MS, now);
    incrementRateLimitBucket(panMobileAttemptBuckets, mobileLimitKey, PAN_LONG_WINDOW_MS, now);

    let verifiedDetails = null;
    let providerUsed = "";
    let cashfreeAttempt = null;
    let digitapAttempt = null;
    let bifrostAttempt = null;

    // 1. Primary: Cashfree Simple PAN API if configured
    if (getCashfreeVerificationCredentials().configured) {
      cashfreeAttempt = await callCashfreePanApi({
        pan: PAN_Number,
        applicationId,
        name: existingApp?.full_name || "",
      });
      if (cashfreeAttempt.success && cashfreeAttempt.parsed?.fullName) {
        verifiedDetails = cashfreeAttempt.parsed;
        providerUsed = "cashfree";
        logger.info("PAN verified via Cashfree successfully:", { pan: PAN_Number });
      } else if (cashfreeAttempt.invalidPan) {
        return res.status(400).json({
          message: cashfreeAttempt.message || "Invalid PAN number or PAN details not found.",
        });
      } else {
        logger.warn("Cashfree PAN verification did not succeed, checking fallback:", {
          message: cashfreeAttempt.message,
          status: cashfreeAttempt.status,
          ipBlocked: cashfreeAttempt.ipBlocked,
        });
      }
    }

    // 2. Fallback: Digitap if configured
    const isDigitapConfigured = Boolean(
      (process.env.DIGITAP_CLIENT_ID || DIGITAP_CLIENT_ID) &&
      (process.env.DIGITAP_CLIENT_SECRET || DIGITAP_CLIENT_SECRET)
    );

    if (!verifiedDetails && isDigitapConfigured) {
      digitapAttempt = await callDigitapPanApi({ pan: PAN_Number, applicationId });
      if (digitapAttempt.success && digitapAttempt.parsed?.fullName) {
        verifiedDetails = digitapAttempt.parsed;
        providerUsed = "digitap";
        logger.info("PAN verified via Digitap successfully:", { pan: PAN_Number });
      } else {
        logger.warn("Digitap PAN verification did not succeed, checking fallback:", {
          message: digitapAttempt.message,
          status: digitapAttempt.status,
          ipBlocked: digitapAttempt.ipBlocked,
        });
      }
    }

    // 3. Fallback: Bifrost
    if (!verifiedDetails) {
      const panApiToken = process.env.BIFROST_API_TOKEN || process.env.PAN_API_KEY || "";

      if (panApiToken) {
        try {
          const bifrostController = new AbortController();
          const bifrostTimeoutId = setTimeout(() => bifrostController.abort(), 8000);
          const apiRes = await fetch(PAN_DETAILS_API_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: panApiToken,
            },
            body: JSON.stringify({
              PAN_Number,
              Concent_Text:
                "We confirm and undertake that valid end-user consent has been obtained for fetching PAN DETAILS using PAN NUMBER, and that such consent remains active and unrevoked at the time of this request.",
              Concent: "Y",
            }),
            signal: bifrostController.signal,
          });
          clearTimeout(bifrostTimeoutId);

          const text = await apiRes.text();
          logger.debug("Bifrost PAN API response received:", {
            status: apiRes.status,
            contentLength: text.length,
          });

          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }

          if (apiRes.ok && data && data.error !== true) {
            const parsed = parsePanApiResponse(data);
            if (parsed.fullName) {
              verifiedDetails = parsed;
              providerUsed = "bifrost";
              bifrostAttempt = { configured: true, success: true, status: apiRes.status };
              logger.info("PAN verified via Bifrost fallback successfully:", { pan: PAN_Number });
            } else {
              bifrostAttempt = {
                configured: true,
                success: false,
                status: apiRes.status,
                message: data?.data?.errorMessage || data?.message || "PAN holder name not returned",
              };
            }
          } else {
            bifrostAttempt = {
              configured: true,
              success: false,
              status: apiRes.status,
              message: data?.data?.errorMessage || data?.message || `HTTP ${apiRes.status}`,
            };
            logger.warn("Bifrost PAN verification failed:", {
              status: apiRes.status,
              message: bifrostAttempt.message,
            });
          }
        } catch (bifrostErr) {
          bifrostAttempt = {
            configured: true,
            success: false,
            status: 500,
            message: bifrostErr.name === "AbortError" ? "Bifrost request timed out" : bifrostErr.message,
          };
          logger.error("Bifrost PAN verification request error:", bifrostErr.message);
        }
      } else {
        bifrostAttempt = { configured: false, success: false, message: "Bifrost token not configured" };
      }
    }

    // 3. If both providers failed and local mock is enabled, use mock
    if (!verifiedDetails && isLocalPanMockEnabled()) {
      const mockDetails = createLocalPanDetails(PAN_Number);
      verifiedDetails = mockDetails;
      providerUsed = "mock";
      logger.warn("PAN APIs unavailable. Using local mock PAN verification.", {
        pan: PAN_Number,
        applicationId,
      });
    }

    // 4. If all failed, return generic user-safe error without exposing provider names
    if (!verifiedDetails || !verifiedDetails.fullName) {
      const diagnostics = {
        cashfree: cashfreeAttempt
          ? {
              configured: cashfreeAttempt.configured,
              status: cashfreeAttempt.status || null,
              code: cashfreeAttempt.code || null,
              ipBlocked: Boolean(cashfreeAttempt.ipBlocked),
              message: cashfreeAttempt.message || null,
            }
          : { configured: false },
        digitap: digitapAttempt
          ? {
              configured: digitapAttempt.configured,
              status: digitapAttempt.status || null,
              ipBlocked: Boolean(digitapAttempt.ipBlocked),
              message: digitapAttempt.message || null,
            }
          : { configured: false },
        bifrost: bifrostAttempt || { configured: false },
      };

      logger.error("All PAN verification providers failed:", diagnostics);

      return res.status(400).json({
        message: "PAN verification could not be completed at this time. Please retry after some time.",
      });
    }

    const { result = {}, fullName, dob, fatherName, gender, aadhaarMasked } = verifiedDetails;
    let uanNumber = extractUanNumber(verifiedDetails.result || {});

    if (applicationId) {
      await ensureApplicationColumns([["uan_number", "varchar(20) NULL"]]);

      const lookup = buildApplicationLookup(applicationId);
      const [applicationRows] = await db.execute(
        `SELECT mobile, uan_number
         FROM ${APPLICATION_TABLE}
         WHERE ${lookup.clause}
         LIMIT 1`,
        lookup.values
      );

      const application = applicationRows[0];
      uanNumber = application?.uan_number || "";

      if (!uanNumber && process.env.UAN_LOOKUP_SYNC_ON_PAN === "true") {
        uanNumber = await getApplicationUanById(applicationId).catch((error) => {
          logger.error("Application UAN sync error:", error.message);
          return "";
        });
      } else if (!uanNumber && process.env.UAN_LOOKUP_BACKGROUND_ON_PAN === "true") {
        setTimeout(() => getApplicationUanById(applicationId).catch((error) => {
          logger.error("Background PAN UAN sync error:", error.message);
        }), 0);
      } else if (!uanNumber && application?.mobile && process.env.UAN_LOOKUP_DIRECT_ON_PAN === "true") {
        uanNumber = await fetchUanByMobile(application.mobile).catch((error) => {
          logger.error("UAN lookup error:", error.message);
          return "";
        });

        if (uanNumber) {
          await saveApplicationUanById(applicationId, uanNumber).catch((error) => {
            logger.error("UAN save error:", error.message);
          });
        }
      }
    }

    logger.debug("PAN extracted fields:", {
      resultKeys: Object.keys(result),
      hasFatherName: Boolean(fatherName),
      hasGender: Boolean(gender),
      hasAadhaarMasked: Boolean(aadhaarMasked),
      hasUanNumber: Boolean(uanNumber),
      gender: gender || null,
    });

    const finalDob = dob || null;
    const finalFullName = fullName || existingApp?.full_name || "";

    if (!finalFullName) {
      return res.status(502).json({ message: "PAN details not found" });
    }

    if (applicationId) {
      await savePanVerification({
        applicationId,
        pan: PAN_Number,
        fullName: finalFullName,
        dob: finalDob,
        uanNumber,
        aadhaarMasked,
      });
    }

    return sendPanVerificationResponse(res, {
      pan: PAN_Number,
      fullName: finalFullName,
      dob: finalDob || "",
      fatherName,
      gender,
      uanNumber,
      aadhaarMasked,
      provider: providerUsed,
    });
  } catch (error) {
    logger.error("PAN API Error:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      ...(error?.crmResponse && typeof error.crmResponse === "object" ? error.crmResponse : {}),
      message: error.statusCode ? error.message : "PAN verification failed",
    });
  }
};

export const skipPanVerification = async (req, res) => {
  const applicationId = req.body.applicationId || req.body.id || null;

  if (!applicationId) {
    return res.status(400).json({
      success: false,
      message: "Application session not found. Please start application again.",
    });
  }

  try {
    const lookup = buildApplicationLookup(applicationId);
    const [result] = await db.execute(
      `UPDATE ${APPLICATION_TABLE}
       SET current_step = 'pan_verify',
           last_activity_at = NOW()
       WHERE ${lookup.clause}`,
      lookup.values
    );

    if (result.affectedRows === 0) {
      return res.status(400).json({
        success: false,
        message: "Application not found in local database. Please start a fresh application.",
      });
    }

    return res.json({
      success: true,
      status: "success",
      message: "PAN verification skipped temporarily",
      data: {
        nextPath: "/user/kyc-aadhaar",
      },
    });
  } catch (error) {
    logger.error("PAN skip error:", error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : "Failed to skip PAN verification",
    });
  }
};

export const getCityByPincode = async (req, res) => {
  const pincode = String(req.body.pincode || "").replace(/\D/g, "").slice(0, 6);
  if (!pincode) {
    return res.status(400).json({ message: "Pincode is required" });
  }

  if (!/^\d{6}$/.test(pincode)) {
    return res.status(400).json({ message: "Invalid pincode" });
  }

  const titleCase = (value) =>
    String(value || "")
      .toLowerCase()
      .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

  const fetchIndiaPostPincode = async () => {
    const response = await fetch(`${INDIA_POST_PINCODE_API_URL}/${pincode}`);
    const data = await response.json();

    if (data?.[0]?.Status === "Success" && data[0].PostOffice?.length) {
      const postOffice = data[0].PostOffice[0];

      return {
        city: postOffice.District || postOffice.Block || postOffice.Region || "",
        state: postOffice.State || "",
      };
    }

    return null;
  };

  const fetchPincodesInfo = async () => {
    const response = await fetch(`${PINCODES_INFO_API_URL}/${pincode}`);
    const data = await response.json();
    const result = data?.results?.[0];

    if (data?.success && result) {
      return {
        city: titleCase(result.district || result.taluk || result.office_name),
        state: titleCase(result.state),
      };
    }

    return null;
  };

  try {
    let location = null;

    try {
      location = await fetchIndiaPostPincode();
    } catch (error) {
      logger.warn("India Post pincode API failed:", error.message);
    }

    if (!location) {
      location = await fetchPincodesInfo();
    }

    if (!location?.city) {
      return res.status(404).json({ message: "Invalid pincode" });
    }

    return res.json({
      success: true,
      city: location.city,
      state: location.state,
    });
  } catch (error) {
    logger.error("Pincode API Error:", error.message);
    return res.status(500).json({ message: "Failed to fetch city details" });
  }
};
