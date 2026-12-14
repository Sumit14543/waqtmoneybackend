import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  checkActiveApplicationInCRM,
  decryptAadhaarNumber,
  extractCrmBlockPayload,
  submitLeadToCRM,
} from "./crm.service.js";
import { errorHandler } from "../middleware/error.middleware.js";
import { getAppSecret } from "../configs/secrets.js";

const encryptAadhaar = (value) => {
  const secret = getAppSecret();
  const key = crypto.createHash("sha256").update(secret).digest();
  const iv = crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return encrypted.toString("base64");
};

test("decryptAadhaarNumber decrypts encrypted aadhaar correctly", () => {
  const plainAadhaar = "123456789012";
  const encrypted = encryptAadhaar(plainAadhaar);
  
  assert.notEqual(encrypted, plainAadhaar);
  
  const decrypted = decryptAadhaarNumber(encrypted);
  assert.equal(decrypted, plainAadhaar);
});

test("decryptAadhaarNumber decrypts random IV encrypted aadhaar correctly", () => {
  const plainAadhaar = "555566667777";
  const secret = getAppSecret();
  const key = crypto.createHash("sha256").update(secret).digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainAadhaar, "utf8"), cipher.final()]);
  const formatted = `${iv.toString("hex")}:${encrypted.toString("base64")}`;

  const decrypted = decryptAadhaarNumber(formatted);
  assert.equal(decrypted, plainAadhaar);
});

test("decryptAadhaarNumber passes through plain 12-digit aadhaar numbers", () => {
  const plainAadhaar = "987654321012";
  const result = decryptAadhaarNumber(plainAadhaar);
  assert.equal(result, plainAadhaar);
});

test("decryptAadhaarNumber returns empty string for invalid aadhaar format", () => {
  assert.equal(decryptAadhaarNumber(""), "");
  assert.equal(decryptAadhaarNumber("123"), "");
  assert.equal(decryptAadhaarNumber("abcdefghijkl"), "");
  assert.equal(decryptAadhaarNumber(null), "");
});

test("extractCrmBlockPayload preserves RECENTLY_REJECTED metadata and exact message", () => {
  const extracted = extractCrmBlockPayload({
    statusCode: 200,
    data: {
      exists: true,
      blocked: true,
      reason: "RECENTLY_REJECTED",
      rejectedAt: "2026-10-15T10:00:00.000Z",
      reapplyAfter: "2027-01-15T10:00:00.000Z",
      cooldownMonths: 3,
      message: "Your previous loan application was rejected. You can reapply after 15 Jan 2027.",
    },
  });

  assert.deepEqual(extracted, {
    exists: true,
    blocked: true,
    reason: "RECENTLY_REJECTED",
    rejectedAt: "2026-10-15T10:00:00.000Z",
    reapplyAfter: "2027-01-15T10:00:00.000Z",
    cooldownMonths: 3,
    message: "Your previous loan application was rejected. You can reapply after 15 Jan 2027.",
  });
});

