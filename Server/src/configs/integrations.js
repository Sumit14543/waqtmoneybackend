const trimTrailingSlash = (value) => String(value || "").trim().replace(/\/$/, "");
const listFromEnv = (value, fallback = []) => {
  const configured = String(value || "")
    .split(",")
    .map((item) => item.trim().replace(/\/$/, ""))
    .filter(Boolean);

  return configured.length ? configured : fallback;
};
const uniqueList = (items) => [...new Set(items.filter(Boolean))];

export const PRODUCTION_WEB_ORIGINS = listFromEnv(process.env.PRODUCTION_WEB_ORIGINS, [
  "https://waqtmoney.com",
]);
export const LOCAL_WEB_ORIGINS = listFromEnv(process.env.LOCAL_WEB_ORIGINS, [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
]);
export const LOCAL_API_PUBLIC_BASE_URL =
  process.env.LOCAL_API_PUBLIC_BASE_URL || "http://localhost:5000/api";

const DEFAULT_CRM_API_BASE_URLS = [
  "https://payday-api.waqtmoney.com",
];
const configuredCrmBaseUrls = listFromEnv(
  process.env.CRM_BASE_URLS ||
    process.env.CRM_BASE_URL ||
    process.env.CRM_API_BASE_URLS ||
    process.env.CRM_API_BASE_URL,
  [],
);
export const CRM_API_BASE_URLS = uniqueList(
  configuredCrmBaseUrls.length > 0 ? configuredCrmBaseUrls : DEFAULT_CRM_API_BASE_URLS
).map(trimTrailingSlash);
export const CRM_API_BASE_URL = CRM_API_BASE_URLS[0];
const crmUrls = (envValue, path) =>
  uniqueList([
    ...listFromEnv(envValue, []),
    ...CRM_API_BASE_URLS.map((baseUrl) => `${baseUrl}${path}`),
  ]);

export const CRM_LEADS_API_URLS = crmUrls(process.env.CRM_LEADS_API_URL, "/api/integrations/leads");
export const CRM_LEADS_API_URL =
  CRM_LEADS_API_URLS[0];
export const CRM_CREATE_LEAD_API_URLS = crmUrls(
  process.env.CRM_CREATE_LEAD_API_URL,
  "/api/integrations/leads",
);
export const CRM_CREATE_LEAD_API_URL = CRM_CREATE_LEAD_API_URLS[0];
export const CRM_ACTIVE_APPLICATION_API_URLS = crmUrls(
  process.env.CRM_ACTIVE_APPLICATION_API_URL,
  "/api/integrations/leads/status",
);
export const CRM_ACTIVE_APPLICATION_API_URL = CRM_ACTIVE_APPLICATION_API_URLS[0];
export const CRM_STATUS_API_URLS = crmUrls(process.env.CRM_STATUS_API_URL, "/api/integrations/leads/status");
export const CRM_STATUS_API_URL =
  CRM_STATUS_API_URLS[0];
export const CRM_REPAYMENTS_API_URLS = crmUrls(process.env.CRM_REPAYMENTS_API_URL, "/api/integrations/repayments");
export const CRM_REPAYMENTS_API_URL =
  CRM_REPAYMENTS_API_URLS[0];
export const CRM_SANCTION_PDF_API_URLS = crmUrls(
  process.env.CRM_SANCTION_PDF_API_URL,
  "/api/integrations/leads/sanction-pdf",
);
export const CRM_SANCTION_PDF_API_URL =
  CRM_SANCTION_PDF_API_URLS[0];

export const BIFROST_BASE_URL = trimTrailingSlash(
  process.env.BIFROST_BASE_URL || "https://bifrost.unifers.ai/enrich",
);
export const DEEPVUE_MOBILE_TO_UAN_API_URL =
  process.env.DEEPVUE_MOBILE_TO_UAN_API_URL ||
  "https://production.deepvue.tech/v1/mobile-intelligence/mobile-to-uan-list";
