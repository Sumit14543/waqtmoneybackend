import transporter, { sendMailWithFallback } from "../configs/mailer.js";
import logger from "../utils/logger.js";

const otpStore = {};
const attemptStore = {};

const OTP_TTL_MS = 60 * 1000;
const MAX_ACTIVE_OTPS_PER_KEY = 5;
const MAX_ATTEMPTS = 5;
const BLOCK_DURATION_MS = 15 * 60 * 1000;
const MAIL_TIMEOUT_MS = Number.parseInt(process.env.OTP_MAIL_TIMEOUT_MS || "4000", 10);
const WHATSAPP_TIMEOUT_MS = Number.parseInt(process.env.OTP_WHATSAPP_TIMEOUT_MS || "5000", 10);

const normalizeEmail = (email) => String(email || "").trim().toLowerCase();
const normalizePhone = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");

  if (!digits) return "";
  if (digits.length === 10) return `91${digits}`;
  return digits;
};

const getWhatsAppAuthKey = () =>
  (
    process.env.AUTHKEY_OTP_AUTH_KEY ||
    process.env.AUTHKEY_AUTH_KEY ||
    process.env.AUTHKEY_OTP_KEY ||
    process.env.AUTH_KEY ||
    process.env.AUTHKEY ||
    process.env.AUTHKEY_API_KEY ||
    process.env.WHATSAPP_AUTH_KEY
  )?.trim();

const isSmtpConfigured = () => {
  const host = process.env.SMTP_HOST?.trim();
  const user = (process.env.SMTP_USER || process.env.SMTP_USERNAME)?.trim();
  const pass = (process.env.SMTP_PASS || process.env.SMTP_PASSWORD)?.trim();
  return Boolean(host && user && pass);
};

const isLocalOtpDebugEnabled = () => {
  const isProd = process.env.NODE_ENV === "production" || process.env.APP_ENV === "production";
  if (isProd) return false;
  return (
    String(process.env.CLIENT_BASE_URL || "").includes("localhost") ||
    String(process.env.API_PUBLIC_BASE_URL || "").includes("localhost")
  );
};

const getOtpKey = ({ phone, email }) => {
  const normalizedPhone = normalizePhone(phone);
  const normalizedEmail = normalizeEmail(email);

  if (normalizedPhone) return `phone:${normalizedPhone}`;
  if (normalizedEmail) return `email:${normalizedEmail}`;
  return "";
};

const getOtpKeys = ({ phone, email }) => {
  const normalizedPhone = normalizePhone(phone);
  const normalizedEmail = normalizeEmail(email);
  const keys = [];

  if (normalizedPhone) keys.push(`phone:${normalizedPhone}`);
  if (normalizedEmail) keys.push(`email:${normalizedEmail}`);

  return keys;
};

const saveOtpForKey = (key, otp, expires) => {
  const existingOtps = Array.isArray(otpStore[key]?.otps)
    ? otpStore[key].otps
    : otpStore[key]?.otp
      ? [{ otp: otpStore[key].otp, expires: otpStore[key].expires }]
      : [];

  const activeOtps = existingOtps
    .filter((record) => Date.now() <= record.expires)
    .concat({ otp, expires })
    .slice(-MAX_ACTIVE_OTPS_PER_KEY);

  otpStore[key] = { otps: activeOtps };
};

const withTimeout = (promise, timeoutMs, onTimeout) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      const timeoutError = new Error("OTP delivery request timed out");
      timeoutError.statusCode = 504;
      reject(timeoutError);
    }, timeoutMs);

    promise
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });

