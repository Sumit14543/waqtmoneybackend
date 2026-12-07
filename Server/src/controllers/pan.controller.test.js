import test from "node:test";
import assert from "node:assert/strict";
import {
  callCashfreePanApi,
  checkRateLimitBucket,
  getCashfreePanApiUrl,
  getCashfreeVerificationCredentials,
  incrementRateLimitBucket,
  parsePanApiResponse,
} from "./pan.controller.js";

test("parsePanApiResponse extracts Cashfree PAN 360 fields accurately", () => {
  const sampleResponse = {
    reference_id: 216990768,
    verification_id: "test_waqtmoney_1796108076",
    status: "VALID",
    message: "PAN verified successfully",
    pan: "OXYPS9565M",
    registered_name: "SWEETO SIBI",
    name_pan_card: "SWEETO SIBI",
    first_name: "SWEETO",
    last_name: "SIBI",
    type: "Individual or Person",
    gender: "Male",
    date_of_birth: "03-04-2000",
    masked_aadhaar_number: "44XXXXXXXX33",
    aadhaar_linked: true,
  };

  const parsed = parsePanApiResponse(sampleResponse);

  assert.equal(parsed.fullName, "SWEETO SIBI");
  assert.equal(parsed.dob, "2000-04-03");
  assert.equal(parsed.gender, "Male");
  assert.equal(parsed.aadhaarMasked, "44XXXXXXXX33");
});

