import logger from "../utils/logger.js";
import crypto from "crypto";
import db from "../configs/db.js";
import { getAppSecret } from "../configs/secrets.js";
import {
  CRM_ACTIVE_APPLICATION_API_URLS,
  CRM_CREATE_LEAD_API_URLS,
} from "../configs/integrations.js";


const firstPresent = (...values) =>
  values.find((value) => value !== undefined && value !== null && value !== "");

const asText = (...values) => String(firstPresent(...values) ?? "");
const asNumber = (...values) => Number(firstPresent(...values) ?? 0);
const phone10 = (value) => String(value || "").replace(/\D/g, "").slice(-10);
const onlyDigits = (value) => String(value || "").replace(/\D/g, "");
const pad2 = (value) => String(value).padStart(2, "0");
export const ACTIVE_APPLICATION_MESSAGE = "Application already exists";

const isActiveApplicationMessage = (value) =>
  /already\s+(?:registered|appl(?:y|ied)|have|exist)|different\s+number|active\s+application|reapply\s+after|was\s+rejected/i.test(
    String(value || "")
  );

export const decryptAadhaarNumber = (value) => {
  const encrypted = String(value || "").trim();
  if (!encrypted) return "";

  const plainDigits = onlyDigits(encrypted);
  if (/^[\d\s-]+$/.test(encrypted) && plainDigits.length === 12) return plainDigits;

  try {
    const secret = getAppSecret();
    const key = crypto.createHash("sha256").update(secret).digest();

    let iv;
    let cipherBuffer;

    if (encrypted.includes(":")) {
      const [ivHex, cipherBase64] = encrypted.split(":");
      iv = Buffer.from(ivHex, "hex");
      cipherBuffer = Buffer.from(cipherBase64, "base64");
    } else {
      iv = crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
      cipherBuffer = Buffer.from(encrypted, "base64");
    }

    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    const decrypted = Buffer.concat([
      decipher.update(cipherBuffer),
      decipher.final(),
    ]).toString("utf8");
    const decryptedDigits = onlyDigits(decrypted);

    return decryptedDigits.length === 12 ? decryptedDigits : "";
  } catch {
    return "";
  }
};

const normalizeVerificationStatus = (value) => {
  const raw = String(value ?? "").trim().toLowerCase();

  if (["1", "true", "yes", "verified", "success", "completed"].includes(raw)) return "verified";
  if (["0", "false", "no", "failed", "failure", "rejected"].includes(raw)) return "not_verified";
  return raw || "not_verified";
};

const buildCrmSourcePayload = (lead, aadhaarNumber, aadhaarVerified, aadhaarVerificationStatus) => {
  const sourcePayload =
    lead.sourcePayload && typeof lead.sourcePayload === "object"
      ? { ...lead.sourcePayload }
      : lead.source_payload && typeof lead.source_payload === "object"
        ? { ...lead.source_payload }
        : { ...lead };

  delete sourcePayload.aadhaarMasked;
  delete sourcePayload.aadhaar_masked;
  delete sourcePayload.aadharMasked;
  delete sourcePayload.aadhar_masked;

  return {
    ...sourcePayload,
    aadhaarNumber,
    aadhaar_number: aadhaarNumber,
    aadharNumber: aadhaarNumber,
    aadhar_number: aadhaarNumber,
    aadhaarVerified,
    aadhaar_verified: aadhaarVerified,
    aadharVerified: aadhaarVerified,
    aadhar_verified: aadhaarVerified,
    aadhaarVerificationStatus,
    aadhaar_verification_status: aadhaarVerificationStatus,
    aadharVerificationStatus: aadhaarVerificationStatus,
    aadhar_verification_status: aadhaarVerificationStatus,
  };
};

