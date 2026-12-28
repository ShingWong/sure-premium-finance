// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — Premium Finance internal workbench and pf_agent portal screens.

import { clear, h, replaceChildren, showNotification } from "@shing.wong/sure-ui";
import {
  addRationalText,
  apiGet,
  apiSend,
  errorCode,
  errorReason,
  errorText,
  hasAction,
  moneyText,
  rateText,
  rationalToDecimal,
  type SessionData,
} from "./client.js";
import GeneratedForm from "./generated/form.js";
import GeneratedTable from "./generated/data-table.js";

export const SCREEN_IDS = Object.freeze([
  "vertical:premium-finance:overview",
  "vertical:premium-finance:quotes",
  "vertical:premium-finance:contracts",
  "vertical:premium-finance:disbursements",
  "vertical:premium-finance:notices-queue",
  "vertical:premium-finance:directory",
  "vertical:premium-finance:reports",
  "vertical:premium-finance:admin",
]);

export const SCREEN_TITLES: Readonly<Record<string, string>> = Object.freeze({
  "vertical:premium-finance:overview": "Overview",
  "vertical:premium-finance:quotes": "Quotes & Calculator",
  "vertical:premium-finance:contracts": "Contracts & Servicing",
  "vertical:premium-finance:disbursements": "Carrier Disbursements",
  "vertical:premium-finance:notices-queue": "Public Submissions",
  "vertical:premium-finance:directory": "Directory",
  "vertical:premium-finance:reports": "Reports",
  "vertical:premium-finance:admin": "Administration",
});

export const PORTAL_SCREEN_IDS = Object.freeze([
  "vertical:premium-finance:quotes",
  "vertical:premium-finance:contracts",
  "vertical:premium-finance:reports",
]);

export const NOTICE_TYPE_OPTIONS = Object.freeze([
  "agreement",
  "notice_of_acceptance",
  "coupon_sheet",
  "intent_to_cancel",
  "cancellation",
  "reinstatement_request",
]);

export interface ScreenContext {
  readonly session: SessionData;
  readonly portal: boolean;
  readonly notify?: (message: string, isError?: boolean) => void;
  readonly onRoute?: (screen: string) => void;
}

export interface ScreenHandle {
  readonly element: HTMLElement;
  readonly destroy?: () => void;
}

type Rec = Record<string, any>;
type TableCell = Node | string | number | null | undefined;

export function notify(ctx: ScreenContext, message: string, isError = false): void {
  if (ctx.notify) {
    ctx.notify(message, isError);
    return;
  }
  showNotification({ id: `pf-toast-${Date.now()}`, mode: "toast", message, level: isError ? "error" : "success" });
}

function errorBox(error: unknown): HTMLElement {
  return h("div", { class: "pf-error", role: "alert" }, errorText(error));
}

function empty(text: string): HTMLElement {
  return h("p", { class: "pf-muted" }, text);
}

export function tableBlock(id: string, columns: readonly { readonly label: string; readonly numeric?: boolean }[], rows: readonly (readonly TableCell[])[]): HTMLElement {
  const table = h("table", null, h("thead", null, h("tr", null, ...columns.map((column) => h("th", { class: column.numeric ? "pf-num" : undefined }, column.label)))));
  const body = h("tbody", null);
  if (rows.length === 0) {
    body.append(h("tr", null, h("td", { colspan: String(columns.length) }, "No records.")));
  } else {
    for (const row of rows) {
      body.append(h("tr", null, ...row.map((cell, index) => h("td", { class: columns[index]?.numeric ? "pf-num" : undefined }, cell ?? "—"))));
    }
  }
  table.append(body);
  return h("div", { id, class: "pf-table-wrap" }, table);
}

function labeledInput(options: {
  readonly id: string;
  readonly label: string;
  readonly type?: string;
  readonly value?: string | number;
  readonly name?: string;
  readonly required?: boolean;
  readonly min?: string;
  readonly max?: string;
  readonly step?: string;
  readonly placeholder?: string;
  readonly autocomplete?: string;
  readonly disabled?: boolean;
  readonly readonly?: boolean;
}): { readonly field: HTMLElement; readonly input: HTMLInputElement } {
  const input = h("input", {
    id: options.id,
    name: options.name ?? options.id,
    type: options.type ?? "text",
    ...(options.value !== undefined ? { value: String(options.value) } : {}),
    ...(options.required ? { required: true } : {}),
    ...(options.min !== undefined ? { min: options.min } : {}),
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(options.step !== undefined ? { step: options.step } : {}),
    ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
    ...(options.autocomplete !== undefined ? { autocomplete: options.autocomplete } : {}),
    ...(options.disabled ? { disabled: true } : {}),
    ...(options.readonly ? { readonly: true } : {}),
  }) as HTMLInputElement;
  return {
    field: h("div", { class: "pf-field" }, h("label", { for: options.id }, options.label), input),
    input,
  };
}

function labeledSelect(options: {
  readonly id: string;
  readonly label: string;
  readonly options: readonly (string | { readonly value: string; readonly label: string })[];
  readonly value?: string;
  readonly disabled?: boolean;
}): { readonly field: HTMLElement; readonly select: HTMLSelectElement } {
  const select = h("select", {
    id: options.id,
    name: options.id,
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.disabled ? { disabled: true } : {}),
  }) as HTMLSelectElement;
  for (const entry of options.options) {
    const value = typeof entry === "string" ? entry : entry.value;
    const label = typeof entry === "string" ? entry : entry.label;
    select.append(h("option", { value }, label));
  }
  if (options.value !== undefined) select.value = options.value;
  return {
    field: h("div", { class: "pf-field" }, h("label", { for: options.id }, options.label), select),
    select,
  };
}

function labeledTextarea(options: {
  readonly id: string;
  readonly label: string;
  readonly value?: string;
  readonly rows?: number;
}): { readonly field: HTMLElement; readonly input: HTMLTextAreaElement } {
  const input = h("textarea", {
    id: options.id,
    name: options.id,
    rows: String(options.rows ?? 4),
  }, options.value ?? "") as HTMLTextAreaElement;
  return {
    field: h("div", { class: "pf-field" }, h("label", { for: options.id }, options.label), input),
    input,
  };
}

function makeButton(label: string, options: {
  readonly id?: string;
  readonly secondary?: boolean;
  readonly danger?: boolean;
  readonly type?: "button" | "submit";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
} = {}): HTMLButtonElement {
  const classes = ["pf-button"];
  if (options.secondary) classes.push("pf-button-secondary");
  if (options.danger) classes.push("pf-button-danger");
  return h("button", {
    ...(options.id ? { id: options.id } : {}),
    class: classes.join(" "),
    type: options.type ?? "button",
    ...(options.disabled ? { disabled: true } : {}),
    ...(options.onClick ? { onclick: options.onClick } : {}),
  }, label) as HTMLButtonElement;
}

