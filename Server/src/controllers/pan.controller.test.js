import test from "node:test";
import assert from "node:assert/strict";
import {
  callCashfreePanApi,
  getCashfreeVerificationCredentials,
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