const asDateOnly = (...values) => {
  const value = firstPresent(...values);
  if (!value) return "";

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }

  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())}`;
  }

  return raw.slice(0, 10);
};

const defaultConsents = {
  terms: {
    accepted: true,
    text: "Applicant accepted terms and conditions",
    version: "v1",
  },
  creditCheck: {
    accepted: true,
    text: "Applicant consented for credit bureau check",
    version: "v1",
  },
  dataSharing: {
    accepted: true,
    text: "Applicant consented for data sharing with lending partners",
    version: "v1",
  },
};

const buildTestingPayload = (lead) => {
  const applicationId = asText(lead.application_id, lead.applicationId, lead.id, Date.now());
  const recordId = asText(lead.id);
  const userId = asText(lead.user_id, lead.userId);
  const fullName = asText(lead.full_name, lead.fullName, lead.name, "Customer");
  const mobile = phone10(firstPresent(lead.mobile, lead.phone));
  const email = asText(lead.email, lead.office_email);
  const dob = asDateOnly(lead.dob);
  const panNumber = asText(lead.panNumber, lead.pan_number, lead.pan);
  const uanNumber = asText(lead.uanNumber, lead.uan_number);
  const aadhaarNumber = decryptAadhaarNumber(
    firstPresent(lead.aadhaarNumber, lead.aadhaar_number, lead.aadharNumber, lead.aadhar_number)
  );
  const aadhaarVerified = firstPresent(
    lead.aadhaarVerified,
    lead.aadhaar_verified,
    lead.aadharVerified,
    lead.aadhar_verified,
    0
  );
  const aadhaarVerificationStatus = normalizeVerificationStatus(aadhaarVerified);
  const sourcePayload = buildCrmSourcePayload(lead, aadhaarNumber, aadhaarVerified, aadhaarVerificationStatus);
  const aadhaarUniqueId = asText(lead.aadhaarUniqueId, lead.aadhaar_unique_id);
  const cibilReportUrl = asText(lead.cibilReportUrl, lead.cibil_report_url);
  const employmentStatus = asText(lead.employmentStatus, lead.employment_status, lead.employment, "salaried");
  const monthlyIncome = asNumber(lead.monthlyIncome, lead.monthly_income, lead.salary);
  const incomeReceivedIn = asText(lead.incomeReceivedIn, lead.income_received_in);
  const city = asText(lead.city);
  const pincode = asText(lead.pincode);
  const fatherName = asText(lead.fatherName, lead.father_name);
  const gender = asText(lead.gender);
  const address = asText(lead.address, lead.residential_address);
  const state = asText(lead.state);
  const aadhaarImage = asText(lead.aadhaarImage, lead.aadhaar_image, lead.aadhaarPhoto, lead.aadhaar_photo);
  const aadhaarPdf = asText(lead.aadhaarPdf, lead.aadhaar_pdf);
  const aadhaarXml = asText(lead.aadhaarXml, lead.aadhaar_xml);
  const aadhaarData = lead.aadhaar_data || lead.aadhaarData;
  const loanAmount = asNumber(lead.loanAmount, lead.loan_amount, lead.requestedLoanAmount, lead.requested_loan_amount) || 18000;
  const loanPurpose = asText(lead.loanPurpose, lead.loan_purpose);
  const companyName = asText(lead.companyName, lead.company_name);
  const designation = asText(lead.designation);
  const officeEmail = asText(lead.officeEmail, lead.office_email);
  const officialEmailDomain = asText(lead.official_email_domain, lead.officialEmailDomain);
  const officialEmailType = asText(lead.official_email_type, lead.officialEmailType);
  const officialEmailMxValid = firstPresent(lead.official_email_mx_valid, lead.officialEmailMxValid);
  const officialEmailIsPersonal = firstPresent(lead.official_email_is_personal, lead.officialEmailIsPersonal);
  const officialEmailIsDisposable = firstPresent(lead.official_email_is_disposable, lead.officialEmailIsDisposable);
  const officialEmailValidationStatus = asText(lead.official_email_validation_status, lead.officialEmailValidationStatus);
  const salaryDay = asText(lead.salaryDay, lead.salary_day);
  const officeAddress = asText(lead.officeAddress, lead.office_address);
  const officePincode = asText(lead.officePincode, lead.office_pincode);
  const education = asText(lead.education);
  const experienceYears = asText(lead.experienceYears, lead.experience_years);
  const bankName = asText(lead.bankName, lead.bank_name);
  const branchName = asText(lead.branchName, lead.branch_name);
  const accountHolder = asText(lead.accountHolder, lead.account_holder);
  const accountNumber = asText(lead.accountNumber, lead.account_number);
  const ifscCode = asText(lead.ifscCode, lead.ifsc_code);
  const salarySlipCurrent = asText(lead.salarySlipCurrent, lead.salary_slip_current);
  const salarySlipPrevious = asText(lead.salarySlipPrevious, lead.salary_slip_previous);
  const salarySlipOld = asText(lead.salarySlipOld, lead.salary_slip_old);
  const companyIdCard = asText(lead.companyIdCard, lead.company_id_card);
  const selfieImage = asText(lead.selfieImage, lead.selfie_photo, lead.selfie_image);
  const videoKyc = asText(lead.videoKyc, lead.video_kyc);
  const currentStep = asText(lead.currentStep, lead.current_step);
  const submittedAt = asText(lead.submittedAt, lead.submitted_at, lead.submit_at);
  const submitAt = asText(lead.submitAt, lead.submit_at, lead.submitted_at);
  const lastActivityAt = asText(lead.lastActivityAt, lead.last_activity_at);
  const createdAt = asText(lead.createdAt, lead.created_at);
  const updatedAt = asText(lead.updatedAt, lead.updated_at);
  const priority = asText(lead.priority);
  const assignedTo = asText(lead.assignedTo, lead.assigned_to);
  const source = asText(lead.source, "waqtmoney");
  const externalApplicationId = asText(lead.externalApplicationId, lead.external_application_id);
  const syncStatus = asText(lead.syncStatus, lead.sync_status);
  const syncedAt = asText(lead.syncedAt, lead.synced_at);
  const ingestedAt = asText(lead.ingestedAt, lead.ingested_at);

  const reference1Name = asText(lead.reference1Name, lead.reference1_name);
  const reference1Mobile = phone10(firstPresent(lead.reference1Mobile, lead.reference1_mobile));
  const reference1Relation = asText(lead.reference1Relation, lead.reference1_relation);
  const reference2Name = asText(lead.reference2Name, lead.reference2_name);
  const reference2Mobile = phone10(firstPresent(lead.reference2Mobile, lead.reference2_mobile));
  const reference2Relation = asText(lead.reference2Relation, lead.reference2_relation);
  const references = [
    {
      fullName: reference1Name,
      mobile: reference1Mobile,
      relation: reference1Relation,
      referenceType: "primary",
    },
    {
      fullName: reference2Name,
      mobile: reference2Mobile,
      relation: reference2Relation,
      referenceType: "secondary",
    },
  ].filter((reference) => reference.fullName || reference.mobile || reference.relation);

  const sourceLeadId = asText(lead.sourceLeadId, lead.source_lead_id, lead.sourceApplicationId, lead.source_application_id, applicationId);

  return {
    id: recordId,
    application_id: applicationId,
    user_id: userId,
    sourceSystem: "waqtmoney",
    sourceLeadId: sourceLeadId,
    sourceApplicationId: sourceLeadId,
    sourceStatus: asText(lead.sourceStatus, lead.source_status, lead.status, "submitted"),
    source_system: "waqtmoney",
    source_lead_id: sourceLeadId,
    source_application_id: sourceLeadId,
    source_status: asText(lead.sourceStatus, lead.source_status, lead.status, "submitted"),

    loanType: asText(lead.loanType, lead.loan_type, "payday"),
    loan_type: asText(lead.loanType, lead.loan_type, "payday"),
    name: fullName,
    fullName,
    full_name: fullName,
    phone: mobile,
    mobile,
    email,
    dob,
    fatherName,
    father_name: fatherName,
    gender,
    address,
    state,

    panNumber,
    pan_number: panNumber,
    pan: panNumber,
    uanNumber,
    uan_number: uanNumber,
    aadhaarNumber,
    aadhaar_number: aadhaarNumber,
    aadhaar: aadhaarNumber || aadhaarUniqueId,
    aadharNumber: aadhaarNumber,
    aadhar_number: aadhaarNumber,
    aadhaarVerified,
    aadhaar_verified: aadhaarVerified,
    aadharVerified: aadhaarVerified,
    aadhar_verified: aadhaarVerified,
    aadhaarVerificationStatus,
    aadhaar_verification_status: aadhaarVerificationStatus,
    aadharVerificationStatus: aadhaarVerificationStatus,
    aadhar_verification_status: aadhaarVerificationStatus,
    aadhaarUniqueId,
    aadhaar_unique_id: aadhaarUniqueId,
    aadhaarImage,
    aadhaar_image: aadhaarImage,
    aadhaarPhoto: aadhaarImage,
    aadhaar_photo: aadhaarImage,
    aadhaarPdf,
    aadhaar_pdf: aadhaarPdf,
    aadhaarXml,
    aadhaar_xml: aadhaarXml,
    aadhaarData,
    aadhaar_data: aadhaarData,
    cibilReportUrl,
    cibil_report_url: cibilReportUrl,

    employmentStatus,
    employment_status: employmentStatus,
    monthlyIncome,
    monthly_income: monthlyIncome,
    incomeReceivedIn,
    income_received_in: incomeReceivedIn,
    city,
    pincode,

    loanAmount,
    loan_amount: loanAmount,
    loanPurpose,
    loan_purpose: loanPurpose,
    has_running_loan: firstPresent(lead.has_running_loan, lead.hasRunningLoan, 0),

    companyName,
    company_name: companyName,
    designation,
    officeEmail,
    office_email: officeEmail,
    official_email_type: officialEmailType || (officeEmail ? "business" : null),
    official_email_domain: officialEmailDomain,
    official_email_mx_valid: officialEmailMxValid === 1 || officialEmailMxValid === true,
    official_email_is_personal: officialEmailIsPersonal === 1 || officialEmailIsPersonal === true,
    official_email_is_disposable: officialEmailIsDisposable === 1 || officialEmailIsDisposable === true,
    official_email_validation_status: officialEmailValidationStatus || (officeEmail ? "valid" : null),
    salaryDay,
    salary_day: salaryDay,
    officeAddress,
    office_address: officeAddress,
    officePincode,
    office_pincode: officePincode,
    education,
    experienceYears,
    experience_years: experienceYears,

    reference1Name,
    reference1Mobile,
    reference1Relation,
    reference2Name,
    reference2Mobile,
    reference2Relation,
    reference1_name: reference1Name,
    reference1_mobile: reference1Mobile,
    reference1_relation: reference1Relation,
    reference2_name: reference2Name,
    reference2_mobile: reference2Mobile,
    reference2_relation: reference2Relation,
    references,

    bankName,
    bank_name: bankName,
    branchName,
    branch_name: branchName,
    accountHolder,
    account_holder: accountHolder,
    accountNumber,
    account_number: accountNumber,
    ifscCode,
    ifsc_code: ifscCode,

    salarySlipCurrent,
    salary_slip_current: salarySlipCurrent,
    salarySlipPrevious,
    salary_slip_previous: salarySlipPrevious,
    salarySlipOld,
    salary_slip_old: salarySlipOld,
    companyIdCard,
    company_id_card: companyIdCard,
    selfieImage,
    selfie_image: selfieImage,
    selfie_photo: selfieImage,
    videoKyc,
    video_kyc: videoKyc,
    status: asText(lead.status),
    currentStep,
    current_step: currentStep,
    submittedAt,
    submitted_at: submittedAt,
    submitAt,
    submit_at: submitAt,
    lastActivityAt,
    last_activity_at: lastActivityAt,
    createdAt,
    created_at: createdAt,
    updatedAt,
    updated_at: updatedAt,
    priority,
    assignedTo,
    assigned_to: assignedTo,
    source,
    externalApplicationId,
    external_application_id: externalApplicationId,
    syncStatus,
    sync_status: syncStatus,
    syncedAt,
    synced_at: syncedAt,
    ingestedAt,
    ingested_at: ingestedAt,
    sourcePayload,
    source_payload: sourcePayload,

    consentVersion: asText(lead.consentVersion, lead.consent_version, "v1"),
    consent_version: asText(lead.consentVersion, lead.consent_version, "v1"),
    consents: lead.consents || defaultConsents,
  };
};

export const extractCrmBlockPayload = (result = {}) => {
  const body = result?.data && typeof result.data === "object" ? result.data : result || {};
  const nested = body?.data && typeof body.data === "object" ? body.data : {};
  const message = String(body.message || result?.message || "").trim();
  const reason = body.reason || nested.reason || undefined;
  const blocked = Boolean(
    body.blocked === true ||
    result?.blocked === true ||
    reason === "RECENTLY_REJECTED"
  );
  const exists = body.exists !== undefined ? Boolean(body.exists) : true;
  const rejectedAt = body.rejectedAt || nested.rejectedAt || undefined;
  const reapplyAfter = body.reapplyAfter || nested.reapplyAfter || undefined;
  const rawCooldown = body.cooldownMonths ?? nested.cooldownMonths;
  const cooldownMonths =
    rawCooldown !== undefined && rawCooldown !== null && rawCooldown !== ""
      ? Number(rawCooldown)
      : undefined;

  return {
    exists,
    ...(blocked ? { blocked: true } : {}),
    ...(reason ? { reason } : {}),
    ...(rejectedAt ? { rejectedAt } : {}),
    ...(reapplyAfter ? { reapplyAfter } : {}),
    ...(Number.isFinite(cooldownMonths) ? { cooldownMonths } : {}),
    message: message || ACTIVE_APPLICATION_MESSAGE,
  };
};

const createActiveApplicationError = (details = {}, crmPayload = {}) => {
  const resolvedMessage = String(crmPayload?.message || "").trim() || ACTIVE_APPLICATION_MESSAGE;
  const error = new Error(resolvedMessage);
  error.statusCode = 409;
  error.details = details;
  error.crmResponse = {
    success: false,
    exists: crmPayload?.exists ?? true,
    ...(crmPayload?.blocked ? { blocked: true } : {}),
    ...(crmPayload?.reason ? { reason: crmPayload.reason } : {}),
    ...(crmPayload?.rejectedAt ? { rejectedAt: crmPayload.rejectedAt } : {}),
    ...(crmPayload?.reapplyAfter ? { reapplyAfter: crmPayload.reapplyAfter } : {}),
    ...(crmPayload?.cooldownMonths !== undefined ? { cooldownMonths: crmPayload.cooldownMonths } : {}),
    message: resolvedMessage,
  };
  return error;
};

const isActiveApplicationResponse = (result = {}) => {
  if (
    result?.statusCode === 409 ||
    result?.status === 409 ||
    result?.blockedDuplicate === true ||
    result?.data?.exists === true ||
    result?.exists === true ||
    result?.data?.blocked === true ||
    result?.blocked === true ||
    result?.data?.reason === "RECENTLY_REJECTED" ||
    result?.reason === "RECENTLY_REJECTED" ||
    isActiveApplicationMessage(result?.data?.message) ||
    isActiveApplicationMessage(result?.message)
  ) {
    return true;
  }

  if (result?.statusCode === 200 && result?.data?.success && result?.data?.data) {
    const status = String(
      result.data.data.crmStatus ||
      result.data.data.status ||
      result.data.data.leadStatus ||
      result.data.data.statusCode ||
      result.data.data.currentStage ||
      ""
    ).toLowerCase();
    const INACTIVE_STATUSES = ["rejected", "closed", "cancelled", "deleted", "trash"];
    if (status && !INACTIVE_STATUSES.includes(status)) {
      return true;
    }
  }

  return false;
};

const buildActiveApplicationPayload = (lead) => {
  const payload = buildTestingPayload(lead);
  const phoneVal = payload.phone || payload.mobile || "";
  const emailVal = payload.email || "";
  const panVal = payload.panNumber || payload.pan_number || payload.pan || "";
  const aadhaarVal =
    payload.aadhaarNumber ||
    payload.aadhaar_number ||
    payload.aadharNumber ||
    payload.aadhar_number ||
    payload.aadhaarUniqueId ||
    payload.aadhaar_unique_id ||
    "";

  const body = {};
  if (phoneVal) body.phone = phoneVal;
  if (emailVal) body.email = emailVal;
  if (panVal) body.pan = panVal;
  if (aadhaarVal) body.aadhaar = aadhaarVal;
  return body;
};

const CRM_ENDPOINTS = CRM_CREATE_LEAD_API_URLS.map((url, index) => ({
    name: index === 0 ? "waqtmoney-primary" : `waqtmoney-fallback-${index}`,
    url,
    keyEnvs: ["INTEGRATION_API_KEYS", "INTEGRATION_API_KEY", "CRM_INTEGRATION_API_KEY", "CRM_API_KEY"],
    keyHeader: "x-integration-api-key",
    payload: buildTestingPayload,
    primary: index === 0,
  }));

const CRM_ACTIVE_APPLICATION_ENDPOINTS = CRM_ACTIVE_APPLICATION_API_URLS.map((url, index) => ({
    name: index === 0 ? "waqtmoney-active-primary" : `waqtmoney-active-fallback-${index}`,
    url,
    method: url.includes("/leads/status") ? "GET" : "POST",
    keyEnvs: ["INTEGRATION_API_KEYS", "INTEGRATION_API_KEY", "CRM_INTEGRATION_API_KEY", "CRM_API_KEY"],
    keyHeader: "x-integration-api-key",
    payload: buildActiveApplicationPayload,
    primary: index === 0,
  }));

const getEnvKey = (endpoint) =>
  endpoint.keyEnvs.map((envName) => process.env[envName]?.trim()).find(Boolean);

const readJsonOrText = async (response) => {
  const text = await response.text();
  if (!text) return {};

  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
};
   
const syncEndpoint = async (endpoint, leadData) => {
  try {
    const apiKey = getEnvKey(endpoint);
    const payload = endpoint.payload ? endpoint.payload(leadData) : leadData;

    if (!apiKey && process.env.NODE_ENV === "production") {
      throw new Error(`${endpoint.keyEnvs.join(" or ")} is not configured`);
    }

    logger.info("CRM sync request:", {
      endpoint: endpoint.name,
      sourceApplicationId: payload.sourceApplicationId || payload.source_application_id,
      sourceLeadId: payload.sourceLeadId || payload.source_lead_id,
      populatedKeys: Object.entries(payload)
        .filter(([, value]) => value !== undefined && value !== null && value !== "")
        .map(([key]) => key),
    });

    const isGet = endpoint.method === "GET";
    let requestUrl = endpoint.url;

    if (isGet) {
      const urlObj = new URL(requestUrl);
      const mobileVal = payload.phone || payload.mobile;
      if (mobileVal) {
        urlObj.searchParams.set("mobile", mobileVal);
      }
      if (payload.email) {
        urlObj.searchParams.set("email", payload.email);
      }
      const panVal = payload.pan || payload.panNumber || payload.pan_number;
      if (panVal) {
        urlObj.searchParams.set("pan", panVal);
        urlObj.searchParams.set("panNumber", panVal);
      }
      const aadhaarVal = payload.aadhaarNumber || payload.aadhaar_number || payload.aadhaar || payload.aadhar || payload.aadharNumber || payload.aadhar_number;
      if (aadhaarVal) {
        urlObj.searchParams.set("aadhaar", aadhaarVal);
        urlObj.searchParams.set("aadhaarNumber", aadhaarVal);
        urlObj.searchParams.set("aadharNumber", aadhaarVal);
      }
      urlObj.searchParams.set("sourceSystem", "waqtmoney");
      requestUrl = urlObj.toString();
    }

    const timeoutMs = isGet
      ? Number.parseInt(process.env.CRM_ACTIVE_CHECK_TIMEOUT_MS || "8000", 10)
      : Number.parseInt(process.env.CRM_LEAD_SYNC_TIMEOUT_MS || "25000", 10);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await fetch(requestUrl, {
        method: isGet ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? {
            [endpoint.keyHeader]: apiKey,
            "Authorization": `Bearer ${apiKey}`
          } : {}),
        },
        ...(!isGet ? { body: JSON.stringify(payload) } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    const data = await readJsonOrText(response);

    logger.debug("CRM sync response:", {
      endpoint: endpoint.name,
      status: response.status,
      ok: response.ok,
      responseStatus: data?.status,
    });

    if (!response.ok) {
      logger.error("CRM sync failed response:", {
        endpoint: endpoint.name,
        status: response.status,
        data,
      });
    }

    return {
      endpoint: endpoint.name,
      ok: response.ok,
      statusCode: response.status,
      blockedDuplicate:
        response.status === 409 ||
        data?.exists === true ||
        data?.blocked === true ||
        data?.reason === "RECENTLY_REJECTED" ||
        isActiveApplicationMessage(data?.message),
      data,
    };
  } catch (error) {
    logger.error(`CRM sync error (${endpoint.name}):`, error.message);

    return {
      endpoint: endpoint.name,
      ok: false,
      status: "error",
      message: error.message,
    };
  }
};

const syncLeadToCRM = async (leadData) => {
  try {
    const results = [];

    for (const endpoint of CRM_ENDPOINTS) {
      const result = await syncEndpoint(endpoint, leadData);
      results.push(result);
      if (result.blockedDuplicate) break;
      if (result.ok) break;
    }

    const primary = results.find((result) => result.ok) || results[0];

    return {
      ...(primary?.data || {}),
      crmSyncResults: results,
    };
  } catch (error) {
    logger.error("CRM sync error:", error.message);

    return {
      status: "error",
      message: error.message,
    };
  }
};



const checkActiveApplicationInDatabase = async (leadData) => {
  try {
    const currentAppId = String(leadData.id || leadData.applicationId || leadData.application_id || "").trim();
    const rawMobile = phone10(leadData.phone || leadData.mobile || leadData.phone_number);
    const rawPan = String(leadData.pan || leadData.panNumber || leadData.pan_number || "").trim().toUpperCase();
    const rawAadhaar = onlyDigits(leadData.aadhaarNumber || leadData.aadhaar_number || leadData.aadharNumber || leadData.aadhar_number);

    if (!rawMobile && !rawPan && !rawAadhaar) return false;

    const APPLICATION_TABLE = process.env.APPLICATION_TABLE || "applications";

    const conditions = [];
    const params = [];

    if (rawMobile) {
      conditions.push(`(mobile = ? OR mobile = ? OR mobile = ?)`);
      params.push(rawMobile, `91${rawMobile}`, `+91${rawMobile}`);
    }

    if (rawPan && /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(rawPan)) {
      conditions.push(`pan_number = ?`);
      params.push(rawPan);
    }

    if (conditions.length > 0) {
      let query = `SELECT id, application_id, mobile, pan_number, current_step
                   FROM ${APPLICATION_TABLE}
                   WHERE (${conditions.join(" OR ")})`;

      if (currentAppId) {
        query += ` AND application_id <> ? AND id <> ?`;
        params.push(currentAppId, currentAppId);
      }

      const [rows] = await db.query(query, params);

      if (rows.length > 0) {
        for (const row of rows) {
          const step = String(row.current_step || "").toLowerCase();
          if (step !== "rejected" && step !== "closed" && step !== "expired") {
            return true;
          }
        }
      }
    }

    if (rawAadhaar && rawAadhaar.length === 12) {
      let aadhaarQuery = `SELECT id, application_id, aadhaar_number, current_step
                          FROM ${APPLICATION_TABLE}
                          WHERE aadhaar_number IS NOT NULL AND aadhaar_number <> ''`;
      const aadhaarParams = [];

      if (currentAppId) {
        aadhaarQuery += ` AND application_id <> ? AND id <> ?`;
        aadhaarParams.push(currentAppId, currentAppId);
      }

      const [aadhaarRows] = await db.query(aadhaarQuery, aadhaarParams);

      for (const row of aadhaarRows) {
        const step = String(row.current_step || "").toLowerCase();
        if (step !== "rejected" && step !== "closed" && step !== "expired") {
          const decrypted = decryptAadhaarNumber(row.aadhaar_number);
          if (decrypted === rawAadhaar) {
            return true;
          }
        }
      }
    }
  } catch (dbError) {
    logger.error("Local DB active application check error:", dbError.message);
  }

  return false;
};

export const checkActiveApplicationInCRM = async (leadData) => {
  const duplicateCheckBypassEnabled =
    process.env.BYPASS_DUPLICATE_CHECK === "true" &&
    process.env.NODE_ENV !== "production" &&
    process.env.APP_ENV !== "production";

  if (duplicateCheckBypassEnabled) {
    logger.info("Bypassing active application check because BYPASS_DUPLICATE_CHECK is true");
    return { exists: false };
  }

  // Rely on CRM API for active application verification so local DB drafts do not block CRM lead submission
  /*
  const existsInLocalDb = await checkActiveApplicationInDatabase(leadData);
  if (existsInLocalDb) {
    logger.warn("Active application found in local database for leadData:", {
      phone: leadData.phone || leadData.mobile,
      hasPan: Boolean(leadData.pan),
      hasAadhaar: Boolean(leadData.aadhaarNumber),
    });
    throw createActiveApplicationError({ reason: "Duplicate active application in database" });
  }
  */

  // CRM Duplicity Check
  try {
    const results = [];

    for (const endpoint of CRM_ACTIVE_APPLICATION_ENDPOINTS) {
      const result = await syncEndpoint(endpoint, leadData);
      results.push(result);

      if (isActiveApplicationResponse(result)) {
        throw createActiveApplicationError(
          { crmActiveApplicationResults: results },
          extractCrmBlockPayload(result)
        );
      }

      if (result.ok && result.data?.exists === false) {
        return {
          ...(result.data || {}),
          crmActiveApplicationResults: results,
        };
      }
    }
  } catch (error) {
    if (error.statusCode === 409) {
      throw error; // Propagate active application check block (409)
    }
    logger.error("CRM active application check failed:", error.message);
  }

  return { exists: false };
};

export const submitLeadToCRM = async (leadData) => {
  await checkActiveApplicationInCRM(leadData);

  const crmSync = await syncLeadToCRM(leadData);

  const blockingResult =
    crmSync.crmSyncResults?.find(isActiveApplicationResponse) ||
    (isActiveApplicationResponse(crmSync) ? crmSync : null);

  if (blockingResult) {
    throw createActiveApplicationError(
      { crmSyncResults: crmSync.crmSyncResults || [] },
      extractCrmBlockPayload(blockingResult)
    );
  }

  const successfulResult = crmSync.crmSyncResults?.find((result) => result.ok);

  if (!successfulResult) {
    const first = crmSync.crmSyncResults?.[0];
    const error = new Error(first?.data?.message || first?.message || crmSync.message || "Unable to submit application");
    error.statusCode = first?.statusCode || 502;
    error.details = { crmSyncResults: crmSync.crmSyncResults || [] };
    throw error;
  }

  return crmSync;
};

export default syncLeadToCRM;