const sendWhatsAppOtp = async (phone, otp) => {
  const normalizedPhone = normalizePhone(phone);
  const authKey = getWhatsAppAuthKey();
  const wid = process.env.AUTHKEY_OTP_WID?.trim() || "32517";

  if (!normalizedPhone || !authKey) {
    const error = new Error("WhatsApp OTP is not configured");
    error.statusCode = 424;
    throw error;
  }

  const mobile = normalizedPhone.startsWith("91")
    ? normalizedPhone.slice(2)
    : normalizedPhone;

  logger.info("WhatsApp OTP request started");

  const url = `https://api.authkey.io/request?${new URLSearchParams({
    authkey: authKey,
    mobile,
    country_code: "91",
    wid,
    "1": String(otp),
  }).toString()}`;

  const controller = new AbortController();
  const response = await withTimeout(
    fetch(url, { signal: controller.signal }),
    WHATSAPP_TIMEOUT_MS,
    () => {
      logger.warn("WhatsApp OTP request timed out");
      controller.abort();
    },
  );
  const text = await response.text();

  if (!response.ok) {
    const error = new Error(text || "WhatsApp OTP request failed");
    error.statusCode = response.status;
    throw error;
  }

  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (data?.error) {
    const error = new Error(JSON.stringify(data.error));
    error.statusCode = 502;
    throw error;
  }

  logger.info("WhatsApp OTP request accepted");
  return true;
};

const sendEmailOtp = async (email, otp) => {
  const normalizedEmail = normalizeEmail(email);

  if (!normalizedEmail) {
    const error = new Error("Email is not available");
    error.statusCode = 424;
    throw error;
  }

  const fromEmail =
    process.env.SMTP_FROM_EMAIL ||
    process.env.SMTP_FROM ||
    process.env.SMTP_USER ||
    process.env.SMTP_USERNAME;
  const fromName = process.env.SMTP_FROM_NAME || "Waqt Finance";

  logger.info("Email OTP request started");

  const sendFn = sendMailWithFallback || transporter.sendMail.bind(transporter);

  const info = await withTimeout(
    sendFn({
      from: `"${fromName}" <${fromEmail}>`,
      to: normalizedEmail,
      subject: "Your OTP - Waqt Finance",
      html: `
        <div style="max-width:600px;margin:auto;font-family:Arial;background:#f4f6f9;padding:20px">
          <div style="background:#fff;padding:30px;border-radius:10px;text-align:center">
            <h2 style="color:#1d3f8f;margin-bottom:10px">Waqt Finance</h2>
            <p style="font-size:16px">Your One-Time Password</p>
            <div style="font-size:34px;font-weight:bold;letter-spacing:8px;margin:20px 0;color:#000">${otp}</div>
            <p>This OTP is valid for <b>1 minute</b>.</p>
            <p style="font-size:12px;color:#888;margin-top:20px">If you did not request this, please ignore this email.</p>
          </div>
        </div>
      `,
      text: `Your Waqt Finance OTP is ${otp}. It is valid for 1 minute.`,
    }),
    MAIL_TIMEOUT_MS,
  );

  if (info.accepted?.length > 0) {
    logger.info("Email OTP request accepted");
    return true;
  }

  const error = new Error("Email was not accepted by SMTP server");
  error.statusCode = 502;
  throw error;
};

