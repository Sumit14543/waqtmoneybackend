import crypto from "crypto";
import db from "../configs/db.js";
import {
  BIFROST_BASE_URL,
  DIGITAP_CLIENT_ID,
  DIGITAP_CLIENT_SECRET,
  DIGITAP_DIGILOCKER_DETAILS_URL,
  DIGITAP_DIGILOCKER_GENERATE_URL,
  DIGITAP_TIMEOUT_MS,
  LOCAL_API_PUBLIC_BASE_URL,
  LOCAL_WEB_ORIGINS,
} from "../configs/integrations.js";
import { checkActiveApplicationInCRM } from "../services/crm.service.js";
import { setApplicationSessionCookie } from "../middleware/applicationSession.middleware.js";
import logger from "../utils/logger.js";

const APPLICATION_TABLE = "waqt_money_loan_applications";
const getClientBaseUrl = (req) => {
  const envUrl = (process.env.CLIENT_BASE_URL || "").trim().replace(/\/$/, "");
  if (envUrl) return envUrl;
  const origin = req?.headers?.origin || req?.headers?.referer;
  if (origin && /waqtmoney\.com/i.test(origin)) {
    return "https://waqtmoney.com";
  }
  if (process.env.NODE_ENV === "production") {
    return "https://waqtmoney.com";
  }
  return (LOCAL_WEB_ORIGINS && LOCAL_WEB_ORIGINS[0]) || "http://localhost:8080";
};
const API_PUBLIC_BASE_URL = process.env.API_PUBLIC_BASE_URL || LOCAL_API_PUBLIC_BASE_URL;
const SUCCESS_REDIRECT_PATH = "/user/work-details";
const BIFROST_AADHAAR_START_ENDPOINT =
  process.env.BIFROST_AADHAAR_START_ENDPOINT || "get-aadhaar-verification";
const BIFROST_AADHAAR_DATA_ENDPOINT =
  process.env.BIFROST_AADHAAR_DATA_ENDPOINT || "get-aadhaar-data";

const badRequest = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};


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

const getApiCallbackBaseUrl = () => {
  const baseUrl = API_PUBLIC_BASE_URL.replace(/\/$/, "");
  return baseUrl.endsWith("/api") ? baseUrl : `${baseUrl}/api`;
};

const encryptData = (value) => {
  const secret = process.env.APP_SECRET_KEY || process.env.JWT_SECRET;

  if (!secret) {
    const error = new Error("APP_SECRET_KEY is not configured");
    error.statusCode = 500;
    throw error;
  }

  const key = crypto.createHash("sha256").update(secret).digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);

  return `${iv.toString("hex")}:${encrypted.toString("base64")}`;
};