function value(input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): string {
  return input.value.trim();
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function asNumberList(rows: readonly Rec[]): Rec[] {
  return [...(rows ?? [])];
}

function parseReportJson(data: Rec): Rec {
  if (typeof data?.content === "string") {
    try {
      return JSON.parse(data.content) as Rec;
    } catch {
      return {};
    }
  }
  return (data?.report ?? data) as Rec;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

async function mountOverview(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const [contracts, disbursements, paymentNotices] = await Promise.all([
    apiGet<{ contracts: Rec[] }>("/api/v/premium-finance/contracts").then((r) => r.contracts ?? []).catch(() => []),
    hasAction(session, "premium-finance:disbursement:read")
      ? apiGet<{ disbursements: Rec[] }>("/api/v/premium-finance/disbursements").then((r) => r.disbursements ?? []).catch(() => [])
      : Promise.resolve([]),
    hasAction(session, "premium-finance:payment:read")
      ? apiGet<{ paymentNotices: Rec[] }>("/api/v/premium-finance/payment-notices").then((r) => r.paymentNotices ?? []).catch(() => [])
      : Promise.resolve([]),
  ]);
  const activeContracts = contracts.filter((row) => row.status === "active").length;
  const delinquent = contracts.filter((row) => row.status === "delinquent" || row.status === "notice_of_intent").length;
  const pendingDisbursements = disbursements.filter((row) => row.status === "pending" || row.status === "approved").length;
  const openNotices = paymentNotices.filter((row) => row.status === "received" || row.status === "verified").length;
  let principalReceivable = "0.00";
  let unearnedInterest = "0.00";
  for (const contract of contracts) {
    principalReceivable = addRationalText(principalReceivable, contract.principalBalance);
    unearnedInterest = addRationalText(unearnedInterest, contract.unearnedInterest);
  }
  const kpi = (id: string, label: string, display: string) =>
    h("div", { class: "pf-kpi", "data-kpi": id },
      h("div", { class: "pf-kpi-label" }, label),
      h("div", { class: "pf-kpi-value pf-num" }, display),
    );
  const kpis = h("div", { id: "pf-overview-kpis", class: "pf-grid" },
    kpi("active-contracts", "Active Contracts", String(activeContracts)),
    kpi("principal-receivable", "Principal Receivable", `$${principalReceivable}`),
    kpi("unearned-interest", "Unearned Interest", `$${unearnedInterest}`),
    kpi("delinquent-itc", "Delinquent / ITC Count", String(delinquent)),
    kpi("pending-disbursements", "Pending Disbursements", hasAction(session, "premium-finance:disbursement:read") ? String(pendingDisbursements) : "—"),
    kpi("open-payment-notices", "Open Payment Notices", hasAction(session, "premium-finance:payment:read") ? String(openNotices) : "—"),
  );
  const jurisdictions = ["US-LA", "US-MS", "US-TX", "US-FL"];
  const jurisdictionRows = jurisdictions.map((code) => [
    code,
    contracts.filter((row) => row.jurisdictionCode === code).length,
  ]);
  const totalRow = ["Total", contracts.length];
  const breakdown = tableBlock(
    "pf-overview-jurisdictions",
    [{ label: "Jurisdiction" }, { label: "Contracts", numeric: true }],
    [...jurisdictionRows, totalRow],
  );
  const quickLinks = h("div", { class: "pf-row" },
    h("a", { class: "pf-button pf-button-secondary", href: "#vertical:premium-finance:quotes" }, "Quotes & Calculator"),
    h("a", { class: "pf-button pf-button-secondary", href: "#vertical:premium-finance:contracts" }, "Contracts & Servicing"),
    h("a", { class: "pf-button pf-button-secondary", href: "#vertical:premium-finance:reports" }, "Reports"),
  );
  replaceChildren(
    root,
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Portfolio Overview"),
      h("p", { class: "pf-muted" }, `Total contracts: ${contracts.length}`),
      kpis,
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Jurisdiction Breakdown"),
      breakdown,
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Quick Links"),
      quickLinks,
    ),
  );
}

// ---------------------------------------------------------------------------
// Quotes & Calculator
// ---------------------------------------------------------------------------

interface QuoteFormControls {
  readonly jurisdiction: HTMLSelectElement;
  readonly borrowerType: HTMLSelectElement;
  readonly effectiveDate: HTMLInputElement;
  readonly effectiveYear: HTMLSelectElement;
  readonly grossPremium: HTMLInputElement;
  readonly downPayment: HTMLInputElement;
  readonly installments: HTMLInputElement;
  readonly rate: HTMLInputElement;
  readonly originationFee: HTMLInputElement;
  readonly feeMode: HTMLSelectElement;
  readonly flClassification: HTMLSelectElement;
  readonly taxableObligation: HTMLInputElement;
  readonly agency: HTMLSelectElement;
  readonly borrower: HTMLSelectElement;
  readonly genericAck: HTMLInputElement;
}

function buildQuoteInput(controls: QuoteFormControls): Rec {
  const jurisdictionCode = controls.jurisdiction.value;
  const input: Rec = {
    jurisdictionCode,
    effectiveYear: controls.effectiveYear.value === "2027" ? 2027 : 2026,
    effectiveDate: controls.effectiveDate.value || `${controls.effectiveYear.value}-02-01`,
    borrowerType: controls.borrowerType.value,
    grossPremium: controls.grossPremium.value,
    downPayment: controls.downPayment.value || "0.00",
    installmentCount: Number(controls.installments.value || "6"),
    requestedAnnualRate: controls.rate.value,
    originationFee: controls.originationFee.value || "0.00",
    originationFeeMode: controls.feeMode.value,
    executionMode: "production",
  };
  if (jurisdictionCode === "US-FL") {
    input.instrumentClassification = controls.flClassification.value;
    if (controls.flClassification.value === "taxable_written_obligation") {
      input.taxableObligation = controls.taxableObligation.value || controls.grossPremium.value;
      input.docStampTaxMode = "financed";
    }
  }
  if (jurisdictionCode === "US-GENERIC") {
    input.executionMode = "controlled_preview";
    input.allowProvisionalRules = true;
    input.genericConfig = {
      approvedConfigAcknowledged: controls.genericAck.checked,
      calculationMethod: "actuarial",
      maxAnnualRate: "0.25",
      originationFeeCap: "100.00",
      delinquencyGraceDays: 5,
      delinquencyPercentRate: "0.05",
      delinquencyMinFlat: "10.00",
      delinquencyPersonalMaxFlat: "50.00",
      delinquencyCommercialMaxFlat: null,
      cancellationFeeCap: "100.00",
      nsfFeeCap: "50.00",
      intentToCancelDays: 10,
      refundMethod: "actuarial",
      refundDeMinimis: "1.00",
    };
  }
  return input;
}

async function mountQuotes(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const [agencyData, borrowerData, carrierData, quoteData] = await Promise.all([
    hasAction(session, "premium-finance:agency:read")
      ? apiGet<{ agencies: Rec[] }>("/api/v/premium-finance/agencies").then((r) => r.agencies ?? []).catch(() => [])
      : Promise.resolve([]),
    hasAction(session, "premium-finance:quote:read")
      ? apiGet<{ borrowers: Rec[] }>("/api/v/premium-finance/borrowers").then((r) => r.borrowers ?? []).catch(() => [])
      : Promise.resolve([]),
    hasAction(session, "premium-finance:policy:read")
      ? apiGet<{ carriers: Rec[] }>("/api/v/premium-finance/carriers").then((r) => r.carriers ?? []).catch(() => [])
      : Promise.resolve([]),
    apiGet<{ quotes: Rec[] }>("/api/v/premium-finance/quotes").then((r) => r.quotes ?? []).catch(() => []),
  ]);
  const agencies = agencyData;
  const borrowers = borrowerData;
  const carriers = carrierData;
  let currentQuotes = quoteData;
  let currentCalculation: Rec | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const jurisdiction = labeledSelect({
    id: "pf-quote-jurisdiction",
    label: "Jurisdiction",
    options: ["US-LA", "US-MS", "US-TX", "US-FL", "US-GENERIC"],
    value: "US-FL",
  });
  const borrowerType = labeledSelect({
    id: "pf-quote-borrower-type",
    label: "Borrower type",
    options: ["personal", "commercial"],
    value: "personal",
  });
  const effectiveDate = labeledInput({ id: "pf-quote-effective-date", label: "Effective date", type: "date", value: "2026-08-15" });
  const effectiveYear = labeledSelect({
    id: "pf-quote-effective-year",
    label: "Effective year",
    options: ["2026", "2027"],
    value: "2026",
  });
  const grossPremium = labeledInput({ id: "pf-quote-gross-premium", label: "Gross premium", value: "800000.00" });
  const downPayment = labeledInput({ id: "pf-quote-down-payment", label: "Down payment", value: "0.00" });
  const installments = labeledInput({ id: "pf-quote-installments", label: "Installments", type: "number", value: "12", min: "1", max: "48" });
  const rate = labeledInput({ id: "pf-quote-rate", label: "Requested annual rate", value: "0.12" });
  const originationFee = labeledInput({ id: "pf-quote-origination-fee", label: "Origination fee", value: "20.00" });
  const feeMode = labeledSelect({
    id: "pf-quote-fee-mode",
    label: "Fee financing election",
    options: [
      { value: "upfront", label: "Upfront" },
      { value: "financed", label: "Financed" },
    ],
    value: "financed",
  });
  const flClassification = labeledSelect({
    id: "pf-quote-fl-classification",
    label: "Florida instrument classification",
    options: [
      { value: "exempt_instrument", label: "Exempt instrument" },
      { value: "taxable_written_obligation", label: "Taxable written obligation" },
      { value: "non_fl_execution", label: "Non-FL execution" },
    ],
    value: "taxable_written_obligation",
  });
  const taxableObligation = labeledInput({
    id: "pf-quote-taxable-obligation",
    label: "FL taxable obligation",
    value: "800000.00",
  });
  const agency = labeledSelect({
    id: "pf-quote-agency",
    label: "Agency",
    options: agencies.length > 0 ? agencies.map((row) => ({ value: String(row.id), label: `${row.agencyCode ?? ""} — ${row.name ?? row.id}` })) : ["No agency available"],
    ...(agencies.length > 0 ? { value: String(agencies[0]!.id) } : {}),
  });
  const borrower = labeledSelect({
    id: "pf-quote-borrower",
    label: "Borrower",
    options: [{ value: "", label: "— none —" }, ...borrowers.map((row) => ({ value: String(row.id), label: `${row.borrowerCode ?? ""} — ${row.legalName ?? row.id}` }))],
    value: borrowers.length > 0 ? String(borrowers[0]!.id) : "",
  });
  const genericAckField = labeledInput({
    id: "pf-quote-generic-ack",
    label: "US-GENERIC controlled preview acknowledgement",
    type: "checkbox",
    value: "true",
  });
  const genericAck = genericAckField.input;
  genericAck.checked = true;
  const controls: QuoteFormControls = {
    jurisdiction: jurisdiction.select,
    borrowerType: borrowerType.select,
    effectiveDate: effectiveDate.input,
    effectiveYear: effectiveYear.select,
    grossPremium: grossPremium.input,
    downPayment: downPayment.input,
    installments: installments.input,
    rate: rate.input,
    originationFee: originationFee.input,
    feeMode: feeMode.select,
    flClassification: flClassification.select,
    taxableObligation: taxableObligation.input,
    agency: agency.select,
    borrower: borrower.select,
    genericAck,
  };
  const summary = h("div", { id: "pf-regz-summary", class: "pf-panel pf-stack", "aria-live": "polite" }, empty("Run a calculation to preview Reg Z disclosures."));
  const warning = h("div", { id: "pf-quote-generic-warning", class: "pf-badge pf-badge-warning", role: "status" }, "US-GENERIC controlled preview: not approved for production.");
  warning.hidden = true;
  const saveButton = makeButton("Save Quote", { id: "pf-quote-save", secondary: false, disabled: true });
  const calculateButton = makeButton("Calculate", { id: "pf-quote-calculate", type: "submit" });
  const form = h("form", { id: "pf-quote-calc-form", class: "pf-panel pf-stack", novalidate: true },
    h("h2", null, "Quote Calculator"),
    warning,
    h("div", { class: "pf-form-grid" },
      jurisdiction.field,
      borrowerType.field,
      effectiveDate.field,
      effectiveYear.field,
      grossPremium.field,
      downPayment.field,
      installments.field,
      rate.field,
      originationFee.field,
      feeMode.field,
      flClassification.field,
      taxableObligation.field,
      agency.field,
      borrower.field,
      genericAckField.field,
    ),
    h("div", { class: "pf-row" }, calculateButton, saveButton),
  );
  const quoteTableHost = h("div", { class: "pf-stack" });

  const updateVisibility = () => {
    const code = jurisdiction.select.value;
    warning.hidden = code !== "US-GENERIC";
    const showFl = code === "US-FL";
    (flClassification.field as HTMLElement).hidden = !showFl;
    (taxableObligation.field as HTMLElement).hidden = !showFl || flClassification.select.value !== "taxable_written_obligation";
  };

  const renderSummary = (result: Rec) => {
    currentCalculation = result;
    const schedule: Rec[] = Array.isArray(result.installmentSchedule) ? result.installmentSchedule : [];
    const rows = schedule.map((row) => [
      String(row.installmentNo ?? ""),
      String(row.dueDate ?? ""),
      moneyText(row.scheduledPrincipal),
      moneyText(row.scheduledInterest),
      moneyText(row.scheduledTotal),
    ]);
    const line = (label: string, text: string) => h("div", { class: "pf-row" }, h("strong", null, label), h("span", { class: "pf-num" }, text));
    const docs: HTMLElement[] = [];
    if (jurisdiction.select.value === "US-GENERIC") {
      docs.push(h("div", { class: "pf-badge pf-badge-warn", role: "note" }, "Controlled-preview generic rules — legal approval required before production use."));
    }
    docs.push(
      h("div", { class: "pf-stack" },
        line("Amount Financed", `$${moneyText(result.regZAmountFinanced)}`),
        line("Finance Charge", `$${moneyText(result.totalFinanceCharge)}`),
        line("Total of Payments", `$${moneyText(result.totalScheduledPayments)}`),
        line("APR", rateText(result.disclosedApr)),
        line("Documentary Stamp Tax", `$${moneyText(result.docStampTax?.taxAmount)}`),
        line("Origination Fee", `$${moneyText(result.originationFee)}`),
        line("Due at Signing", `$${moneyText(result.dueAtSigning)}`),
        line("Contract Principal", `$${moneyText(result.contractPrincipal)}`),
        line("Rule Version", String(result.ruleVersion ?? "")),
      ),
      h("h3", null, "Installment Preview"),
      tableBlock("pf-quote-installments-preview", [
        { label: "#", numeric: true },
        { label: "Due date" },
        { label: "Principal", numeric: true },
        { label: "Interest", numeric: true },
        { label: "Total", numeric: true },
      ], rows),
    );
    replaceChildren(summary, ...docs);
    saveButton.disabled = false;
  };

  const calculate = async () => {
    updateVisibility();
    try {
      const result = await apiSend<Rec>("POST", "/api/v/premium-finance/quotes/calculate", buildQuoteInput(controls), { idempotencyKey: false });
      renderSummary(result.quote ?? result);
    } catch (error) {
      currentCalculation = null;
      saveButton.disabled = true;
      replaceChildren(summary, errorBox(error));
    }
  };

  const scheduleCalculate = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void calculate(), 180);
  };
  form.addEventListener("input", scheduleCalculate);
  form.addEventListener("change", scheduleCalculate);
  jurisdiction.select.addEventListener("change", () => {
    updateVisibility();
    scheduleCalculate();
  });
  flClassification.select.addEventListener("change", () => {
    updateVisibility();
    scheduleCalculate();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (debounceTimer) clearTimeout(debounceTimer);
    void calculate();
  });

  const refreshQuotes = async () => {
    try {
      const result = await apiGet<{ quotes: Rec[] }>("/api/v/premium-finance/quotes");
      currentQuotes = result.quotes ?? [];
    } catch (error) {
      notify(ctx, errorText(error), true);
    }
    renderQuoteTable();
  };

  const renderQuoteTable = () => {
    const canConvertQuote = !ctx.portal && hasAction(session, "premium-finance:contract:write");
    const rows = currentQuotes.map((quote) => {
      const canConvert = canConvertQuote && quote.status === "quoted";
      const cells: TableCell[] = [
        String(quote.quoteNumber ?? quote.id ?? ""),
        String(quote.jurisdictionCode ?? ""),
        String(quote.effectiveYear ?? ""),
        `$${moneyText(quote.grossPremium)}`,
        `$${moneyText(quote.amountFinanced)}`,
        rateText(quote.apr),
        String(quote.status ?? ""),
      ];
      if (canConvert) {
        const convertButton = makeButton("Convert to Contract", {
          id: `pf-convert-quote-${quote.id}`,
          secondary: true,
          onClick: () => void convertQuote(quote),
        });
        cells.push(convertButton);
      }
      return cells;
    });
    const columns = [
      { label: "Quote" },
      { label: "Jurisdiction" },
      { label: "Year", numeric: true },
      { label: "Gross Premium", numeric: true },
      { label: "Amount Financed", numeric: true },
      { label: "APR", numeric: true },
      { label: "Status" },
      ...(canConvertQuote ? [{ label: "Actions" }] : []),
    ];
    replaceChildren(
      quoteTableHost,
      h("h2", null, "Quotes"),
      tableBlock("pf-quotes-table", columns, rows),
    );
  };

  const convertQuote = async (quote: Rec) => {
    if (carriers.length === 0) {
      notify(ctx, "A carrier is required before converting a quote.", true);
      return;
    }
    const year = Number(quote.effectiveYear ?? 2026);
    const suffix = String(Date.now()).slice(-6);
    try {
      await apiSend("POST", `/api/v/premium-finance/quotes/${encodeURIComponent(String(quote.id))}/convert`, {
        contractNumber: `UI-C-${suffix}`,
        policies: [
          {
            carrierId: String(carriers[0]!.id),
            policyNumber: `UI-POL-${suffix}`,
            lineOfBusiness: "commercial_auto",
            effectiveDate: `${year}-01-01`,
            expirationDate: `${year}-12-31`,
            grossPremium: quote.grossPremium,
            downPayment: quote.downPayment,
            minimumEarnedPct: "0",
          },
        ],
      });
      notify(ctx, "Quote converted to a draft contract.");
      await refreshQuotes();
    } catch (error) {
      notify(ctx, errorText(error), true);
    }
  };

  saveButton.addEventListener("click", () => {
    void (async () => {
      if (!currentCalculation) return;
      const agencyValue = controls.agency.value;
      if (!agencyValue) {
        notify(ctx, "Select an agency before saving the quote.", true);
        return;
      }
      const body = {
        ...buildQuoteInput(controls),
        agencyId: agencyValue,
        ...(controls.borrower.value ? { borrowerId: controls.borrower.value } : {}),
        quoteNumber: `UI-Q-${String(Date.now()).slice(-8)}`,
      };
      try {
        const saved = await apiSend<Rec>("POST", "/api/v/premium-finance/quotes", body, { idempotencyKey: false });
        notify(ctx, `Quote saved: ${String(saved.quoteNumber ?? saved.id ?? "")}`);
        await refreshQuotes();
      } catch (error) {
        notify(ctx, errorText(error), true);
      }
    })();
  });

  renderQuoteTable();
  updateVisibility();
  replaceChildren(
    root,
    form,
    summary,
    h("section", { class: "pf-panel pf-stack" }, quoteTableHost),
  );
  void calculate();
}

