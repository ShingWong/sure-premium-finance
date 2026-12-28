// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — documents package tests: versioned notices, immutability and reports.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import {
  NOTICE_TYPES,
  TEMPLATE_VERSION,
  renderCsv,
  renderNoticeFromSnapshot,
  renderReport,
  sanitizeCsvCell,
} from "../dist/index.js";

function snapshot() {
  return {
    companyId: "co_1",
    issuedAt: "2026-01-15T00:00:00.000Z",
    jurisdictionNotice: "Statutory disclosure under La. R.S. 9:3519 and related provisions.",
    contract: {
      id: "ct_1",
      contractNumber: "C-1001",
      jurisdictionCode: "US-LA",
      effectiveDate: "2026-01-01",
      firstDueDate: "2026-02-01",
      fundedAt: "2026-01-10T00:00:00.000Z",
      status: "active",
      installmentCount: 3,
      grossPremium: "1000.00",
      downPayment: "0.00",
      amountFinanced: "1000.00",
      docStampTax: "0.00",
      originationFee: "0.00",
      financeCharge: "36.00",
      totalOfPayments: "1036.00",
      apr: "0.2158",
      principalBalance: "900.00",
      unearnedInterest: "20.00",
    },
    agency: { id: "ag_1", agencyCode: "A1", name: "Agency One", stateCode: "LA" },
    borrower: { id: "br_1", borrowerCode: "B1", legalName: "Ada <Example>", borrowerType: "commercial", stateCode: "LA" },
    policies: [
      {
        policyNumber: "POL-88412093412",
        carrierName: "Carrier One",
        carrierCode: "C1",
        lineOfBusiness: "auto",
        effectiveDate: "2026-01-01",
        expirationDate: "2026-12-31",
        grossPremium: "1000.00",
        downPayment: "0.00",
      },
    ],
    installments: [
      { installmentNo: 1, dueDate: "2026-02-01", scheduledPrincipal: "330.00", scheduledInterest: "15.33", scheduledTotal: "345.33" },
      { installmentNo: 2, dueDate: "2026-03-01", scheduledPrincipal: "336.00", scheduledInterest: "11.33", scheduledTotal: "347.33" },
      { installmentNo: 3, dueDate: "2026-04-01", scheduledPrincipal: "334.00", scheduledInterest: "9.34", scheduledTotal: "343.34" },
    ],
    cure: {
      noticeMailedDate: "2026-01-15",
      effectiveNoticeDays: 10,
      cureDeadlineDate: "2026-01-25",
      earliestCancellationEffectiveDate: "2026-01-26",
      citation: "La. R.S. 9:3550(G)",
    },
    cancellation: {
      cancellationDate: "2026-01-26",
      unearnedInterestRefund: "20.00",
      netPayoffAmount: "925.00",
      cancellationFee: "25.00",
    },
    forwarding: { businessDaysCount: 5, latestForwardDate: "2026-02-02" },
  };
}

test("all six notice templates render deterministic escaped HTML with sha256", () => {
  for (const noticeType of NOTICE_TYPES) {
    const first = renderNoticeFromSnapshot(noticeType, TEMPLATE_VERSION, snapshot());
    const second = renderNoticeFromSnapshot(noticeType, TEMPLATE_VERSION, snapshot());
    assert.equal(first.html, second.html, noticeType);
    assert.equal(first.sha256, second.sha256, noticeType);
    assert.equal(first.sha256.length, 64);
    assert.equal(first.templateVersion, TEMPLATE_VERSION);
    assert.equal(first.noticeType, noticeType);
    assert.ok(first.html.includes("sure-document"));
    assert.ok(!first.html.includes("<script>"));
    if (noticeType === "intent_to_cancel") {
      assert.ok(first.html.includes("2026-01-25"));
      assert.ok(first.html.includes("2026-01-26"));
    }
    if (noticeType === "cancellation") {
      assert.ok(first.html.includes("Carrier Forward"));
      assert.ok(first.html.includes("2026-02-02"));
    }
  }
  assert.throws(() => renderNoticeFromSnapshot("bogus", TEMPLATE_VERSION, snapshot()));
  assert.throws(() => renderNoticeFromSnapshot("agreement", "9.9.9", snapshot()));
});