test("checkActiveApplicationInCRM calls POST /api/check-active-application and propagates RECENTLY_REJECTED 409", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.INTEGRATION_API_KEYS;
  const originalBypass = process.env.BYPASS_DUPLICATE_CHECK;
  process.env.INTEGRATION_API_KEYS = originalKey || "test-crm-key";
  process.env.BYPASS_DUPLICATE_CHECK = "false";

  const captured = [];
  globalThis.fetch = async (url, options = {}) => {
    captured.push({ url, method: options.method, body: JSON.parse(options.body || "{}") });
    return new Response(
      JSON.stringify({
        exists: true,
        blocked: true,
        reason: "RECENTLY_REJECTED",
        rejectedAt: "2026-10-15T10:00:00.000Z",
        reapplyAfter: "2027-01-15T10:00:00.000Z",
        cooldownMonths: 3,
        message: "Your previous loan application was rejected. You can reapply after 15 Jan 2027.",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    await assert.rejects(
      () =>
        checkActiveApplicationInCRM({
          phone: "9876543210",
          email: "user@example.com",
          pan: "ABCDE1234F",
        }),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(
          err.message,
          "Your previous loan application was rejected. You can reapply after 15 Jan 2027."
        );
        assert.equal(err.crmResponse.reason, "RECENTLY_REJECTED");
        assert.equal(err.crmResponse.blocked, true);
        assert.equal(err.crmResponse.reapplyAfter, "2027-01-15T10:00:00.000Z");
        assert.equal(err.crmResponse.cooldownMonths, 3);
        return true;
      }
    );

    assert.equal(captured[0].method, "POST");
    assert.ok(captured[0].url.endsWith("/api/check-active-application"));
    assert.deepEqual(captured[0].body, {
      phone: "9876543210",
      email: "user@example.com",
      pan: "ABCDE1234F",
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.INTEGRATION_API_KEYS;
    else process.env.INTEGRATION_API_KEYS = originalKey;
    if (originalBypass === undefined) delete process.env.BYPASS_DUPLICATE_CHECK;
    else process.env.BYPASS_DUPLICATE_CHECK = originalBypass;
  }
});

test("submitLeadToCRM preserves HTTP 409 message & cooldown payload from CRM leads endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.INTEGRATION_API_KEYS;
  const originalBypass = process.env.BYPASS_DUPLICATE_CHECK;
  process.env.INTEGRATION_API_KEYS = originalKey || "test-crm-key";
  process.env.BYPASS_DUPLICATE_CHECK = "false";

  globalThis.fetch = async (url) => {
    if (url.includes("/api/check-active-application")) {
      return new Response(JSON.stringify({ exists: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        success: false,
        exists: true,
        blocked: true,
        reason: "RECENTLY_REJECTED",
        rejectedAt: "2026-10-15T10:00:00.000Z",
        reapplyAfter: "2027-01-15T10:00:00.000Z",
        cooldownMonths: 3,
        message: "Your previous loan application was rejected. You can reapply after 15 Jan 2027.",
      }),
      { status: 409, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    await assert.rejects(
      () =>
        submitLeadToCRM({
          applicationId: "WAQTMN-PD-000123",
          phone: "9876543210",
          email: "user@example.com",
        }),
      (err) => {
        assert.equal(err.statusCode, 409);
        assert.equal(
          err.message,
          "Your previous loan application was rejected. You can reapply after 15 Jan 2027."
        );
        assert.equal(err.crmResponse.reason, "RECENTLY_REJECTED");
        assert.equal(err.crmResponse.exists, true);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.INTEGRATION_API_KEYS;
    else process.env.INTEGRATION_API_KEYS = originalKey;
    if (originalBypass === undefined) delete process.env.BYPASS_DUPLICATE_CHECK;
    else process.env.BYPASS_DUPLICATE_CHECK = originalBypass;
  }
});

test("errorHandler passes through CRM 409 message and cooldown fields in production", () => {
  const err = new Error("Application already exists");
  err.statusCode = 409;
  err.crmResponse = {
    success: false,
    exists: true,
    blocked: true,
    reason: "RECENTLY_REJECTED",
    rejectedAt: "2026-10-15T10:00:00.000Z",
    reapplyAfter: "2027-01-15T10:00:00.000Z",
    cooldownMonths: 3,
    message: "Your previous loan application was rejected. You can reapply after 15 Jan 2027.",
  };

  let statusOut = 0;
  let bodyOut = null;
  const res = {
    status(code) {
      statusOut = code;
      return this;
    },
    json(payload) {
      bodyOut = payload;
      return this;
    },
  };

  errorHandler(err, {}, res, () => {});
  assert.equal(statusOut, 409);
  assert.equal(bodyOut.exists, true);
  assert.equal(bodyOut.blocked, true);
  assert.equal(bodyOut.reason, "RECENTLY_REJECTED");
  assert.equal(bodyOut.reapplyAfter, "2027-01-15T10:00:00.000Z");
  assert.equal(
    bodyOut.message,
    "Your previous loan application was rejected. You can reapply after 15 Jan 2027."
  );
});