// ---------------------------------------------------------------------------
// Contracts & Servicing
// ---------------------------------------------------------------------------

interface ContractDetailState {
  contract: Rec;
  policies: Rec[];
  installments: Rec[];
  notices: Rec[];
  auths: Rec[];
  activeTab: string;
  lastEventId: string | null;
}

function fieldText(contract: Rec, key: string, money = false, rate = false): string {
  const raw = contract[key];
  if (money) return `$${moneyText(raw)}`;
  if (rate) return rateText(raw);
  if (raw === null || raw === undefined) return "—";
  return String(raw);
}

async function mountContracts(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const [agencyData, carrierData] = await Promise.all([
    hasAction(session, "premium-finance:agency:read")
      ? apiGet<{ agencies: Rec[] }>("/api/v/premium-finance/agencies").then((r) => r.agencies ?? []).catch(() => [])
      : Promise.resolve([]),
    hasAction(session, "premium-finance:policy:read")
      ? apiGet<{ carriers: Rec[] }>("/api/v/premium-finance/carriers").then((r) => r.carriers ?? []).catch(() => [])
      : Promise.resolve([]),
  ]);
  const agencies = agencyData;
  const carriers = carrierData;
  const agencyName = new Map(agencies.map((row) => [String(row.id), String(row.name ?? row.id)]));

  const filterStatus = labeledSelect({
    id: "pf-contract-filter-status",
    label: "Status filter",
    options: [
      { value: "", label: "All statuses" },
      { value: "draft", label: "Draft" },
      { value: "pending_funding", label: "Pending funding" },
      { value: "active", label: "Active" },
      { value: "delinquent", label: "Delinquent" },
      { value: "notice_of_intent", label: "Notice of intent" },
      { value: "cancelled", label: "Cancelled" },
      { value: "paid_off", label: "Paid off" },
    ],
    value: "",
  });
  const filterJurisdiction = labeledSelect({
    id: "pf-contract-filter-jurisdiction",
    label: "Jurisdiction filter",
    options: [
      { value: "", label: "All jurisdictions" },
      { value: "US-LA", label: "US-LA" },
      { value: "US-MS", label: "US-MS" },
      { value: "US-TX", label: "US-TX" },
      { value: "US-FL", label: "US-FL" },
    ],
    value: "",
  });
  const filterAgency = labeledSelect({
    id: "pf-contract-filter-agency",
    label: "Agency filter",
    options: [{ value: "", label: "All agencies" }, ...agencies.map((row) => ({ value: String(row.id), label: String(row.name ?? row.id) }))],
    value: "",
  });
  const listHost = h("div", { class: "pf-stack" });
  const detailHost = h("div", { id: "pf-contract-detail", class: "pf-panel pf-stack" }, empty("Select a contract to view details."));
  let contracts: Rec[] = [];
  let detailState: ContractDetailState | null = null;
  let filterDebounce: ReturnType<typeof setTimeout> | undefined;

  const loadContracts = async () => {
    try {
      const query: Rec = {};
      if (filterStatus.select.value) query.status = filterStatus.select.value;
      if (filterAgency.select.value) query.agencyId = filterAgency.select.value;
      const result = await apiGet<{ contracts: Rec[] }>("/api/v/premium-finance/contracts", query);
      const jurisdiction = filterJurisdiction.select.value;
      contracts = (result.contracts ?? []).filter((row) => !jurisdiction || row.jurisdictionCode === jurisdiction);
    } catch (error) {
      notify(ctx, errorText(error), true);
      contracts = [];
    }
    renderContractTable();
  };

  const renderContractTable = () => {
    const rows = contracts.map((contract) => {
      const viewButton = makeButton("View", {
        id: `pf-view-contract-${contract.id}`,
        secondary: true,
        onClick: () => void selectContract(contract.id),
      });
      return [
        String(contract.contractNumber ?? contract.id ?? ""),
        String(contract.jurisdictionCode ?? ""),
        agencyName.get(String(contract.agencyId)) ?? String(contract.agencyId ?? ""),
        String(contract.status ?? ""),
        `$${moneyText(contract.principalBalance)}`,
        `$${moneyText(contract.unearnedInterest)}`,
        `$${moneyText(contract.grossPremium)}`,
        viewButton,
      ];
    });
    replaceChildren(
      listHost,
      tableBlock(
        "pf-contracts-table",
        [
          { label: "Contract" },
          { label: "Jurisdiction" },
          { label: "Agency" },
          { label: "Status" },
          { label: "Principal Balance", numeric: true },
          { label: "Unearned Interest", numeric: true },
          { label: "Gross Premium", numeric: true },
          { label: "Actions" },
        ],
        rows,
      ),
    );
  };

  const loadDetail = async (contractId: string, activeTab?: string): Promise<void> => {
    try {
      const contract = await apiGet<Rec>(`/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}`);
      const [policiesRes, installmentsRes, noticesRes, authRes] = await Promise.all([
        apiGet<{ policies: Rec[] }>(`/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/policies`).catch(() => ({ policies: [] })),
        apiGet<{ installments: Rec[] }>(`/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/installments`).catch(() => ({ installments: [] })),
        apiGet<{ notices: Rec[] }>(`/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/notices`).catch(() => ({ notices: [] })),
        hasAction(session, "premium-finance:payment:read")
          ? apiGet<{ achAuthorizations: Rec[] }>(`/api/v/premium-finance/contracts/${encodeURIComponent(contractId)}/ach-authorizations`).catch(() => ({ achAuthorizations: [] }))
          : Promise.resolve({ achAuthorizations: [] }),
      ]);
      detailState = {
        contract,
        policies: policiesRes.policies ?? [],
        installments: installmentsRes.installments ?? [],
        notices: noticesRes.notices ?? [],
        auths: authRes.achAuthorizations ?? [],
        activeTab: activeTab ?? detailState?.activeTab ?? "summary",
        lastEventId: detailState?.contract.id === contractId ? detailState.lastEventId : null,
      };
      renderDetail();
    } catch (error) {
      replaceChildren(detailHost, h("h2", null, "Contract Detail"), errorBox(error));
    }
  };

  const selectContract = async (contractId: string) => {
    detailState = null;
    await loadDetail(contractId, "summary");
  };

  const renderDetail = () => {
    if (!detailState) return;
    const state = detailState;
    const contract = state.contract;
    const tabs = [
      { id: "summary", label: "Summary" },
      { id: "policies", label: "Policies" },
      { id: "installments", label: "Installments" },
      { id: "servicing", label: "Servicing Actions" },
      { id: "notices", label: "Statutory Notices" },
    ];
    const tabButtons = tabs.map((tab) =>
      h("button", {
        class: "pf-tab",
        type: "button",
        role: "tab",
        "aria-selected": state.activeTab === tab.id ? "true" : "false",
        "data-tab": tab.id,
        onclick: () => {
          state.activeTab = tab.id;
          renderDetail();
        },
      }, tab.label),
    );
    const content = h("div", { id: "pf-contract-tab-content", class: "pf-stack" });
    if (state.activeTab === "summary") {
      const line = (label: string, text: string) => h("div", { class: "pf-row" }, h("strong", null, label), h("span", { class: "pf-num" }, text));
      content.append(
        h("div", { class: "pf-stack" },
          line("Contract Number", String(contract.contractNumber ?? "")),
          line("Status", String(contract.status ?? "")),
          line("Jurisdiction", String(contract.jurisdictionCode ?? "")),
          line("Effective Date", String(contract.effectiveDate ?? "")),
          line("Gross Premium", fieldText(contract, "grossPremium", true)),
          line("Amount Financed", fieldText(contract, "amountFinanced", true)),
          line("Principal Balance", fieldText(contract, "principalBalance", true)),
          line("Unearned Interest", fieldText(contract, "unearnedInterest", true)),
          line("APR", fieldText(contract, "apr", false, true)),
          line("Version", String(contract.version ?? 1)),
        ),
      );
    } else if (state.activeTab === "policies") {
      const rows = state.policies.map((policy) => [
        String(policy.policyNumber ?? ""),
        String(policy.lineOfBusiness ?? ""),
        String(policy.effectiveDate ?? ""),
        String(policy.expirationDate ?? ""),
        `$${moneyText(policy.grossPremium)}`,
        String(policy.status ?? ""),
      ]);
      content.append(tableBlock("pf-contract-policies-table", [
        { label: "Policy" },
        { label: "Line" },
        { label: "Effective" },
        { label: "Expiration" },
        { label: "Premium", numeric: true },
        { label: "Status" },
      ], rows));
      if (!ctx.portal && hasAction(session, "premium-finance:policy:write") && carriers.length > 0) {
        const carrier = labeledSelect({ id: "pf-policy-carrier", label: "Carrier", options: carriers.map((row) => ({ value: String(row.id), label: String(row.name ?? row.id) })) });
        const number = labeledInput({ id: "pf-policy-number", label: "Policy number", value: `END-${String(Date.now()).slice(-6)}` });
        const line = labeledInput({ id: "pf-policy-line", label: "Line of business", value: "commercial_property" });
        const effective = labeledInput({ id: "pf-policy-effective", label: "Policy effective date", type: "date", value: "2026-01-01" });
        const expiration = labeledInput({ id: "pf-policy-expiration", label: "Policy expiration date", type: "date", value: "2026-12-31" });
        const premium = labeledInput({ id: "pf-policy-premium", label: "Gross premium", value: "100.00" });
        const down = labeledInput({ id: "pf-policy-down", label: "Down payment", value: "0.00" });
        const addButton = makeButton("Add Policy", { id: "pf-add-policy", secondary: true });
        addButton.addEventListener("click", () => {
          void (async () => {
            try {
              await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/policies`, {
                carrierId: carrier.select.value,
                policyNumber: value(number.input),
                lineOfBusiness: value(line.input),
                effectiveDate: value(effective.input),
                expirationDate: value(expiration.input),
                grossPremium: value(premium.input),
                downPayment: value(down.input) || "0.00",
                minimumEarnedPct: "0",
              }, { idempotencyKey: false });
              notify(ctx, "Policy added.");
              await loadDetail(String(contract.id), "policies");
            } catch (error) {
              notify(ctx, errorText(error), true);
            }
          })();
        });
        content.append(h("div", { class: "pf-panel pf-stack" },
          h("h3", null, "Add Policy"),
          h("div", { class: "pf-form-grid" },
            carrier.field, number.field, line.field, effective.field, expiration.field, premium.field, down.field, addButton,
          ),
        ));
      }
    } else if (state.activeTab === "installments") {
      const rows = state.installments.map((row) => [
        String(row.installmentNo ?? ""),
        String(row.dueDate ?? ""),
        `$${moneyText(row.scheduledPrincipal)}`,
        `$${moneyText(row.scheduledInterest)}`,
        `$${moneyText(row.scheduledTotal)}`,
        `$${moneyText(row.paidPrincipal)}`,
        `$${moneyText(row.paidInterest)}`,
        `$${moneyText(row.lateFee)}`,
        String(row.status ?? ""),
      ]);
      content.append(tableBlock("pf-installments-table", [
        { label: "#", numeric: true },
        { label: "Due date" },
        { label: "Scheduled Principal", numeric: true },
        { label: "Scheduled Interest", numeric: true },
        { label: "Scheduled Total", numeric: true },
        { label: "Paid Principal", numeric: true },
        { label: "Paid Interest", numeric: true },
        { label: "Late Fee", numeric: true },
        { label: "Status" },
      ], rows));
    } else if (state.activeTab === "servicing") {
      const actionsHost = h("div", { class: "pf-stack", id: "pf-servicing-actions" });
      const actionResult = h("div", { class: "pf-action-result", role: "status" });
      const showActionResult = (error: unknown) => {
        replaceChildren(actionResult, errorBox(error));
      };
      if (ctx.portal) {
        actionsHost.append(empty("Portal access is read-only. Servicing actions are not available."));
      } else {
        if (hasAction(session, "premium-finance:contract:write") && contract.status === "draft") {
          const submitButton = makeButton("Submit for Funding", { id: "pf-action-submit-funding" });
          submitButton.addEventListener("click", () => {
            void (async () => {
              try {
                await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/submit`, {
                  expectedVersion: contract.version,
                }, { idempotencyKey: false });
                notify(ctx, "Contract submitted for funding.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" }, h("h3", null, "Funding"), submitButton));
        }
        if (hasAction(session, "premium-finance:contract:fund") && contract.status === "pending_funding") {
          const fundButton = makeButton("Fund Contract", { id: "pf-action-fund" });
          fundButton.addEventListener("click", () => {
            void (async () => {
              if (contract.createdBy && String(contract.createdBy) === session.user.id) {
                showActionResult(
                  new Error(
                    `403 E_PF_SOD_VIOLATION (E_PF_AUTH_DENIED: sod_violation) — Same actor cannot perform both sides of a separated duty`,
                  ),
                );
                return;
              }
              try {
                const fundedAt = new Date().toISOString();
                const scheduled = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
                await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/fund`, {
                  expectedVersion: contract.version,
                  fundedAt,
                  disbursementMethod: "ach",
                  scheduledDisbursementDate: scheduled,
                });
                notify(ctx, "Contract funded.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" }, h("h3", null, "Funding"), fundButton));
        }
        if (hasAction(session, "premium-finance:payment:post") && ["active", "delinquent", "notice_of_intent"].includes(String(contract.status))) {
          const amount = labeledInput({ id: "pf-payment-amount", label: "Payment amount", value: "100.00" });
          const effectiveDate = labeledInput({ id: "pf-payment-effective-date", label: "Payment effective date", type: "date", value: todayIso() });
          const method = labeledSelect({
            id: "pf-payment-method",
            label: "Payment method",
            options: ["ach", "check", "wire"],
            value: "ach",
          });
          const target = labeledInput({ id: "pf-payment-installment", label: "Target installment (optional)", type: "number", min: "1" });
          const postButton = makeButton("Post Payment", { id: "pf-action-post-payment" });
          postButton.addEventListener("click", () => {
            void (async () => {
              try {
                const result = await apiSend<Rec>("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/payments`, {
                  amount: value(amount.input),
                  effectiveDate: value(effectiveDate.input) || todayIso(),
                  paymentMethod: method.select.value,
                  ...(value(target.input) ? { targetInstallmentNo: Number(value(target.input)) } : {}),
                });
                state.lastEventId = String(result.eventId ?? result.event?.id ?? "");
                notify(ctx, "Payment posted.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" },
            h("h3", null, "Post Payment"),
            h("div", { class: "pf-form-grid" }, amount.field, effectiveDate.field, method.field, target.field, postButton),
          ));
        }
        if (hasAction(session, "premium-finance:payment:reverse")) {
          const eventIdInput = labeledInput({
            id: "pf-reverse-event-id",
            label: "Payment event ID",
            value: state.lastEventId ?? "",
            placeholder: "evt_...",
          });
          const reason = labeledInput({ id: "pf-reverse-reason", label: "Reversal reason", value: "Operator correction" });
          const effectiveDate = labeledInput({ id: "pf-reverse-effective-date", label: "Reversal effective date", type: "date", value: todayIso() });
          const reverseButton = makeButton("Reverse Payment", { id: "pf-action-reverse-payment", danger: true });
          reverseButton.addEventListener("click", () => {
            void (async () => {
              try {
                const eventId = value(eventIdInput.input) || state.lastEventId || "";
                if (!eventId) throw new Error("Payment event ID is required");
                await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/payments/${encodeURIComponent(eventId)}/reverse`, {
                  effectiveDate: value(effectiveDate.input) || todayIso(),
                  reason: value(reason.input) || "Operator correction",
                });
                state.lastEventId = null;
                notify(ctx, "Payment reversed.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" },
            h("h3", null, "Reverse Payment [MFA + SoD]"),
            h("div", { class: "pf-form-grid" }, eventIdInput.field, reason.field, effectiveDate.field, reverseButton),
          ));
        }
        if (hasAction(session, "premium-finance:servicing:write") && ["active", "delinquent", "notice_of_intent"].includes(String(contract.status))) {
          const installmentNo = labeledInput({ id: "pf-late-installment-no", label: "Installment #", type: "number", min: "1", value: "1" });
          const asOfDate = labeledInput({ id: "pf-late-as-of", label: "As-of date", type: "date", value: todayIso() });
          const lateButton = makeButton("Assess Late Fee", { id: "pf-action-late-fee", secondary: true });
          lateButton.addEventListener("click", () => {
            void (async () => {
              try {
                await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/late-fees`, {
                  installmentNo: Number(value(installmentNo.input) || "1"),
                  asOfDate: value(asOfDate.input) || todayIso(),
                });
                notify(ctx, "Late fee assessed.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" },
            h("h3", null, "Late Fee"),
            h("div", { class: "pf-form-grid" }, installmentNo.field, asOfDate.field, lateButton),
          ));
        }
        if (hasAction(session, "premium-finance:contract:cancel") && ["active", "delinquent", "notice_of_intent"].includes(String(contract.status))) {
          const cancellationDate = labeledInput({ id: "pf-cancel-date", label: "Cancellation / payoff date", type: "date", value: todayIso() });
          const cancellationFee = labeledInput({ id: "pf-cancel-fee", label: "Cancellation fee", value: "0.00" });
          const payoffButton = makeButton("Payoff Quote", { id: "pf-action-payoff", secondary: true });
          const cancelButton = makeButton("Cancel Contract [MFA]", { id: "pf-action-cancel", danger: true });
          const payoffResult = h("div", { id: "pf-payoff-result", class: "pf-muted" });
          payoffButton.addEventListener("click", () => {
            void (async () => {
              try {
                const result = await apiGet<Rec>(`/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/payoff`, {
                  payoffDate: value(cancellationDate.input) || todayIso(),
                  ...(value(cancellationFee.input) ? { cancellationFee: value(cancellationFee.input) } : {}),
                });
                replaceChildren(payoffResult,
                  h("div", { class: "pf-card pf-stack" },
                    h("strong", null, "Payoff Quote"),
                    h("span", null, `Net Payoff: $${moneyText(result.netPayoffAmount)}`),
                    h("span", null, `Unpaid Principal: $${moneyText(result.unpaidPrincipal)}`),
                    h("span", null, `Unearned Interest Refund: $${moneyText(result.unearnedInterestRefund)}`),
                  ),
                );
              } catch (error) {
                replaceChildren(payoffResult, errorBox(error));
              }
            })();
          });
          cancelButton.addEventListener("click", () => {
            void (async () => {
              try {
                await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/cancel`, {
                  expectedVersion: contract.version,
                  cancellationDate: value(cancellationDate.input) || todayIso(),
                  cancellationFee: value(cancellationFee.input) || "0.00",
                });
                notify(ctx, "Contract cancelled.");
                await loadContracts();
                await loadDetail(String(contract.id), "servicing");
              } catch (error) {
                showActionResult(error);
              }
            })();
          });
          actionsHost.append(h("div", { class: "pf-panel pf-stack" },
            h("h3", null, "Payoff Quote & Cancel [MFA]"),
            h("div", { class: "pf-form-grid" }, cancellationDate.field, cancellationFee.field, payoffButton, cancelButton),
            payoffResult,
          ));
        }
        if (hasAction(session, "premium-finance:payment:read")) {
          const authRows = state.auths.map((auth) => {
            const cells: TableCell[] = [
              String(auth.id ?? ""),
              String(auth.authorizationMethod ?? ""),
              String(auth.consentVersion ?? ""),
              String(auth.authorizedAt ?? ""),
              auth.revokedAt ? String(auth.revokedAt) : "active",
            ];
            if (hasAction(session, "premium-finance:payment:post") && !auth.revokedAt) {
              const revokeButton = makeButton("Revoke", {
                id: `pf-revoke-ach-${auth.id}`,
                secondary: true,
                onClick: () => {
                  void (async () => {
                    try {
                      await apiSend("POST", `/api/v/premium-finance/ach-authorizations/${encodeURIComponent(String(auth.id))}/revoke`, {}, { idempotencyKey: false });
                      notify(ctx, "ACH authorization revoked.");
                      await loadDetail(String(contract.id), "servicing");
                    } catch (error) {
                      showActionResult(error);
                    }
                  })();
                },
              });
              cells.push(revokeButton);
            }
            return cells;
          });
          const authBlock = tableBlock("pf-ach-authorizations-table", [
            { label: "Authorization" },
            { label: "Method" },
            { label: "Consent Version" },
            { label: "Authorized At" },
            { label: "Status" },
            { label: "Actions" },
          ], authRows);
          const authPanel = h("div", { class: "pf-panel pf-stack" }, h("h3", null, "ACH Authorizations"), authBlock);
          if (hasAction(session, "premium-finance:payment:post")) {
            const method = labeledSelect({
              id: "pf-ach-method",
              label: "Authorization method",
              options: ["web_portal", "public_notice", "signed_form"],
              value: "web_portal",
            });
            const consentVersion = labeledInput({ id: "pf-ach-consent-version", label: "Consent version", value: "1.0" });
            const consentText = labeledInput({ id: "pf-ach-consent-text", label: "Consent text", value: "I authorize ACH payment for premium finance obligations." });
            const recordButton = makeButton("Record ACH Authorization", { id: "pf-action-record-ach", secondary: true });
            recordButton.addEventListener("click", () => {
              void (async () => {
                try {
                  await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/ach-authorizations`, {
                    authorizationMethod: method.select.value,
                    consentVersion: value(consentVersion.input) || "1.0",
                    consentText: value(consentText.input),
                  }, { idempotencyKey: false });
                  notify(ctx, "ACH authorization recorded.");
                  await loadDetail(String(contract.id), "servicing");
                } catch (error) {
                  showActionResult(error);
                }
              })();
            });
            authPanel.append(h("div", { class: "pf-form-grid" }, method.field, consentVersion.field, consentText.field, recordButton));
          }
          actionsHost.append(authPanel);
        }
        if (!actionsHost.hasChildNodes()) {
          actionsHost.append(empty("No servicing actions are available for your role or this contract state."));
        }
      }
      content.append(actionsHost, actionResult);
    } else if (state.activeTab === "notices") {
      if (!ctx.portal && hasAction(session, "premium-finance:notice:issue")) {
        const noticeType = labeledSelect({
          id: "pf-notice-type",
          label: "Notice type",
          options: [...NOTICE_TYPE_OPTIONS],
          value: "agreement",
        });
        const issueButton = makeButton("Issue Notice", { id: "pf-action-issue-notice" });
        issueButton.addEventListener("click", () => {
          void (async () => {
            try {
              await apiSend("POST", `/api/v/premium-finance/contracts/${encodeURIComponent(String(contract.id))}/notices`, {
                noticeType: noticeType.select.value,
              }, { idempotencyKey: false });
              notify(ctx, "Statutory notice issued.");
              await loadDetail(String(contract.id), "notices");
            } catch (error) {
              notify(ctx, errorText(error), true);
            }
          })();
        });
        content.append(h("div", { class: "pf-panel pf-stack" },
          h("h3", null, "Issue Statutory Notice"),
          h("div", { class: "pf-form-grid" }, noticeType.field, issueButton),
        ));
      }
      const previewHost = h("div", { id: "pf-notice-preview", class: "pf-iframe-wrap" });
      const noticeRows = state.notices.map((notice) => {
        const previewButton = makeButton("Preview", {
          id: `pf-preview-notice-${notice.id}`,
          secondary: true,
          onClick: () => {
            const frame = h("iframe", {
              class: "pf-preview-frame",
              sandbox: "",
              title: `Notice ${String(notice.id)} preview`,
              src: `/api/v/premium-finance/notices/${encodeURIComponent(String(notice.id))}/render?raw=1`,
            });
            replaceChildren(previewHost, frame);
          },
        });
        return [
          String(notice.id ?? ""),
          String(notice.noticeType ?? ""),
          String(notice.templateVersion ?? ""),
          String(notice.issuedAt ?? ""),
          String(notice.renderedSha256 ?? ""),
          previewButton,
        ];
      });
      content.append(
        tableBlock("pf-contract-notices-table", [
          { label: "Notice ID" },
          { label: "Type" },
          { label: "Template" },
          { label: "Issued At" },
          { label: "SHA-256" },
          { label: "Preview" },
        ], noticeRows),
        previewHost,
      );
    }
    replaceChildren(
      detailHost,
      h("div", { class: "pf-row" },
        h("h2", null, `Contract ${String(contract.contractNumber ?? contract.id ?? "")}`),
        h("span", { class: "pf-badge" }, String(contract.status ?? "")),
      ),
      h("div", { class: "pf-tabs", role: "tablist" }, ...tabButtons),
      content,
    );
  };

  const reload = () => {
    if (filterDebounce) clearTimeout(filterDebounce);
    filterDebounce = setTimeout(() => void loadContracts(), 100);
  };
  filterStatus.select.addEventListener("change", reload);
  filterAgency.select.addEventListener("change", reload);
  filterJurisdiction.select.addEventListener("change", reload);

  replaceChildren(
    root,
    h("section", { class: "pf-panel pf-stack" },
      h("div", { class: "pf-form-grid" }, filterStatus.field, filterJurisdiction.field, filterAgency.field),
      listHost,
    ),
    detailHost,
  );
  await loadContracts();
  if (ctx.portal) {
    // Portal opens read-only detail on first scoped contract when present.
  }
}

// ---------------------------------------------------------------------------
// Carrier Disbursements
// ---------------------------------------------------------------------------

async function mountDisbursements(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const filter = labeledSelect({
    id: "pf-disbursement-filter-status",
    label: "Status filter",
    options: [
      { value: "", label: "All statuses" },
      { value: "pending", label: "Pending / scheduled" },
      { value: "approved", label: "Approved" },
      { value: "paid", label: "Paid" },
      { value: "voided", label: "Voided" },
    ],
    value: "",
  });
  const tableHost = h("div", { class: "pf-stack" });
  const createHost = h("div", { class: "pf-panel pf-stack" }, h("h3", null, "Create Disbursement"));
  let rowsData: Rec[] = [];
  const canManage = !ctx.portal && hasAction(session, "premium-finance:disbursement:pay");

  const load = async () => {
    try {
      const result = await apiGet<{ disbursements: Rec[] }>("/api/v/premium-finance/disbursements", filter.select.value ? { status: filter.select.value } : {});
      rowsData = result.disbursements ?? [];
    } catch (error) {
      notify(ctx, errorText(error), true);
      rowsData = [];
    }
    render();
  };

  const act = async (id: string, action: string, body: Rec, success: string) => {
    try {
      await apiSend("POST", `/api/v/premium-finance/disbursements/${encodeURIComponent(id)}/${action}`, body);
      notify(ctx, success);
      await load();
    } catch (error) {
      notify(ctx, errorText(error), true);
    }
  };

  const render = () => {
    const rows = rowsData.map((row) => {
      const cells: TableCell[] = [
        String(row.id ?? ""),
        String(row.contractId ?? ""),
        String(row.carrierId ?? ""),
        `$${moneyText(row.amount)}`,
        String(row.disbursementMethod ?? ""),
        String(row.scheduledDate ?? ""),
        String(row.status ?? ""),
      ];
      if (canManage) {
        const buttons: Node[] = [];
        if (row.status === "pending") {
          buttons.push(makeButton("Approve", {
            id: `pf-approve-disbursement-${row.id}`,
            secondary: true,
            onClick: () => void act(String(row.id), "approve", { expectedVersion: row.version }, "Disbursement approved."),
          }));
          buttons.push(makeButton("Void", {
            id: `pf-void-disbursement-${row.id}`,
            danger: true,
            onClick: () => void act(String(row.id), "void", { expectedVersion: row.version }, "Disbursement voided."),
          }));
        } else if (row.status === "approved") {
          buttons.push(makeButton("Pay [MFA]", {
            id: `pf-pay-disbursement-${row.id}`,
            onClick: () => void act(String(row.id), "pay", {
              expectedVersion: row.version,
              paidAt: new Date().toISOString(),
              referenceNumber: `DEMO-${String(row.id).slice(-6)}`,
            }, "Disbursement paid."),
          }));
          buttons.push(makeButton("Void", {
            id: `pf-void-disbursement-${row.id}`,
            danger: true,
            onClick: () => void act(String(row.id), "void", { expectedVersion: row.version }, "Disbursement voided."),
          }));
        }
        cells.push(h("div", { class: "pf-row" }, ...buttons));
      }
      return cells;
    });
    replaceChildren(
      tableHost,
      tableBlock(
        "pf-disbursements-table",
        [
          { label: "Disbursement" },
          { label: "Contract" },
          { label: "Carrier" },
          { label: "Amount", numeric: true },
          { label: "Method" },
          { label: "Scheduled" },
          { label: "Status" },
          ...(canManage ? [{ label: "Actions" }] : []),
        ],
        rows,
      ),
    );
  };

  if (canManage) {
    const [contractsRes, carriersRes] = await Promise.all([
      apiGet<{ contracts: Rec[] }>("/api/v/premium-finance/contracts").then((r) => r.contracts ?? []).catch(() => []),
      apiGet<{ carriers: Rec[] }>("/api/v/premium-finance/carriers").then((r) => r.carriers ?? []).catch(() => []),
    ]);
    const contract = labeledSelect({
      id: "pf-disbursement-contract",
      label: "Contract",
      options: contractsRes.map((row) => ({ value: String(row.id), label: String(row.contractNumber ?? row.id) })),
    });
    const carrier = labeledSelect({
      id: "pf-disbursement-carrier",
      label: "Carrier",
      options: carriersRes.map((row) => ({ value: String(row.id), label: String(row.name ?? row.id) })),
    });
    const amount = labeledInput({ id: "pf-disbursement-amount", label: "Amount", value: "100.00" });
    const scheduledDate = labeledInput({ id: "pf-disbursement-date", label: "Scheduled date", type: "date", value: todayIso() });
    const method = labeledSelect({
      id: "pf-disbursement-method",
      label: "Method",
      options: ["ach", "check", "wire"],
      value: "ach",
    });
    const createButton = makeButton("Create Disbursement", { id: "pf-create-disbursement" });
    createButton.addEventListener("click", () => {
      void (async () => {
        try {
          await apiSend("POST", "/api/v/premium-finance/disbursements", {
            contractId: contract.select.value,
            carrierId: carrier.select.value,
            amount: value(amount.input),
            scheduledDate: value(scheduledDate.input) || todayIso(),
            disbursementMethod: method.select.value,
          }, { idempotencyKey: false });
          notify(ctx, "Disbursement created.");
          await load();
        } catch (error) {
          notify(ctx, errorText(error), true);
        }
      })();
    });
    createHost.append(h("div", { class: "pf-form-grid" }, contract.field, carrier.field, amount.field, scheduledDate.field, method.field, createButton));
  } else {
    createHost.hidden = true;
  }
  filter.select.addEventListener("change", () => void load());
  replaceChildren(
    root,
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Carrier Disbursements"),
      filter.field,
      tableHost,
    ),
    createHost,
  );
  await load();
}

// ---------------------------------------------------------------------------
// Public Submissions Queue
// ---------------------------------------------------------------------------

async function mountNoticesQueue(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const paymentHost = h("div", { class: "pf-stack" });
  const contactHost = h("div", { class: "pf-stack" });
  let paymentNotices: Rec[] = [];
  let inquiries: Rec[] = [];
  const canPost = hasAction(session, "premium-finance:payment:post");

  const load = async () => {
    const [noticeRes, inquiryRes] = await Promise.all([
      apiGet<{ paymentNotices: Rec[] }>("/api/v/premium-finance/payment-notices").catch(() => ({ paymentNotices: [] })),
      apiGet<{ inquiries: Rec[] }>("/api/v/premium-finance/contact-inquiries").catch(() => ({ inquiries: [] })),
    ]);
    paymentNotices = noticeRes.paymentNotices ?? [];
    inquiries = inquiryRes.inquiries ?? [];
    render();
  };

  const applyOrReject = async (id: string, action: "apply" | "reject") => {
    try {
      if (action === "apply") {
        await apiSend("POST", `/api/v/premium-finance/payment-notices/${encodeURIComponent(id)}/apply`, {
          effectiveDate: todayIso(),
        });
        notify(ctx, "Payment notice applied to the servicing ledger.");
      } else {
        await apiSend("POST", `/api/v/premium-finance/payment-notices/${encodeURIComponent(id)}/reject`, {
          reason: "Rejected by internal servicing review",
        });
        notify(ctx, "Payment notice rejected.");
      }
      await load();
    } catch (error) {
      notify(ctx, errorText(error), true);
    }
  };

  const render = () => {
    const noticeRows = paymentNotices.map((notice) => {
      const cells: TableCell[] = [
        String(notice.id ?? ""),
        String(notice.contractId ?? "—"),
        `$${moneyText(notice.amount)}`,
        String(notice.dataClassification ?? ""),
        notice.accountLast4 ? `••••${String(notice.accountLast4)}` : "—",
        String(notice.consentVersion ?? "—"),
        String(notice.authorizedAt ?? "—"),
        String(notice.status ?? ""),
        String(notice.createdAt ?? ""),
      ];
      if (canPost && (notice.status === "received" || notice.status === "verified")) {
        cells.push(h("div", { class: "pf-row" },
          makeButton("Apply", { id: `pf-apply-notice-${notice.id}`, onClick: () => void applyOrReject(String(notice.id), "apply") }),
          makeButton("Reject", { id: `pf-reject-notice-${notice.id}`, secondary: true, onClick: () => void applyOrReject(String(notice.id), "reject") }),
        ));
      } else {
        cells.push("—");
      }
      return cells;
    });
    replaceChildren(
      paymentHost,
      tableBlock(
        "pf-payment-notices-table",
        [
          { label: "Notice" },
          { label: "Contract" },
          { label: "Amount", numeric: true },
          { label: "Classification" },
          { label: "Bank (masked)" },
          { label: "Consent Version" },
          { label: "Consent Recorded At" },
          { label: "Status" },
          { label: "Created" },
          { label: "Actions" },
        ],
        noticeRows,
      ),
    );
    const inquiryRows = inquiries.map((inquiry) => [
      String(inquiry.id ?? ""),
      String(inquiry.inquiryType ?? ""),
      String(inquiry.contactName ?? "—"),
      String(inquiry.email ?? "—"),
      String(inquiry.phone ?? "—"),
      String(inquiry.message ?? "—"),
      String(inquiry.status ?? ""),
      String(inquiry.createdAt ?? ""),
    ]);
    replaceChildren(
      contactHost,
      tableBlock(
        "pf-contact-inquiries-table",
        [
          { label: "Inquiry" },
          { label: "Type" },
          { label: "Name" },
          { label: "Email" },
          { label: "Phone" },
          { label: "Message" },
          { label: "Status" },
          { label: "Created" },
        ],
        inquiryRows,
      ),
    );
  };

  replaceChildren(
    root,
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Incoming Payment Notices"),
      h("p", { class: "pf-muted" }, "Applying a notice records a servicing ledger entry; it does not initiate a bank debit."),
      paymentHost,
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Contact Inquiries"),
      contactHost,
    ),
  );
  await load();
}

// ---------------------------------------------------------------------------
// Directory (generated sure-factor tables + forms)
// ---------------------------------------------------------------------------

interface GeneratedTableOptions {
  readonly columns: readonly { readonly name: string; readonly label: string; readonly numeric?: boolean }[];
  readonly rows: readonly Rec[];
  readonly idKey?: string;
  readonly emptyText?: string;
  readonly onRowClick?: (row: Rec) => void;
}

const GeneratedTableView = GeneratedTable as unknown as (options: GeneratedTableOptions) => HTMLElement;
const GeneratedFormView = GeneratedForm as unknown as (spec: any, options: any) => HTMLFormElement;

function renderGeneratedTable(id: string, options: GeneratedTableOptions): HTMLElement {
  const table = GeneratedTableView(options);
  table.id = id;
  return h("div", { class: "pf-table-wrap" }, table);
}

function generatedEditForm(
  id: string,
  title: string,
  fields: readonly { readonly name: string; readonly label: string; readonly type?: string; readonly required?: boolean }[],
  values: Rec,
  onSubmit: (values: Rec) => void,
): HTMLFormElement {
  const form = GeneratedFormView({
    title,
    fields: fields.map((field) => ({
      name: field.name,
      label: field.label,
      control: "text",
      inputType: field.type ?? "text",
      type: "text",
      required: Boolean(field.required),
      readOnly: false,
      secret: false,
      json: false,
      validation: { regex: null, minLength: null, maxLength: null },
      sanitize: ["trim"],
      hints: { placeholder: "", help: "", error: {} },
      source: null,
    })),
  }, {
    values,
    submitLabel: "Save Changes",
    validate: false,
    onSubmit: (submitted: Rec) => onSubmit(submitted),
  });
  form.id = id;
  return form;
}

async function mountDirectory(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  const [agencyRes, borrowerRes, carrierRes] = await Promise.all([
    hasAction(session, "premium-finance:agency:read")
      ? apiGet<{ agencies: Rec[] }>("/api/v/premium-finance/agencies").catch(() => ({ agencies: [] }))
      : Promise.resolve({ agencies: [] }),
    hasAction(session, "premium-finance:quote:read")
      ? apiGet<{ borrowers: Rec[] }>("/api/v/premium-finance/borrowers").catch(() => ({ borrowers: [] }))
      : Promise.resolve({ borrowers: [] }),
    hasAction(session, "premium-finance:policy:read")
      ? apiGet<{ carriers: Rec[] }>("/api/v/premium-finance/carriers").catch(() => ({ carriers: [] }))
      : Promise.resolve({ carriers: [] }),
  ]);
  let agencies = agencyRes.agencies ?? [];
  let borrowers = borrowerRes.borrowers ?? [];
  let carriers = carrierRes.carriers ?? [];
  const conflictHost = h("div", { class: "pf-stack", id: "pf-directory-conflict" });
  const editHost = h("div", { class: "pf-stack", id: "pf-directory-edit" });
  const panelAgencies = h("div", { class: "pf-stack", id: "pf-directory-panel-agencies" });
  const panelBorrowers = h("div", { class: "pf-stack", id: "pf-directory-panel-borrowers" });
  const panelCarriers = h("div", { class: "pf-stack", id: "pf-directory-panel-carriers" });

  const tabButton = (id: string, label: string, panel: HTMLElement, panels: HTMLElement[]) =>
    h("button", {
      id,
      class: "pf-tab",
      type: "button",
      role: "tab",
      onclick: () => {
        for (const entry of panels) entry.hidden = entry !== panel;
      },
    }, label);

  const showConflict = (error: unknown) => {
    if (errorCode(error) === "E_PF_CONFLICT") {
      replaceChildren(conflictHost, h("div", { class: "pf-conflict-banner", role: "alert" }, `${errorText(error)} — reload the directory to refresh versions.`));
    } else {
      replaceChildren(conflictHost, errorBox(error));
    }
  };

  const openAgencyEdit = (row: Rec) => {
    replaceChildren(editHost, generatedEditForm(
      "pf-agency-edit-form",
      "Edit Agency",
      [
        { name: "name", label: "Agency name", required: true },
        { name: "stateCode", label: "State code", required: true },
        { name: "email", label: "Email", type: "email" },
        { name: "phone", label: "Phone" },
      ],
      { name: row.name ?? "", stateCode: row.stateCode ?? "", email: row.email ?? "", phone: row.phone ?? "" },
      (submitted) => {
        void (async () => {
          try {
            await apiSend("PATCH", `/api/v/premium-finance/agencies/${encodeURIComponent(String(row.id))}`, {
              expectedVersion: row.version,
              name: submitted.name,
              stateCode: submitted.stateCode,
              ...(submitted.email !== undefined ? { email: submitted.email } : {}),
              ...(submitted.phone !== undefined ? { phone: submitted.phone } : {}),
            }, { idempotencyKey: false });
            notify(ctx, "Agency updated.");
            const refreshed = await apiGet<{ agencies: Rec[] }>("/api/v/premium-finance/agencies");
            agencies = refreshed.agencies ?? agencies;
            render();
          } catch (error) {
            showConflict(error);
          }
        })();
      },
    ));
  };

  const openBorrowerEdit = (row: Rec) => {
    replaceChildren(editHost, generatedEditForm(
      "pf-borrower-edit-form",
      "Edit Borrower",
      [
        { name: "legalName", label: "Legal name", required: true },
        { name: "stateCode", label: "State code", required: true },
        { name: "email", label: "Email", type: "email" },
        { name: "phone", label: "Phone" },
      ],
      { legalName: row.legalName ?? "", stateCode: row.stateCode ?? "", email: row.email ?? "", phone: row.phone ?? "" },
      (submitted) => {
        void (async () => {
          try {
            await apiSend("PATCH", `/api/v/premium-finance/borrowers/${encodeURIComponent(String(row.id))}`, {
              expectedVersion: row.version,
              legalName: submitted.legalName,
              stateCode: submitted.stateCode,
              ...(submitted.email !== undefined ? { email: submitted.email } : {}),
              ...(submitted.phone !== undefined ? { phone: submitted.phone } : {}),
            }, { idempotencyKey: false });
            notify(ctx, "Borrower updated.");
            const refreshed = await apiGet<{ borrowers: Rec[] }>("/api/v/premium-finance/borrowers");
            borrowers = refreshed.borrowers ?? borrowers;
            render();
          } catch (error) {
            showConflict(error);
          }
        })();
      },
    ));
  };

  const openCarrierEdit = (row: Rec) => {
    replaceChildren(editHost, generatedEditForm(
      "pf-carrier-edit-form",
      "Edit Carrier",
      [
        { name: "name", label: "Carrier name", required: true },
        { name: "stateCode", label: "State code" },
      ],
      { name: row.name ?? "", stateCode: row.stateCode ?? "" },
      (submitted) => {
        void (async () => {
          try {
            await apiSend("PATCH", `/api/v/premium-finance/carriers/${encodeURIComponent(String(row.id))}`, {
              expectedVersion: row.version,
              name: submitted.name,
              ...(submitted.stateCode !== undefined ? { stateCode: submitted.stateCode } : {}),
            }, { idempotencyKey: false });
            notify(ctx, "Carrier updated.");
            const refreshed = await apiGet<{ carriers: Rec[] }>("/api/v/premium-finance/carriers");
            carriers = refreshed.carriers ?? carriers;
            render();
          } catch (error) {
            showConflict(error);
          }
        })();
      },
    ));
  };

  const render = () => {
    replaceChildren(
      panelAgencies,
      renderGeneratedTable("pf-agencies-table", {
        columns: [
          { name: "agencyCode", label: "Code" },
          { name: "name", label: "Name" },
          { name: "stateCode", label: "State" },
          { name: "email", label: "Email" },
          { name: "phone", label: "Phone" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version", numeric: true },
        ],
        rows: agencies,
        onRowClick: openAgencyEdit,
      }),
    );
    replaceChildren(
      panelBorrowers,
      renderGeneratedTable("pf-borrowers-table", {
        columns: [
          { name: "borrowerCode", label: "Code" },
          { name: "legalName", label: "Legal name" },
          { name: "borrowerType", label: "Type" },
          { name: "stateCode", label: "State" },
          { name: "email", label: "Email" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version", numeric: true },
        ],
        rows: borrowers,
        onRowClick: openBorrowerEdit,
      }),
    );
    replaceChildren(
      panelCarriers,
      renderGeneratedTable("pf-carriers-table", {
        columns: [
          { name: "carrierCode", label: "Code" },
          { name: "name", label: "Name" },
          { name: "carrierType", label: "Type" },
          { name: "stateCode", label: "State" },
          { name: "status", label: "Status" },
          { name: "version", label: "Version", numeric: true },
        ],
        rows: carriers,
        onRowClick: openCarrierEdit,
      }),
    );
  };

  panelBorrowers.hidden = true;
  panelCarriers.hidden = true;
  render();
  replaceChildren(
    root,
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Directory"),
      h("div", { class: "pf-tabs", role: "tablist" },
        tabButton("pf-directory-tab-agencies", "Agencies", panelAgencies, [panelAgencies, panelBorrowers, panelCarriers]),
        tabButton("pf-directory-tab-borrowers", "Borrowers", panelBorrowers, [panelAgencies, panelBorrowers, panelCarriers]),
        tabButton("pf-directory-tab-carriers", "Carriers", panelCarriers, [panelAgencies, panelBorrowers, panelCarriers]),
      ),
      conflictHost,
      panelAgencies,
      panelBorrowers,
      panelCarriers,
      editHost,
    ),
  );
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

async function mountReports(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const reportOptions = ctx.portal
    ? [
        { type: "premium-finance:portfolio", label: "Portfolio" },
        { type: "premium-finance:aging", label: "Aging" },
      ]
    : [
        { type: "premium-finance:portfolio", label: "Portfolio" },
        { type: "premium-finance:aging", label: "Aging" },
        { type: "premium-finance:disbursements", label: "Carrier Disbursements" },
      ];
  let selectedType = reportOptions[0]!.type;
  const panel = h("div", { id: "pf-reports-panel", class: "pf-panel pf-stack" });
  const tabs = h("div", { class: "pf-tabs", role: "tablist" });

  const renderJsonTable = (json: Rec): HTMLElement[] => {
    const sections: HTMLElement[] = [];
    const skip = new Set(["reportType", "companyId", "generatedAt", "asOfDate"]);
    for (const [key, entry] of Object.entries(json)) {
      if (skip.has(key)) continue;
      if (Array.isArray(entry) && entry.length > 0 && typeof entry[0] === "object") {
        const columns = Object.keys(entry[0] as Rec);
        const rows = (entry as Rec[]).map((row) =>
          columns.map((column) => {
            const cell = row[column];
            return typeof cell === "object" && cell !== null ? moneyText(cell) : String(cell ?? "—");
          }),
        );
        sections.push(
          h("h3", null, key),
          tableBlock(`pf-report-table-${key}`, columns.map((column) => ({
            label: column.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()),
            numeric: rows.some((row) => /^\$?-?\d/.test(String(row[columns.indexOf(column)] ?? ""))),
          })), rows),
        );
      } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rows = Object.entries(entry as Rec).map(([name, val]) => [name, String(val)]);
        sections.push(h("h3", null, key), tableBlock(`pf-report-table-${key}`, [{ label: "Status" }, { label: "Count", numeric: true }], rows));
      } else {
        sections.push(h("div", { class: "pf-muted" }, `${key}: ${String(entry)}`));
      }
    }
    return sections;
  };

  const load = async () => {
    const contentHost = h("div", { class: "pf-stack" });
    replaceChildren(panel,
      h("h2", null, "Premium Finance Reports"),
      tabs,
      contentHost,
    );
    try {
      const result = await apiGet<Rec>(`/api/v/premium-finance/reports/${encodeURIComponent(selectedType)}`, { format: "json" });
      const json = parseReportJson(result);
      const reportName = selectedType.split(":")[1] ?? selectedType;
      const csvHref = `/api/v/premium-finance/reports/${encodeURIComponent(selectedType)}?format=csv`;
      const htmlSrc = `/api/v/premium-finance/reports/${encodeURIComponent(selectedType)}?format=html&raw=1`;
      const csvLink = h("a", {
        id: "pf-report-csv-download",
        class: "pf-button pf-button-secondary",
        href: csvHref,
        download: `premium-finance-${reportName}.csv`,
      }, "Download CSV");
      const frame = h("iframe", {
        id: "pf-report-html-frame",
        class: "pf-preview-frame",
        sandbox: "",
        title: `${reportName} print preview`,
        src: htmlSrc,
      });
      replaceChildren(
        contentHost,
        h("div", { class: "pf-row" }, csvLink),
        ...renderJsonTable(json),
        h("div", { class: "pf-iframe-wrap" }, h("h3", null, "Sandboxed HTML Print Preview"), frame),
      );
    } catch (error) {
      replaceChildren(contentHost, errorBox(error));
    }
  };

  const renderTabs = () => {
    replaceChildren(
      tabs,
      ...reportOptions.map((option) =>
        h("button", {
          id: `pf-report-tab-${option.type.split(":")[1]}`,
          class: "pf-tab",
          type: "button",
          role: "tab",
          "aria-selected": selectedType === option.type ? "true" : "false",
          onclick: () => {
            selectedType = option.type;
            renderTabs();
            void load();
          },
        }, option.label),
      ),
    );
  };

  renderTabs();
  replaceChildren(root, panel);
  await load();
}

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

async function mountAdmin(root: HTMLElement, ctx: ScreenContext): Promise<void> {
  const session = ctx.session;
  if (!hasAction(session, "premium-finance:admin:manage")) {
    replaceChildren(root, h("div", { class: "pf-error", role: "alert" }, "Administration is restricted to pf_admin."));
    return;
  }
  const [configsRes, licenseRes] = await Promise.all([
    apiGet<{ configs: Rec[] }>("/api/v/premium-finance/configs").catch(() => ({ configs: [] })),
    apiGet<Rec>("/api/license").catch((): Rec => ({})),
  ]);
  const configs = configsRes.configs ?? [];
  const panel = h("div", { id: "pf-admin-panel", class: "pf-stack" });

  const configJurisdiction = labeledSelect({
    id: "pf-config-jurisdiction",
    label: "Jurisdiction",
    options: ["US-LA", "US-MS", "US-TX", "US-FL", "US-GENERIC"],
    value: "US-LA",
  });
  const configYear = labeledSelect({
    id: "pf-config-year",
    label: "Effective year",
    options: ["2026", "2027"],
    value: "2026",
  });
  const configText = labeledTextarea({
    id: "pf-config-json",
    label: "Jurisdiction configuration JSON",
    value: "{}",
    rows: 6,
  });
  const configEnabledField = labeledInput({
    id: "pf-config-enabled",
    label: "Enabled",
    type: "checkbox",
    value: "true",
  });
  configEnabledField.input.checked = true;
  const configButton = makeButton("Save Jurisdiction Config [MFA]", { id: "pf-save-config" });
  configButton.addEventListener("click", () => {
    void (async () => {
      try {
        let parsed: unknown = {};
        try {
          parsed = JSON.parse(value(configText.input) || "{}");
        } catch {
          throw new Error("Configuration JSON is invalid");
        }
        await apiSend("PUT", `/api/v/premium-finance/configs/${configJurisdiction.select.value}/${configYear.select.value}`, {
          jurisdictionCode: configJurisdiction.select.value,
          effectiveYear: Number(configYear.select.value),
          config: parsed,
          enabled: configEnabledField.input.checked,
        });
        notify(ctx, "Jurisdiction configuration saved.");
      } catch (error) {
        notify(ctx, errorText(error), true);
      }
    })();
  });

  const targetKey = labeledSelect({
    id: "pf-pii-target-key",
    label: "Target PII key",
    options: ["k1", "k2"],
    value: "k2",
  });
  const rotateButton = makeButton("Rotate PII Keys [MFA]", { id: "pf-rotate-pii" });
  rotateButton.addEventListener("click", () => {
    void (async () => {
      try {
        await apiSend("POST", "/api/v/premium-finance/admin/pii/rotate", { targetKeyId: targetKey.select.value });
        notify(ctx, "PII key rotation completed.");
      } catch (error) {
        notify(ctx, errorText(error), true);
      }
    })();
  });

  const asOf = labeledInput({ id: "pf-retention-as-of", label: "Retention as-of (ISO UTC)", value: new Date().toISOString() });
  const redactButton = makeButton("Run Retention Redaction [MFA]", { id: "pf-run-retention", danger: true });
  redactButton.addEventListener("click", () => {
    void (async () => {
      try {
        await apiSend("POST", "/api/v/premium-finance/admin/retention/redact", { asOfIso: value(asOf.input) });
        notify(ctx, "Retention redaction completed.");
      } catch (error) {
        notify(ctx, errorText(error), true);
      }
    })();
  });

  const configRows = configs.map((row) => [
    String(row.jurisdictionCode ?? ""),
    String(row.effectiveYear ?? ""),
    row.enabled ? "enabled" : "disabled",
    String(row.version ?? ""),
  ]);
  replaceChildren(
    panel,
    h("section", { class: "pf-panel pf-stack" },
      h("h2", null, "Administration"),
      h("p", { class: "pf-muted" }, `Company: ${session.company.name} (${session.company.id})`),
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h3", null, "Jurisdiction Configurations"),
      tableBlock("pf-configs-table", [
        { label: "Jurisdiction" },
        { label: "Year", numeric: true },
        { label: "State" },
        { label: "Version", numeric: true },
      ], configRows),
      h("div", { class: "pf-form-grid" },
        configJurisdiction.field,
        configYear.field,
        configEnabledField.field,
      ),
      configText.field,
      configButton,
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h3", null, "PII Key Rotation [MFA]"),
      h("div", { class: "pf-form-grid" }, targetKey.field, rotateButton),
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h3", null, "Retention Redaction [MFA]"),
      h("div", { class: "pf-form-grid" }, asOf.field, redactButton),
    ),
    h("section", { class: "pf-panel pf-stack" },
      h("h3", null, "License & Corresponding Source"),
      h("p", null, String(licenseRes.license ?? "AGPL-3.0-or-later OR LicenseRef-Commercial")),
      h("p", null, String(licenseRes.correspondingSource ?? "https://github.com/ShingWong/sure-premium-finance")),
      h("p", null, `Package version: ${String(licenseRes.version ?? "0.1.0-alpha.1")}`),
      h("a", { id: "pf-admin-license-link", href: "/legal/license" }, "View AGPL §13 License & Corresponding Source"),
    ),
  );
  replaceChildren(root, panel);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export function renderInternalScreen(screen: string, ctx: ScreenContext): ScreenHandle | null {
  const root = h("div", { class: "pf-screen pf-stack", "data-screen": screen });
  let disposed = false;
  const load = async () => {
    try {
      if (screen === "vertical:premium-finance:overview") await mountOverview(root, ctx);
      else if (screen === "vertical:premium-finance:quotes") await mountQuotes(root, ctx);
      else if (screen === "vertical:premium-finance:contracts") await mountContracts(root, ctx);
      else if (screen === "vertical:premium-finance:disbursements") await mountDisbursements(root, ctx);
      else if (screen === "vertical:premium-finance:notices-queue") await mountNoticesQueue(root, ctx);
      else if (screen === "vertical:premium-finance:directory") await mountDirectory(root, ctx);
      else if (screen === "vertical:premium-finance:reports") await mountReports(root, ctx);
      else if (screen === "vertical:premium-finance:admin") await mountAdmin(root, ctx);
      else replaceChildren(root, empty("Unknown premium-finance screen."));
    } catch (error) {
      if (!disposed) {
        replaceChildren(root, h("div", { class: "pf-error", role: "alert" }, errorText(error)));
      }
    }
  };
  void load();
  return { element: root, destroy: () => { disposed = true; } };
}

export function renderPortalScreen(screen: string, ctx: ScreenContext): ScreenHandle | null {
  if (!PORTAL_SCREEN_IDS.includes(screen)) return null;
  return renderInternalScreen(screen, { ...ctx, portal: true });
}

export { errorReason };
