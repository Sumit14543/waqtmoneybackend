import test from "node:test";
import assert from "node:assert/strict";
import { buildRepaymentApplicationFromCRM, fetchCrmRepaymentDetails } from "./repayment.service.js";

test("buildRepaymentApplicationFromCRM handles single disbursed CRM lead object", () => {
  const crmStatus = {
    sourceLeadId: "176",
    loanId: "LNWQTMN00176",
    statusCode: "disbursed",
    phone: "9764035668",
    customerName: "RAJ OMPRAKASH SHASTRI",
    disbursement: {
      disbursedAmount: 8820,
    },
    repayment: {
      totalAmount: 20900,
      balanceAmount: 20900,
      dueDate: "2026-06-01",
    },
  };

  const result = buildRepaymentApplicationFromCRM("LNWQTMN00176", null, crmStatus);
  assert.notEqual(result, null);
  assert.equal(result.loan_id, "LNWQTMN00176");
  assert.equal(result.full_name, "RAJ OMPRAKASH SHASTRI");
  assert.equal(result.disbursed_amount, 8820);
  assert.equal(result.outstanding_amount, 20900);
});

test("buildRepaymentApplicationFromCRM handles array of CRM leads and picks disbursed/overdue lead", () => {
  const crmStatusArray = [
    {
      sourceLeadId: "100",
      statusCode: "pending",
      phone: "9764035668",
    },
    {
      sourceLeadId: "176",
      loanId: "LNWQTMN00176",
      statusCode: "overdue",
      phone: "9764035668",
      customerName: "RAJ OMPRAKASH SHASTRI",
      disbursement: {
        disbursed_amount: 8820,
      },
      repayment: {
        totalAmount: 20900,
        balanceAmount: 20900,
      },
    },
  ];

  const result = buildRepaymentApplicationFromCRM("9764035668", null, crmStatusArray);
  assert.notEqual(result, null);
  assert.equal(result.loan_id, "LNWQTMN00176");
  assert.equal(result.full_name, "RAJ OMPRAKASH SHASTRI");
  assert.equal(result.disbursed_amount, 8820);
});

test("buildRepaymentApplicationFromCRM returns null and never leaks other customer lead when mobile does not match", () => {
  const crmStatusArray = [
    {
      sourceLeadId: "176",
      loanId: "LNWQTMN00176",
      statusCode: "disbursed",
      phone: "9764035668",
      customerName: "RAJ OMPRAKASH SHASTRI",
      disbursement: {
        disbursed_amount: 8820,
      },
      repayment: {
        totalAmount: 20900,
        balanceAmount: 20900,
      },
    },
  ];

  // Try looking up with an unrelated mobile number (e.g. 8081762523)
  const result = buildRepaymentApplicationFromCRM("8081762523", null, crmStatusArray);
  assert.equal(result, null);
});

test("buildRepaymentApplicationFromCRM extracts overdue CRM payload with pan_number and dpd_interest", () => {
  const crmStatus = {
    applicationId: "WAQT-MN-PD-006727",
    customerName: "ALICK HORE",
    phone: "7384443360",
    pan_number: "AWUPH8182J",
    sourceLeadId: "WAQTMN-PD-017151",
    sourceApplicationId: "WAQTMN-PD-017151",
    statusCode: "disbursed",
    disbursement: {
      loanId: "LNWQTMN06727",
      disbursedAmount: 4410,
      outstanding: 5800,
      status: "paid",
    },
    repayment: {
      loanId: "LNWQTMN06727",
      dueAmount: 5700,
      amountPaid: 0,
      outstanding: 5800,
      repaymentStatus: "Overdue",
      tenureDays: 13,
    },
  };

  const result = buildRepaymentApplicationFromCRM("WAQTMN-PD-017151", null, crmStatus);
  assert.notEqual(result, null);
  assert.equal(result.application_id, "WAQTMN-PD-017151");
  assert.equal(result.loan_id, "LNWQTMN06727");
  assert.equal(result.pan_number, "AWUPH8182J");
  assert.equal(result.disbursed_amount, 4410);
  assert.equal(result.outstanding_amount, 5800);
  assert.equal(result.dpd_interest, 100);
});

test("fetchCrmRepaymentDetails queries sourceApplicationId separately and falls back to sourceLeadId", async (t) => {
  const originalFetch = global.fetch;
  const originalApiKey = process.env.CRM_INTEGRATION_API_KEY;
  process.env.CRM_INTEGRATION_API_KEY = "test-crm-key";

  t.after(() => {
    global.fetch = originalFetch;
    if (originalApiKey === undefined) {
      delete process.env.CRM_INTEGRATION_API_KEY;
    } else {
      process.env.CRM_INTEGRATION_API_KEY = originalApiKey;
    }
  });

  const requestedUrls = [];
  global.fetch = async (url) => {
    const parsed = new URL(String(url));
    requestedUrls.push(parsed.searchParams.toString());

    // Fail if sourceLeadId and sourceApplicationId are sent together
    if (parsed.searchParams.has("sourceLeadId") && parsed.searchParams.has("sourceApplicationId")) {
      return new Response(JSON.stringify({ success: false, message: "Source lead tracking record not found." }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (parsed.searchParams.get("sourceApplicationId") === "WAQTMN-PD-017151") {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sourceApplicationId: "WAQTMN-PD-017151",
            sourceLeadId: "WAQTMN-PD-017151",
            statusCode: "disbursed",
            phone: "7384443360",
            customerName: "ALICK HORE",
            disbursement: { disbursedAmount: 4410, loanId: "LNWQTMN06727" },
            repayment: { dueAmount: 5700, outstanding: 5800, loanId: "LNWQTMN06727" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (parsed.searchParams.get("sourceLeadId") === "LEGACY-LEAD-1") {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            sourceLeadId: "LEGACY-LEAD-1",
            statusCode: "disbursed",
            phone: "9876543210",
            customerName: "LEGACY USER",
            disbursement: { disbursedAmount: 3000, loanId: "LNLEGACY1" },
            repayment: { dueAmount: 3500, outstanding: 3500, loanId: "LNLEGACY1" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(JSON.stringify({ success: false, message: "Source lead tracking record not found." }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  };

  const appIdResult = await fetchCrmRepaymentDetails("WAQTMN-PD-017151");
  assert.equal(appIdResult?.loan_id, "LNWQTMN06727");
  assert.equal(appIdResult?.outstanding_amount, 5800);

  const legacyResult = await fetchCrmRepaymentDetails("LEGACY-LEAD-1");
  assert.equal(legacyResult?.loan_id, "LNLEGACY1");
  assert.ok(requestedUrls.some((q) => q.includes("sourceApplicationId=LEGACY-LEAD-1") && !q.includes("sourceLeadId=")));
  assert.ok(requestedUrls.some((q) => q.includes("sourceLeadId=LEGACY-LEAD-1") && !q.includes("sourceApplicationId=")));
});