test("callCashfreePanApi sends expected headers and parses VALID response", async () => {
  const prevId = process.env.CASHFREE_VERIFICATION_CLIENT_ID;
  const prevSecret = process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;

  process.env.CASHFREE_VERIFICATION_CLIENT_ID = "CF_TEST_CLIENT";
  process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = "cfsk_test_secret";

  try {
    let capturedRequest = null;
    const mockFetch = async (url, options) => {
      capturedRequest = { url, options };
      return new Response(
        JSON.stringify({
          status: "VALID",
          registered_name: "SWEETO SIBI",
          date_of_birth: "03-04-2000",
          gender: "Male",
          masked_aadhaar_number: "44XXXXXXXX33",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const creds = getCashfreeVerificationCredentials();
    assert.equal(creds.configured, true);

    const result = await callCashfreePanApi({
      pan: "OXYPS9565M",
      applicationId: "WAQTMN-PD-018066",
      fetchImpl: mockFetch,
    });

    assert.equal(result.success, true);
    assert.equal(result.parsed.fullName, "SWEETO SIBI");
    assert.equal(result.parsed.dob, "2000-04-03");
    assert.equal(result.parsed.aadhaarMasked, "44XXXXXXXX33");
    assert.equal(capturedRequest.options.headers["x-client-id"], "CF_TEST_CLIENT");
    assert.equal(capturedRequest.options.headers["x-client-secret"], "cfsk_test_secret");
    assert.equal(capturedRequest.options.headers["x-api-version"], "2024-12-01");

    const parsedBody = JSON.parse(capturedRequest.options.body);
    assert.equal(parsedBody.pan, "OXYPS9565M");
    assert.match(parsedBody.verification_id, /^WAQTMN-PD-018066_/);
  } finally {
    if (prevId === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_ID;
    else process.env.CASHFREE_VERIFICATION_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;
    else process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = prevSecret;
  }
});

test("getCashfreePanApiUrl switches /pan/advance to simple /pan endpoint by default", () => {
  const prevUrl = process.env.CASHFREE_VERIFICATION_PAN_URL;
  const prevFlag = process.env.CASHFREE_USE_PAN_360;

  try {
    process.env.CASHFREE_VERIFICATION_PAN_URL = "https://api.cashfree.com/verification/pan/advance";
    delete process.env.CASHFREE_USE_PAN_360;
    assert.equal(getCashfreePanApiUrl(), "https://api.cashfree.com/verification/pan");

    process.env.CASHFREE_USE_PAN_360 = "true";
    assert.equal(getCashfreePanApiUrl(), "https://api.cashfree.com/verification/pan/advance");
  } finally {
    if (prevUrl === undefined) delete process.env.CASHFREE_VERIFICATION_PAN_URL;
    else process.env.CASHFREE_VERIFICATION_PAN_URL = prevUrl;
    if (prevFlag === undefined) delete process.env.CASHFREE_USE_PAN_360;
    else process.env.CASHFREE_USE_PAN_360 = prevFlag;
  }
});

test("callCashfreePanApi supports Cashfree simple PAN API VALID and valid:false responses", async () => {
  const prevId = process.env.CASHFREE_VERIFICATION_CLIENT_ID;
  const prevSecret = process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;
  const prevUrl = process.env.CASHFREE_VERIFICATION_PAN_URL;

  process.env.CASHFREE_VERIFICATION_CLIENT_ID = "CF_TEST_CLIENT";
  process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = "cfsk_test_secret";
  process.env.CASHFREE_VERIFICATION_PAN_URL = "https://api.cashfree.com/verification/pan";

  try {
    let capturedUrl = "";
    const simpleValid = await callCashfreePanApi({
      pan: "OXYPS9565M",
      applicationId: "WAQTMN-PD-018066",
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return new Response(
          JSON.stringify({
            pan: "OXYPS9565M",
            type: "Individual",
            reference_id: 161,
            registered_name: "SWEETO SIBI",
            valid: true,
            pan_status: "VALID",
            message: "PAN verified successfully",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    assert.equal(capturedUrl, "https://api.cashfree.com/verification/pan");
    assert.equal(simpleValid.success, true);
    assert.equal(simpleValid.parsed.fullName, "SWEETO SIBI");

    const simpleInvalid = await callCashfreePanApi({
      pan: "ABCDE1234Z",
      applicationId: "WAQTMN-PD-000001",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            pan: "ABCDE1234Z",
            valid: false,
            pan_status: "INVALID",
            message: "PAN not found",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });

    assert.equal(simpleInvalid.success, false);
    assert.equal(simpleInvalid.invalidPan, true);

    let callCount = 0;
    const retryResult = await callCashfreePanApi({
      pan: "OXYPS9565M",
      applicationId: "WAQTMN-PD-018066",
      name: "SWEETO SIBI",
      fetchImpl: async (_url, options) => {
        callCount += 1;
        const body = JSON.parse(options.body);
        if (callCount === 1) {
          assert.ok(body.verification_id);
          return new Response(
            JSON.stringify({ message: "verification_id is not allowed", code: "invalid_request" }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        assert.equal(body.verification_id, undefined);
        assert.equal(body.pan, "OXYPS9565M");
        assert.equal(body.name, undefined);
        return new Response(
          JSON.stringify({ valid: true, pan_status: "VALID", registered_name: "SWEETO SIBI" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    assert.equal(callCount, 2);
    assert.equal(retryResult.success, true);
    assert.equal(retryResult.parsed.fullName, "SWEETO SIBI");

    let missingNameCalls = 0;
    const seenVerificationIds = new Set();
    const missingNameRetryResult = await callCashfreePanApi({
      pan: "MMTPS3832B",
      applicationId: "WAQTMN-PD-018200",
      fetchImpl: async (_url, options) => {
        missingNameCalls += 1;
        const body = JSON.parse(options.body);
        seenVerificationIds.add(body.verification_id);
        if (missingNameCalls === 1) {
          return new Response(
            JSON.stringify({ valid: true, pan_status: "VALID", registered_name: null }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ valid: true, pan_status: "VALID", registered_name: "ABHISHEK MANISH SINGH" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    assert.equal(missingNameCalls, 2);
    assert.equal(seenVerificationIds.size, 2);
    assert.equal(missingNameRetryResult.success, true);
    assert.equal(missingNameRetryResult.parsed.fullName, "ABHISHEK MANISH SINGH");
  } finally {
    if (prevId === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_ID;
    else process.env.CASHFREE_VERIFICATION_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;
    else process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.CASHFREE_VERIFICATION_PAN_URL;
    else process.env.CASHFREE_VERIFICATION_PAN_URL = prevUrl;
  }
});

test("callCashfreePanApi flags INVALID PAN status and 403 IP block separately", async () => {
  const prevId = process.env.CASHFREE_VERIFICATION_CLIENT_ID;
  const prevSecret = process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;

  process.env.CASHFREE_VERIFICATION_CLIENT_ID = "CF_TEST_CLIENT";
  process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = "cfsk_test_secret";

  try {
    const invalidResult = await callCashfreePanApi({
      pan: "ABCDE1234Z",
      applicationId: "WAQTMN-PD-000001",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ status: "INVALID", message: "PAN not found" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });

    assert.equal(invalidResult.success, false);
    assert.equal(invalidResult.invalidPan, true);

    const ipBlockedResult = await callCashfreePanApi({
      pan: "OXYPS9565M",
      applicationId: "WAQTMN-PD-000001",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: "ip_validation_failed",
            message: "IP not whitelisted. Your current ip is 1.2.3.4.",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        ),
    });

    assert.equal(ipBlockedResult.success, false);
    assert.equal(ipBlockedResult.ipBlocked, true);
  } finally {
    if (prevId === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_ID;
    else process.env.CASHFREE_VERIFICATION_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.CASHFREE_VERIFICATION_CLIENT_SECRET;
    else process.env.CASHFREE_VERIFICATION_CLIENT_SECRET = prevSecret;
  }
});

test("checkRateLimitBucket enforces per-PAN and per-mobile quotas across windows", () => {
  const buckets = new Map();
  const key = "pan:FCIPP2317A";
  const windowMs = 60 * 60 * 1000;
  const start = 1_700_000_000_000;

  assert.equal(checkRateLimitBucket(buckets, key, 2, windowMs, start).allowed, true);
  incrementRateLimitBucket(buckets, key, windowMs, start);

  assert.equal(checkRateLimitBucket(buckets, key, 2, windowMs, start + 1000).allowed, true);
  incrementRateLimitBucket(buckets, key, windowMs, start + 1000);

  const blocked = checkRateLimitBucket(buckets, key, 2, windowMs, start + 2000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter > 0);

  // Resets after window expires
  assert.equal(checkRateLimitBucket(buckets, key, 2, windowMs, start + windowMs + 1).allowed, true);
});