test("CSV projection neutralizes formula injection and quoting", () => {
  assert.equal(sanitizeCsvCell("=1+1"), "'=1+1");
  assert.equal(sanitizeCsvCell("+cmd"), "'+cmd");
  assert.equal(sanitizeCsvCell("-2+3"), "'-2+3");
  assert.equal(sanitizeCsvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(sanitizeCsvCell("a,b"), '"a,b"');
  assert.equal(sanitizeCsvCell('a"b'), '"a""b"');
  const csv = renderCsv([["name", "value"], ["=cmd", "safe"]]);
  assert.ok(csv.includes("'=cmd"));
  assert.ok(!/(^|\n)=cmd/.test(csv));
});

test("portfolio, aging and disbursement reports render json/html/csv", () => {
  const input = {
    companyId: "co_1",
    generatedAt: "2026-02-15T00:00:00.000Z",
    asOfDate: "2026-02-15",
    agencies: [{ id: "ag_1", name: "=Danger Agency" }],
    carriers: [{ id: "car_1", name: "Carrier One" }],
    contracts: [
      { id: "ct_1", agencyId: "ag_1", status: "active", principalBalance: { num: 900n, denom: 1n }, unearnedInterest: { num: 20n, denom: 1n } },
    ],
    policies: [
      { contractId: "ct_1", carrierId: "car_1", grossPremium: { num: 1000n, denom: 1n }, downPayment: { num: 0n, denom: 1n } },
    ],
    installments: [
      { contractId: "ct_1", installmentNo: 1, dueDate: "2026-02-01", scheduledTotal: { num: 34533n, denom: 100n }, paidPrincipal: { num: 0n, denom: 1n }, paidInterest: { num: 0n, denom: 1n }, status: "scheduled" },
    ],
    disbursements: [
      { id: "dsb_1", contractId: "ct_1", carrierId: "car_1", status: "pending", disbursementMethod: "ach", scheduledDate: "2026-02-01", amount: { num: 1000n, denom: 1n } },
    ],
  };
  for (const type of ["premium-finance:portfolio", "premium-finance:aging", "premium-finance:disbursements"]) {
    for (const format of ["json", "html", "csv"]) {
      const result = renderReport(type, format, input);
      assert.equal(result.reportType, type);
      assert.equal(result.format, format);
      assert.ok(result.content.length > 0);
      assert.equal(result.sha256.length, 64);
      if (format === "json") JSON.parse(result.content);
      if (format === "csv") {
        assert.ok(result.content.includes("'=Danger Agency") || type !== "premium-finance:portfolio");
      }
    }
  }
});


test("long Agreement notice preserves all disclosure lines and Power of Attorney", () => {
  const longSnapshot = snapshot();
  longSnapshot.jurisdictionNotice = Array.from(
    { length: 14 },
    (_, index) => `STATUTORY-DISCLOSURE-${index + 1}: ` + "Notice text for premium finance disclosure requirements. ".repeat(2),
  ).join(" ") + " FINAL-DISCLOSURE-END";
  longSnapshot.installments = Array.from({ length: 12 }, (_, index) => ({
    installmentNo: index + 1,
    dueDate: `2026-${String((index % 12) + 1).padStart(2, "0")}-15`,
    scheduledPrincipal: "83.33",
    scheduledInterest: "8.00",
    scheduledTotal: "91.33",
  }));
  const result = renderNoticeFromSnapshot("agreement", TEMPLATE_VERSION, longSnapshot);
  assert.ok(result.html.includes("Power of Attorney"));
  assert.ok(result.html.includes("FINAL-DISCLOSURE-END"));
  assert.ok(result.html.includes("STATUTORY-DISCLOSURE-1"));
  assert.ok(result.html.includes("STATUTORY-DISCLOSURE-14"));
});

test("document and report render benchmark (report-only)", () => {
  const inputs = NOTICE_TYPES.map((type) => ({ type, snap: snapshot() }));
  const reportInput = {
    companyId: "co_1",
    generatedAt: "2026-02-15T00:00:00.000Z",
    asOfDate: "2026-02-15",
    contracts: [{ id: "ct_1", agencyId: "ag_1", status: "active", principalBalance: { num: 900n, denom: 1n }, unearnedInterest: { num: 20n, denom: 1n } }],
    agencies: [{ id: "ag_1", name: "Agency One" }],
    carriers: [{ id: "car_1", name: "Carrier One" }],
    policies: [],
    installments: [],
    disbursements: [],
  };
  const samples = 25;
  for (let warm = 0; warm < 5; warm += 1) {
    for (const entry of inputs) renderNoticeFromSnapshot(entry.type, TEMPLATE_VERSION, entry.snap);
    renderReport("premium-finance:portfolio", "html", reportInput);
  }
  const times = [];
  for (let sample = 0; sample < samples; sample += 1) {
    const start = performance.now();
    for (const entry of inputs) renderNoticeFromSnapshot(entry.type, TEMPLATE_VERSION, entry.snap);
    renderReport("premium-finance:portfolio", "json", reportInput);
    renderReport("premium-finance:portfolio", "csv", reportInput);
    renderReport("premium-finance:portfolio", "html", reportInput);
    times.push((performance.now() - start) / (inputs.length + 3));
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  const max = times[times.length - 1];
  const cpu = cpus()[0]?.model ?? "unknown";
  console.log(
    `DOCUMENT_RENDER_BENCHMARK node=${process.version} cpu="${cpu}" samples=${samples} medianMs=${median.toFixed(3)} maxMs=${max.toFixed(3)}`,
  );
  assert.ok(median >= 0);
});