export const PAN_DETAILS_API_URL =
  process.env.PAN_DETAILS_API_URL || `${BIFROST_BASE_URL}/get-pan-details`;

export const DIGITAP_API_URL =
  process.env.DIGITAP_API_URL || "https://svc.digitap.ai/credit_analytics/v2/cf";
export const DIGITAP_CLIENT_ID = process.env.DIGITAP_CLIENT_ID || "53205998";
export const DIGITAP_CLIENT_SECRET =
  process.env.DIGITAP_CLIENT_SECRET || "4lBQRBHkJms0jLy7oTtnEuhEgofOGnwu";
export const DIGITAP_DIGILOCKER_GENERATE_URL =
  process.env.DIGITAP_DIGILOCKER_GENERATE_URL || "https://api.digitap.ai/ent/v1/kyc/generate-url";
export const DIGITAP_DIGILOCKER_DETAILS_URL =
  process.env.DIGITAP_DIGILOCKER_DETAILS_URL || "https://api.digitap.ai/ent/v1/kyc/get-digilocker-details";
export const DIGITAP_DIGILOCKER_REDIRECT_URL =
  process.env.DIGITAP_DIGILOCKER_REDIRECT_URL &&
  !process.env.DIGITAP_DIGILOCKER_REDIRECT_URL.includes("waqtfinance.com")
    ? process.env.DIGITAP_DIGILOCKER_REDIRECT_URL.trim()
    : "https://api.waqtmoney.com/api/react-aadhaar/callback";
export const DIGITAP_TIMEOUT_MS =
  Number.parseInt(process.env.DIGITAP_TIMEOUT_MS || "90000", 10);
export const DIGITAP_GST_URL =
  process.env.DIGITAP_GST_URL || "https://svc.digitap.ai/validation/kyb/v1/gst";
export const DIGITAP_UDYAM_URL =
  process.env.DIGITAP_UDYAM_URL || "https://svc.digitap.ai/validation/kyb/v1/udyam_authentication/basic";

export const INDIA_POST_PINCODE_API_URL =
  process.env.INDIA_POST_PINCODE_API_URL || "https://api.postalpincode.in/pincode";
export const PINCODES_INFO_API_URL =
  process.env.PINCODES_INFO_API_URL || "https://pincodesinfo.in/api/pincode";
export const IFSC_API_URL =
  process.env.IFSC_API_URL || "https://ifsc.razorpay.com";

export const CASHFREE_PRODUCTION_BASE_URL =
  process.env.CASHFREE_PRODUCTION_BASE_URL || "https://api.cashfree.com/pg";
export const CASHFREE_SANDBOX_BASE_URL =
  process.env.CASHFREE_SANDBOX_BASE_URL || "https://sandbox.cashfree.com/pg";

const CASHFREE_VERIFICATION_ENV = String(
  process.env.CASHFREE_VERIFICATION_ENV || "production",
)
  .trim()
  .toLowerCase();

export const CASHFREE_VERIFICATION_BASE_URL = trimTrailingSlash(
  process.env.CASHFREE_VERIFICATION_BASE_URL ||
    (CASHFREE_VERIFICATION_ENV === "sandbox"
      ? "https://sandbox.cashfree.com/verification"
      : "https://api.cashfree.com/verification"),
);
const rawCashfreeVerificationPanUrl = trimTrailingSlash(
  process.env.CASHFREE_VERIFICATION_PAN_URL ||
    `${CASHFREE_VERIFICATION_BASE_URL}/pan`,
);
export const CASHFREE_VERIFICATION_PAN_URL =
  process.env.CASHFREE_USE_PAN_360 === "true"
    ? rawCashfreeVerificationPanUrl
    : rawCashfreeVerificationPanUrl.replace(/\/pan\/advance$/i, "/pan");
export const CASHFREE_VERIFICATION_API_VERSION =
  process.env.CASHFREE_VERIFICATION_API_VERSION || "2024-12-01";