const ensureApplicationColumns = async () => {
  const [existingColumns] = await db.execute(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?`,
    [APPLICATION_TABLE]
  );

  const existingNames = new Set(existingColumns.map((column) => column.COLUMN_NAME));
  const columns = [
    ["aadhaar_number", "TEXT NULL"],
    ["aadhaar_masked", "VARCHAR(20) NULL"],
    ["aadhaar_verified", "TINYINT(1) DEFAULT 0"],
    ["aadhaar_unique_id", "TEXT NULL"],
    ["aadhaar_reference_id", "VARCHAR(160) NULL"],
    ["lead_visible", "TINYINT(1) DEFAULT 0"],
    ["completed_at", "DATETIME NULL"],
    ["pan_aadhaar_masked", "VARCHAR(20) NULL"],
    ["aadhaar_image", "LONGTEXT NULL"],
    ["aadhaar_data", "LONGTEXT NULL"],
    ["aadhaar_pdf", "TEXT NULL"],
    ["aadhaar_xml", "TEXT NULL"],
    ["father_name", "VARCHAR(120) NULL"],
    ["gender", "VARCHAR(20) NULL"],
    ["address", "TEXT NULL"],
    ["state", "VARCHAR(100) NULL"],
  ];

  for (const [name, definition] of columns) {
    if (!existingNames.has(name)) {
      await db.execute(`ALTER TABLE ${APPLICATION_TABLE} ADD COLUMN ${name} ${definition}`);
    }
  }
};

const getBifrostBaseUrl = () => {
  const explicitBase = String(process.env.BIFROST_BASE_URL || "").trim();
  if (explicitBase) return explicitBase.replace(/\/$/, "");

  const apiUrl = String(process.env.BIFROST_API_URL || "").trim();
  if (apiUrl) return apiUrl.replace(/\/[^/]*$/, "").replace(/\/$/, "");

  return BIFROST_BASE_URL;
};

const getBifrostEndpointUrl = (endpoint, explicitUrl) => {
  const configuredUrl = String(explicitUrl || "").trim();
  if (configuredUrl) return configuredUrl;
  return `${getBifrostBaseUrl()}/${endpoint}`;
};

const getBifrostToken = () =>
  (
    process.env.BIFROST_AADHAAR_API_TOKEN ||
    process.env.BIFROST_REACT_API_TOKEN ||
    process.env.BIFROST_API_TOKEN ||
    process.env.PAN_API_KEY ||
    ""
  ).trim();

const sanitizeRedirectPath = (value, fallback = SUCCESS_REDIRECT_PATH) => {
  const path = String(value || "").trim();
  if (!path || !path.startsWith("/") || path.startsWith("//")) return fallback;
  return path;
};

const getSuccessRedirectPath = (req) =>
  sanitizeRedirectPath(req.aadhaarSuccessRedirectPath || process.env.REACT_AADHAAR_SUCCESS_REDIRECT_PATH);

const getFailureRedirectPath = (req) =>
  sanitizeRedirectPath(req.aadhaarFailureRedirectPath || process.env.REACT_AADHAAR_FAILURE_REDIRECT_PATH, "/user/kyc-aadhaar");

const getBifrostCallbackUrl = (req) => {
  const configuredUrl = String(
    req?.aadhaarCallbackUrl ||
      process.env.BIFROST_AADHAAR_CALLBACK_URL ||
      process.env.BIFROST_CALLBACK_URL ||
      ""
  ).trim();

  if (configuredUrl) return configuredUrl;
  const callbackPath = sanitizeRedirectPath(req?.aadhaarCallbackPath || "/react-aadhaar/callback", "/react-aadhaar/callback");
  return `${getApiCallbackBaseUrl()}${callbackPath}`;
};

const buildBifrostHeaders = () => {
  const token = getBifrostToken();

  if (!token) {
    const error = new Error("BIFROST_API_TOKEN is not configured");
    error.statusCode = 500;
    throw error;
  }

  return {
    "Content-Type": "application/json",
    Authorization: `${process.env.BIFROST_AUTH_PREFIX ?? ""}${token}`,
  };
};

const readJsonResponse = async (response, serviceName) => {
  const text = await response.text();

  try {
    return text ? JSON.parse(text) : { statusCode: response.status };
  } catch {
    const error = new Error(`${serviceName} returned an invalid response`);
    error.statusCode = 502;
    throw error;
  }
};

const throwBifrostError = (data, fallbackMessage, statusCode = 502) => {
  const message = data?.msg || data?.message || data?.errorMessage || data?.error;
  const error = new Error(message || fallbackMessage);
  error.statusCode = statusCode;
  error.details = data;
  throw error;
};

const callBifrostUrl = async (url, payload, serviceName) => {
  const response = await fetch(url, {
    method: "POST",
    headers: buildBifrostHeaders(),
    body: JSON.stringify(payload),
  });
  const data = await readJsonResponse(response, serviceName);

  if (!response.ok || data?.error === true || String(data?.status || "").toLowerCase() === "failed") {
    throwBifrostError(data, `${serviceName} rejected the request`, response.status);
  }

  return data;
};

const getNested = (value, keys) => {
  for (const key of keys) {
    const result = key.split(".").reduce((current, part) => current?.[part], value);
    if (result) return result;
  }
  return "";
};

const parseBifrostStartResponse = (response) => {
  const uniqueId = getNested(response, [
    "data.uniqueId",
    "data.unique_id",
    "data.transactionId",
    "data.transaction_id",
    "data.requestId",
    "data.request_id",
    "uniqueId",
    "unique_id",
    "transactionId",
    "transaction_id",
    "requestId",
    "request_id",
  ]);
  const authorizationUrl = getNested(response, [
    "data.authorizationUrl",
    "data.authorization_url",
    "data.url",
    "data.kycUrl",
    "data.redirectUrl",
    "authorizationUrl",
    "authorization_url",
    "url",
    "kycUrl",
    "redirectUrl",
  ]);

  return { uniqueId: String(uniqueId || ""), authorizationUrl: String(authorizationUrl || "") };
};

const normalizeAadhaarMask = (value, aadhaar) => {
  const raw = String(value || "").replace(/\s/g, "");
  if (/\d{4}$/.test(raw)) return `XXXXXXXX${raw.slice(-4)}`;

  const aadhaarDigits = String(aadhaar || "").replace(/\D/g, "");
  return aadhaarDigits.length === 12 ? `XXXXXXXX${aadhaarDigits.slice(-4)}` : "";
};

const normalizeDob = (value) => {
  const raw = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const matchDash = raw.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (matchDash) return `${matchDash[3]}-${matchDash[2]}-${matchDash[1]}`;
  const matchSlash = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (matchSlash) return `${matchSlash[3]}-${matchSlash[2]}-${matchSlash[1]}`;
  return null;
};

const callDigitapDigilockerStart = async ({ referenceId }) => {
  const clientId = (process.env.DIGITAP_CLIENT_ID || DIGITAP_CLIENT_ID || "").trim();
  const clientSecret = (process.env.DIGITAP_CLIENT_SECRET || DIGITAP_CLIENT_SECRET || "").trim();
  const generateUrl = (
    process.env.DIGITAP_DIGILOCKER_GENERATE_URL ||
    DIGITAP_DIGILOCKER_GENERATE_URL ||
    "https://api.digitap.ai/ent/v1/kyc/generate-url"
  ).trim();

  if (!clientId || !clientSecret) {
    return { configured: false, error: "Digitap credentials not configured" };
  }

  const authHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  const controller = new AbortController();
  const timeoutMs = Number.parseInt(process.env.DIGITAP_TIMEOUT_MS || "20000", 10);
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  const redirectUrl =
    process.env.DIGITAP_DIGILOCKER_REDIRECT_URL &&
    !process.env.DIGITAP_DIGILOCKER_REDIRECT_URL.includes("waqtfinance.com")
      ? process.env.DIGITAP_DIGILOCKER_REDIRECT_URL.trim()
      : "https://api.waqtmoney.com/api/react-aadhaar/callback";

  try {
    const requestPayload = {
      uid: String(referenceId),
      redirectionUrl: redirectUrl,
    };

    logger.info("Digitap DigiLocker generate-url requested:", { referenceId, generateUrl });
    const res = await fetch(generateUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify(requestPayload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { configured: true, success: false, message: "Invalid JSON from Digitap DigiLocker API" };
    }

    if (!res.ok || String(data?.code) !== "200") {
      const msg = data?.msg || data?.error || data?.message || "Digitap generate-url failed";
      logger.warn("Digitap generate-url failed:", { status: res.status, msg });
      return { configured: true, success: false, status: res.status, message: msg, data };
    }

    const model = data.model || {};
    const authorizationUrl = model.url || model.kycUrl || "";
    const transactionId = String(model.transactionId || "");

    if (!authorizationUrl || !transactionId) {
      return { configured: true, success: false, message: "Digitap did not return KYC URL or transaction ID" };
    }

    return {
      configured: true,
      success: true,
      uniqueId: transactionId,
      authorizationUrl,
      transactionId,
      raw: data,
    };
  } catch (err) {
    clearTimeout(timeoutId);
    logger.error("Digitap DigiLocker start error:", err.message);
    return {
      configured: true,
      success: false,
      message: err.name === "AbortError" ? "Digitap request timed out" : err.message,
    };
  }
};

const fetchDigitapDigilockerDetails = async (transactionId) => {
  const clientId = (process.env.DIGITAP_CLIENT_ID || DIGITAP_CLIENT_ID || "").trim();
  const clientSecret = (process.env.DIGITAP_CLIENT_SECRET || DIGITAP_CLIENT_SECRET || "").trim();
  const detailsUrl = (
    process.env.DIGITAP_DIGILOCKER_DETAILS_URL ||
    DIGITAP_DIGILOCKER_DETAILS_URL ||
    "https://api.digitap.ai/ent/v1/kyc/get-digilocker-details"
  ).trim();

  if (!clientId || !clientSecret || !transactionId) {
    return null;
  }

  const authHeader = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  const controller = new AbortController();
  const timeoutMs = Number.parseInt(process.env.DIGITAP_TIMEOUT_MS || "20000", 10);
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    logger.info("Digitap get-digilocker-details requested:", { transactionId, detailsUrl });
    const res = await fetch(detailsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify({ transactionId: String(transactionId) }),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return null;
    }

    if (!res.ok || String(data?.code) !== "200") {
      logger.warn("Digitap get-digilocker-details returned non-200:", {
        status: res.status,
        code: data?.code,
        msg: data?.msg,
      });
      return null;
    }

    return data?.model || data?.data || data?.result || data;
  } catch (err) {
    clearTimeout(timeoutId);
    logger.error("Digitap DigiLocker details request error:", err.message);
    return null;
  }
};

const getCallbackIdentifier = (query, keys) => {
  for (const key of keys) {
    const value = query?.[key];
    if (Array.isArray(value) && value[0]) return String(value[0]);
    if (value) return String(value);
  }
  return "";
};

const compactCallbackQuery = (query) =>
  Object.fromEntries(
    Object.entries(query || {}).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(String).join(",") : String(value ?? ""),
    ])
  );
const redirectAadhaarFailure = (req, res, reason) =>
  res.redirect(
    `${getClientBaseUrl(req)}${getFailureRedirectPath(req)}?aadhaar=failed&reason=${encodeURIComponent(reason)}`
  );

const getCallbackPayload = (req) => ({
  ...(req.query || {}),
  ...(req.body && typeof req.body === "object" ? req.body : {}),
});

const fetchBifrostAadhaarData = async (ids) => {
  const dataUrl = getBifrostEndpointUrl(
    BIFROST_AADHAAR_DATA_ENDPOINT,
    process.env.BIFROST_AADHAAR_DATA_URL
  );
  const candidates = [...new Set(ids.map((id) => String(id || "").trim()).filter(Boolean))];
  const payloadKeys = ["uniqueId", "unique_id", "transactionId", "transaction_id", "requestId", "request_id"];
  let lastError;

  for (const id of candidates) {
    for (const key of payloadKeys) {
      try {
        return await callBifrostUrl(dataUrl, { [key]: id }, "Bifrost Aadhaar data");
      } catch (error) {
        lastError = error;
        logger.warn(`Bifrost Aadhaar data failed with ${key}:`, { id, error: error.message });
      }
    }
  }

  throw lastError || new Error("Bifrost Aadhaar data id not found");
};

const fetchUnifiedAadhaarData = async (ids) => {
  const candidates = [...new Set(ids.map((id) => String(id || "").trim()).filter(Boolean))];

  // 1. Try Digitap get-digilocker-details if configured
  for (const id of candidates) {
    try {
      const digitapDetails = await fetchDigitapDigilockerDetails(id);
      if (digitapDetails) {
        logger.info("Aadhaar details fetched from Digitap successfully:", { id });
        return digitapDetails;
      }
    } catch (err) {
      logger.warn("Digitap Aadhaar details attempt failed:", { id, error: err.message });
    }
  }

  // 2. Try Bifrost fallback
  try {
    const bifrostRes = await fetchBifrostAadhaarData(candidates);
    return bifrostRes?.data || bifrostRes;
  } catch (bifrostErr) {
    logger.warn("Bifrost Aadhaar data attempt failed:", bifrostErr.message);
  }

  return null;
};

const markAadhaarVerified = async (application, details = {}) => {
  const masked = normalizeAadhaarMask(
    details.maskedAdharNumber ||
      details.maskedAadhaar ||
      details.masked_aadhaar ||
      details.aadhaar ||
      details.uid,
    application.aadhaar_masked
  );
  const dob = normalizeDob(details.dob || details.dateOfBirth);
  const address = details.address || {};
  const city = address.vtc || address.dist || address.po || "";
  const pincode = String(address.pc || address.pincode || "").replace(/\D/g, "").slice(0, 6);
  const state = address.state || "";
  const fullAddress = [address.house, address.street, address.landmark, address.loc, address.po, address.dist, address.state, address.pc]
    .filter(Boolean)
    .join(", ");
  const fatherName = String(details.careOf || "").replace(/^(S\/O|D\/O|W\/O|C\/O)[:\s]*/i, "").trim();
  const gender = details.gender === "M" ? "Male" : details.gender === "F" ? "Female" : (details.gender || "");
  const image = details.image ? (details.image.startsWith("data:") ? details.image : `data:image/jpeg;base64,${details.image}`) : null;
  const digilockerFiles = details.digilockerFiles || [];
  const pdfLink = digilockerFiles.find((f) => /pdf/i.test(f.docType || f.docExtension))?.docLink || null;
  const xmlLink = digilockerFiles.find((f) => /xml/i.test(f.docType || f.docExtension))?.docLink || null;
  const rawDataJson = JSON.stringify(details);

  await db.execute(
    `UPDATE ${APPLICATION_TABLE}
     SET aadhaar_verified = 1,
         aadhaar_masked = ?,
         full_name = COALESCE(NULLIF(full_name, ''), ?),
         dob = COALESCE(?, dob),
         city = COALESCE(NULLIF(city, ''), ?),
         pincode = COALESCE(NULLIF(pincode, ''), ?),
         father_name = COALESCE(NULLIF(father_name, ''), ?),
         gender = COALESCE(NULLIF(gender, ''), ?),
         address = COALESCE(NULLIF(address, ''), ?),
         state = COALESCE(NULLIF(state, ''), ?),
         aadhaar_image = COALESCE(?, aadhaar_image),
         aadhaar_pdf = COALESCE(?, aadhaar_pdf),
         aadhaar_xml = COALESCE(?, aadhaar_xml),
         aadhaar_data = COALESCE(?, aadhaar_data),
         current_step = 'work_details',
         last_activity_at = NOW()
     WHERE id = ?`,
    [
      masked || application.aadhaar_masked || "",
      details.name || details.fullName || null,
      dob,
      city || null,
      pincode || null,
      fatherName || null,
      gender || null,
      fullAddress || null,
      state || null,
      image || null,
      pdfLink || null,
      xmlLink || null,
      rawDataJson || null,
      application.id,
    ]
  );

  return masked || application.aadhaar_masked || "";
};

const matchesAadhaarMask = (aadhaar, mask) => {
  if (!mask || !aadhaar) return true;

  const cleanMask = String(mask).replace(/\s/g, "");
  const cleanAadhaar = String(aadhaar).replace(/\D/g, "");

  if (cleanAadhaar.length !== 12 || cleanMask.length !== 12) return false;

  for (let i = 0; i < 12; i++) {
    const maskChar = cleanMask[i];
    if (maskChar.toUpperCase() !== "X" && maskChar !== cleanAadhaar[i]) {
      return false;
    }
  }

  return true;
};

export const startReactAadhaarVerification = async (req, res, next) => {
  try {
    const applicationId = req.body.applicationId || req.body.id;
    const aadhaar = String(req.body.aadhaar || "").replace(/\D/g, "");

    if (!applicationId) {
      throw badRequest("Application session not found. Please start again.");
    }

    if (!/^\d{12}$/.test(aadhaar)) {
      throw badRequest("Invalid Aadhaar number");
    }

    await ensureApplicationColumns();

    const masked = `XXXXXXXX${aadhaar.slice(-4)}`;
    const encryptedAadhaar = encryptData(aadhaar);
    const lookup = buildApplicationLookup(applicationId);
    const [existingRows] = await db.execute(
      `SELECT id, application_id, mobile, email, pan_number, pan_aadhaar_masked
       FROM ${APPLICATION_TABLE}
       WHERE ${lookup.clause}
       LIMIT 1`,
      lookup.values
    );
    const application = existingRows[0];

    if (!application) {
      throw badRequest("Application not found");
    }

    if (application.pan_aadhaar_masked && !matchesAadhaarMask(aadhaar, application.pan_aadhaar_masked)) {
      throw badRequest("Entered Aadhaar number does not match the Aadhaar linked with your PAN");
    }

    await checkActiveApplicationInCRM({
      phone: req.body.phone || req.body.mobile || application.mobile,
      mobile: req.body.mobile || req.body.phone || application.mobile,
      email: req.body.email || application.email,
      pan: req.body.pan || req.body.panNumber || req.body.pan_number || application.pan_number,
      panNumber: req.body.panNumber || req.body.pan || req.body.pan_number || application.pan_number,
      aadhaarNumber: aadhaar,
      aadhaar_number: aadhaar,
      aadharNumber: aadhaar,
      aadhar_number: aadhaar,
      sourceSystem: "waqtmoney",
      source: "waqtmoney",
      loanType: "payday",
      loan_type: "payday",
    });

    const [updateResult] = await db.execute(
      `UPDATE ${APPLICATION_TABLE}
       SET aadhaar_number = ?,
           aadhaar_masked = ?,
           aadhaar_verified = 0,
           current_step = 'react_aadhaar_verify',
           last_activity_at = NOW()
       WHERE ${lookup.clause}`,
      [encryptedAadhaar, masked, ...lookup.values]
    );

    if (updateResult.affectedRows === 0) {
      throw badRequest("Application not found");
    }


    const referenceId = `${application.application_id || applicationId}-${Date.now()}`
      .replace(/[^\w.@-]/g, "")
      .slice(0, 120);

    let uniqueId = "";
    let authorizationUrl = "";
    let provider = "";

    // 1. Try Digitap DigiLocker first if configured
    const isDigitapConfigured = Boolean(
      (process.env.DIGITAP_CLIENT_ID || DIGITAP_CLIENT_ID) &&
      (process.env.DIGITAP_CLIENT_SECRET || DIGITAP_CLIENT_SECRET) &&
      (process.env.DIGITAP_DIGILOCKER_GENERATE_URL || DIGITAP_DIGILOCKER_GENERATE_URL)
    );

    if (isDigitapConfigured) {
      const digitapStart = await callDigitapDigilockerStart({ referenceId });
      if (digitapStart.success && digitapStart.authorizationUrl) {
        uniqueId = digitapStart.uniqueId;
        authorizationUrl = digitapStart.authorizationUrl;
        provider = "digitap";
        logger.info("Digitap DigiLocker session started successfully:", { referenceId, uniqueId });
      } else {
        logger.warn("Digitap DigiLocker start failed, checking Bifrost fallback:", digitapStart.message);
      }
    }

    // 2. If Digitap not successful, try Bifrost fallback
    if (!authorizationUrl) {
      const startUrl = getBifrostEndpointUrl(
        BIFROST_AADHAAR_START_ENDPOINT,
        process.env.BIFROST_AADHAAR_START_URL
      );
      try {
        const verification = await callBifrostUrl(
          startUrl,
          { referenceId },
          "Bifrost Aadhaar verification"
        );
        const parsed = parseBifrostStartResponse(verification);
        uniqueId = parsed.uniqueId;
        authorizationUrl = parsed.authorizationUrl;
        provider = "bifrost";
      } catch (bifrostErr) {
        logger.error("Bifrost Aadhaar start error:", bifrostErr.message);
      }
    }

    if (!uniqueId || !authorizationUrl) {
      throw badRequest("Aadhaar verification service is temporarily unavailable. Please retry shortly.");
    }

    await db.execute(
      `UPDATE ${APPLICATION_TABLE}
       SET aadhaar_unique_id = ?,
           aadhaar_reference_id = ?,
           current_step = 'react_aadhaar_callback',
           last_activity_at = NOW()
       WHERE ${lookup.clause}`,
      [uniqueId, referenceId, ...lookup.values]
    );
    return res.json({
      success: true,
      status: "pending",
      message: "Aadhaar DigiLocker verification started",
      data: {
        aadhaarMasked: masked,
        uniqueId,
        referenceId,
        provider,
        callbackUrl: getBifrostCallbackUrl(req),
        authorizationUrl,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const handleReactAadhaarCallback = async (req, res) => {
  try {
    const callbackPayload = getCallbackPayload(req);
    logger.info("React Aadhaar callback payload:", compactCallbackQuery(callbackPayload));

    const uniqueId = getCallbackIdentifier(callbackPayload, [
      "uniqueId",
      "unique_id",
      "uid",
      "transactionId",
      "transaction_id",
      "txnId",
      "txn_id",
      "requestId",
      "request_id",
      "sessionId",
      "session_id",
      "uuid",
      "aadhaarUniqueId",
      "aadhaar_unique_id",
      "id",
    ]);
    const referenceId = getCallbackIdentifier(callbackPayload, [
      "referenceId",
      "reference_id",
      "uid",
      "reference",
      "refId",
      "ref_id",
      "refNo",
      "ref_no",
      "clientReferenceId",
      "client_reference_id",
      "clientRefId",
      "client_ref_id",
      "applicationId",
      "application_id",
    ]);
    const successValue = String(callbackPayload.success ?? callbackPayload.status ?? "").toLowerCase();
    const isExplicitFailure = ["false", "failed", "failure", "error", "cancelled", "canceled"].includes(successValue);

    if (isExplicitFailure) {
      return redirectAadhaarFailure(req, res, "provider_failed");
    }

    if (!uniqueId && !referenceId) {
      return redirectAadhaarFailure(req, res, "missing_identifier");
    }

    await ensureApplicationColumns();

    let rows = [];

    [rows] = await db.execute(
        `SELECT id, application_id, mobile, email, aadhaar_masked, aadhaar_unique_id, aadhaar_reference_id
         FROM ${APPLICATION_TABLE}
         WHERE aadhaar_unique_id IN (?, ?)
            OR aadhaar_reference_id IN (?, ?)
         LIMIT 1`,
        [
          String(uniqueId || ""),
          String(referenceId || ""),
          String(uniqueId || ""),
          String(referenceId || ""),
        ]
      );

    const application = rows[0];

    if (!application) {
      return res.redirect(`${getClientBaseUrl(req)}${getFailureRedirectPath(req)}?aadhaar=expired`);
    }

    const details = await fetchUnifiedAadhaarData([
      application.aadhaar_unique_id,
      uniqueId,
      referenceId,
      application.aadhaar_reference_id,
    ]);

    if (!details) {
      return redirectAadhaarFailure(req, res, "aadhaar_data_not_found");
    }

    await markAadhaarVerified(application, details);

    const appId = String(application.application_id || application.id || "");
    if (appId) {
      setApplicationSessionCookie(res, {
        applicationId: appId,
        mobile: application.mobile || "",
      });
    }

    const redirectAppId = encodeURIComponent(appId);
    return res.redirect(
      `${getClientBaseUrl(req)}${getSuccessRedirectPath(req)}?aadhaar=verified${
        redirectAppId ? `&applicationId=${redirectAppId}` : ""
      }`
    );
  } catch (error) {
    logger.error("React Aadhaar callback error:", error);
    return redirectAadhaarFailure(req, res, error.message || "callback_exception");
  }
};

export const completeReactAadhaarVerification = async (req, res, next) => {
  try {
    const applicationId = req.body.applicationId || req.body.id;
    if (!applicationId) throw badRequest("Application session not found. Please start again.");

    await ensureApplicationColumns();

    const lookup = buildApplicationLookup(applicationId);
    let rows = [];

    [rows] = await db.execute(
        `SELECT id, aadhaar_masked, aadhaar_unique_id, aadhaar_reference_id
         FROM ${APPLICATION_TABLE}
         WHERE ${lookup.clause}
         LIMIT 1`,
        lookup.values
      );

    const application = rows[0];

    if (!application) {
      throw badRequest("Aadhaar verification session not found");
    }

    if (!application.aadhaar_unique_id && !application.aadhaar_reference_id) {
      throw badRequest("Aadhaar verification session not found");
    }

    const details = await fetchUnifiedAadhaarData([
      application.aadhaar_unique_id,
      application.aadhaar_reference_id,
    ]);

    if (!details) {
      throw badRequest("Aadhaar details could not be retrieved from provider");
    }

    const masked = await markAadhaarVerified(application, details);
    return res.json({
      success: true,
      status: "success",
      message: "Aadhaar verification completed",
      data: {
        aadhaarMasked: masked,
        nextPath: getSuccessRedirectPath(req),
      },
    });
  } catch (error) {
    next(error);
  }
};

export const skipReactAadhaarVerification = async (req, res, next) => {
  try {
    const applicationId = req.body.applicationId || req.body.id;

    if (!applicationId) {
      throw badRequest("Application session not found. Please start again.");
    }

    await ensureApplicationColumns();

    const lookup = buildApplicationLookup(applicationId);
    const [result] = await db.execute(
      `UPDATE ${APPLICATION_TABLE}
       SET aadhaar_verified = 0,
           current_step = 'work_details',
           last_activity_at = NOW()
       WHERE ${lookup.clause}`,
      lookup.values
    );

    if (result.affectedRows === 0) {
      throw badRequest("Application not found");
    }
    return res.json({
      success: true,
      status: "success",
      message: "Aadhaar verification skipped temporarily",
      data: {
        nextPath: getSuccessRedirectPath(req),
      },
    });
  } catch (error) {
    next(error);
  }
};