export const sendOTPService = async ({ phone, email }) => {
  const otpKey = getOtpKey({ phone, email });

  if (!otpKey) {
    const error = new Error("Phone or email is required");
    error.statusCode = 400;
    throw error;
  }

  const now = Date.now();
  if (!attemptStore[otpKey]) {
    attemptStore[otpKey] = { count: 0, firstAttempt: now, blockedUntil: null };
  }

  const userAttempt = attemptStore[otpKey];

  if (userAttempt.blockedUntil && now < userAttempt.blockedUntil) {
    const error = new Error("Too many attempts. Please try again later.");
    error.statusCode = 429;
    throw error;
  }

  if (userAttempt.blockedUntil && now > userAttempt.blockedUntil) {
    userAttempt.count = 0;
    userAttempt.blockedUntil = null;
    userAttempt.firstAttempt = now;
  }

  const RESEND_COOLDOWN_MS = 30 * 1000;
  if (userAttempt.lastSentAt && now - userAttempt.lastSentAt < RESEND_COOLDOWN_MS) {
    const waitSeconds = Math.ceil((RESEND_COOLDOWN_MS - (now - userAttempt.lastSentAt)) / 1000);
    const error = new Error(`Please wait ${waitSeconds}s before requesting another OTP.`);
    error.statusCode = 429;
    throw error;
  }

  if (userAttempt.count >= MAX_ATTEMPTS) {
    userAttempt.blockedUntil = now + BLOCK_DURATION_MS;
    const error = new Error("Maximum attempts reached. You are blocked for 15 minutes.");
    error.statusCode = 429;
    throw error;
  }

  userAttempt.count += 1;
  userAttempt.lastSentAt = now;

  const otp = Math.floor(100000 + Math.random() * 900000);
  const channels = [];
  const warnings = [];

  logger.info("OTP delivery started", {
    hasPhone: Boolean(phone),
    hasEmail: Boolean(email),
    hasWhatsAppAuthKey: Boolean(getWhatsAppAuthKey()),
  });

  getOtpKeys({ phone, email }).forEach((key) => {
    saveOtpForKey(key, otp, now + OTP_TTL_MS);
  });

  const deliveryTasks = [];

  if (phone && getWhatsAppAuthKey()) {
    deliveryTasks.push({
      channel: "WhatsApp",
      send: () => sendWhatsAppOtp(phone, otp),
    });
  }

  if (email && isSmtpConfigured()) {
    // If phone is also available, dispatch email in background so user doesn't wait on SMTP retries
    if (phone) {
      sendEmailOtp(email, otp)
        .then(() => logger.info("Background Email OTP delivered"))
        .catch((err) => logger.warn("Background Email OTP delivery failed:", err.message));
      channels.push("Email");
    } else {
      deliveryTasks.push({
        channel: "Email",
        send: () => sendEmailOtp(email, otp),
      });
    }
  } else if (email && !isSmtpConfigured()) {
    logger.warn("Email OTP skipped: SMTP not configured");
  }

  const results = await Promise.allSettled(
    deliveryTasks.map(({ send }) => send()),
  );

  logger.info("OTP delivery tasks settled", {
    taskCount: deliveryTasks.length,
  });

  results.forEach((result, index) => {
    const channel = deliveryTasks[index]?.channel || "OTP";

    if (result.status === "fulfilled") {
      channels.push(channel);
      return;
    }

    const message = result.reason?.message || "Delivery failed";
    warnings.push(`${channel} failed: ${message}`);
    logger.warn(`${channel} OTP failed:`, message);
  });

  if (channels.length === 0) {
    if (isLocalOtpDebugEnabled()) {
      logger.warn("OTP delivery failed over SMTP/WhatsApp, but returning debug OTP since local debug mode is enabled. Debug OTP:", otp);
      return {
        success: true,
        delivery: "debug",
        channels: ["debug"],
        ttl: Math.floor(OTP_TTL_MS / 1000),
        warning: warnings.join(" | ") || undefined,
        debugOtp: String(otp),
      };
    }
    getOtpKeys({ phone, email }).forEach((key) => {
      delete otpStore[key];
    });
    const error = new Error("OTP could not be delivered. Please check your email/mobile or try again.");
    error.statusCode = 502;
    error.details = warnings;
    throw error;
  }

  return {
    success: true,
    delivery: channels.length === 2 ? "both" : channels[0].toLowerCase(),
    channels,
    ttl: Math.floor(OTP_TTL_MS / 1000),
    warning: warnings.join(" | ") || undefined,
    debugOtp: isLocalOtpDebugEnabled() ? String(otp) : undefined,
  };
};

export const verifyOTPService = ({ phone, email, otp }) => {
  const otpKeys = getOtpKeys({ phone, email });
  const otpKey = otpKeys.find((key) => otpStore[key]);
  const record = otpKey ? otpStore[otpKey] : null;

  if (!record) {
    return false;
  }

  const now = Date.now();
  const activeOtps = Array.isArray(record.otps)
    ? record.otps.filter((entry) => now <= entry.expires)
    : record.otp && now <= record.expires
      ? [{ otp: record.otp, expires: record.expires }]
      : [];

  if (activeOtps.length === 0) {
    otpKeys.forEach((key) => {
      delete otpStore[key];
    });
    return "expired";
  }

  otpKeys.forEach((key) => {
    if (otpStore[key]) {
      otpStore[key].otps = activeOtps;
    }
  });

  const enteredOtp = String(otp || "").trim();
  const isValid = activeOtps.some((entry) => String(entry.otp) === enteredOtp);

  if (isValid) {
    otpKeys.forEach((key) => {
      delete otpStore[key];
    });

    otpKeys.forEach((key) => {
      if (attemptStore[key]) {
        attemptStore[key].count = 0;
        attemptStore[key].blockedUntil = null;
      }
    });
  }

  return isValid;
};
