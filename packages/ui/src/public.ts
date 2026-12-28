// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — unauthenticated public payment notice, contact and legal pages.

import { h, replaceChildren } from "@shing.wong/sure-ui";

const CONSENT_VERSION = "1.0";
const CONSENT_TEXT =
  "I authorize Pelican Premium Finance LLC (Demo) to record this ACH payment notice and consent acknowledgment. I understand this is a pending payment notice only; it does not initiate an automatic bank debit and must be reviewed and applied by authorized servicing staff.";

const BANNED_CARD_FRONTS = new Set([
  "cardnumber",
  "card_number",
  "pan",
  "cvv",
  "cvc",
  "cvv2",
  "expiry",
  "expmonth",
  "exp_month",
  "expyear",
  "exp_year",
  "track1",
  "track2",
  "cardholdername",
]);

function normalizeName(name: string): string {
  return name.toLowerCase().replaceAll("_", "").replaceAll("-", "");
}

function luhnCheck(digits: string): boolean {
  if (!/^\d+$/.test(digits) || digits.length === 0) return false;
  let sum = 0;
  let doubleDigit = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = Number(digits.charAt(index));
    if (doubleDigit) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

function isKnownCardIin(digits: string): boolean {
  if (digits.length < 4) return false;
  const first = digits.charAt(0);
  const firstTwo = Number(digits.slice(0, 2));
  const firstThree = Number(digits.slice(0, 3));
  const firstFour = Number(digits.slice(0, 4));
  if (first === "4") return true;
  if (firstTwo >= 51 && firstTwo <= 55) return true;
  if (firstFour >= 2221 && firstFour <= 2720) return true;
  if (firstTwo === 34 || firstTwo === 37) return true;
  if (firstFour === 6011 || firstTwo === 65 || (firstThree >= 644 && firstThree <= 649)) return true;
  if ((firstThree >= 300 && firstThree <= 305) || firstTwo === 36 || firstTwo === 38) return true;
  if (firstFour >= 3528 && firstFour <= 3589) return true;
  return false;
}

function containsPan(value: string): boolean {
  const candidate = /(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])/g;
  let match: RegExpExecArray | null;
  while ((match = candidate.exec(value)) !== null) {
    const digits = match[0].replace(/[^0-9]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits) && isKnownCardIin(digits)) return true;
  }
  return false;
}

interface PublicResult {
  readonly status: number;
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly data?: Record<string, any>;
  readonly retryAfter?: string | undefined;
}

async function requestJson(method: string, path: string, body?: unknown): Promise<PublicResult> {
  const response = await fetch(path, {
    method,
    credentials: "omit",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let payload: Record<string, any> = {};
  try {
    payload = (await response.json()) as Record<string, any>;
  } catch {
    payload = {};
  }
  const nested = payload.error && typeof payload.error === "object" ? payload.error : {};
  const retryAfter = response.headers.get("retry-after");
  return {
    status: response.status,
    ok: response.ok && payload.ok !== false,
    code: String(nested.code ?? payload.code ?? ""),
    message: String(nested.message ?? payload.message ?? response.statusText),
    data: (payload.data ?? {}) as Record<string, any>,
    ...(retryAfter ? { retryAfter } : {}),
  };
}

async function fetchPublicNonce(): Promise<string> {
  const result = await requestJson("GET", "/public/premium-finance/nonce");
  if (!result.ok || typeof result.data?.nonce !== "string") {
    throw new Error(`Unable to obtain a public submission nonce (${result.status} ${result.code})`);
  }
  return result.data.nonce;
}

function field(id: string, label: string, control: HTMLElement): HTMLElement {
  return h("div", { class: "pf-field" }, h("label", { for: id }, label), control);
}

function input(id: string, type = "text", attrs: Record<string, any> = {}): HTMLInputElement {
  return h("input", { id, name: id, type, ...attrs }) as HTMLInputElement;
}

function errorTextFor(result: PublicResult): string {
  const retry = result.retryAfter ? ` Retry-After: ${result.retryAfter}s` : "";
  return `${result.status} ${result.code || "E_PUBLIC"} — ${result.message || "Request failed"}${retry}`;
}

function scanFormForPan(form: HTMLFormElement): string | null {
  const data = new FormData(form);
  for (const [key, raw] of data.entries()) {
    if (BANNED_CARD_FRONTS.has(normalizeName(key))) return key;
    if (typeof raw === "string" && containsPan(raw)) return key;
  }
  return null;
}

async function mountPay(root: HTMLElement): Promise<void> {
  if (root.querySelector("#pf-public-pay-form")) return;
  let nonce = "";
  const nonceInput = input("pf-public-nonce", "hidden", { name: "nonce", "aria-label": "Submission nonce" });
  const hpInput = input("pf-public-pay-hp", "text", { name: "_hp", tabindex: "-1", autocomplete: "off" });
  hpInput.className = "pf-hp";
  hpInput.setAttribute("aria-hidden", "true");
  const contractId = input("pf-public-contract-id", "text", { name: "contractId", autocomplete: "off", placeholder: "PEL-C-... or contract id" });
  const classification = h("select", { id: "pf-public-classification", name: "dataClassification" },
    h("option", { value: "ach_payment_notice" }, "ACH payment notice"),
    h("option", { value: "check_notice" }, "Check notice"),
  ) as HTMLSelectElement;
  const amount = input("pf-public-amount", "text", { name: "amount", inputmode: "decimal", placeholder: "0.00" });
  const payerName = input("pf-public-payer-name", "text", { name: "payerName", autocomplete: "name" });
  const routing = input("pf-public-routing-number", "text", { name: "routingNumber", inputmode: "numeric", autocomplete: "off", maxlength: "9" });
  const account = input("pf-public-account-number", "password", { name: "accountNumber", inputmode: "numeric", autocomplete: "off", maxlength: "20" });
  const consent = input("pf-public-consent-checkbox", "checkbox", { name: "consentAcknowledged" });
  const consentWrap = h("div", { class: "pf-pay-notice" },
    h("label", { for: "pf-public-consent-checkbox" },
      consent,
      " I acknowledge and provide the ACH payment notice authorization below (version 1.0).",
    ),
    h("p", { class: "pf-muted" }, CONSENT_TEXT),
  );
  const errorHost = h("div", { id: "pf-public-pay-error", role: "alert" });
  const receipt = h("div", { id: "pf-public-receipt", role: "status", "aria-live": "polite" });
  const submitButton = h("button", { id: "pf-public-pay-submit", class: "pf-button", type: "submit" }, "Submit Payment Notice");
  const form = h("form", { id: "pf-public-pay-form", class: "pf-panel pf-stack", novalidate: true },
    h("div", { class: "pf-pay-notice", role: "note" },
      h("strong", null, "Credit and debit card numbers are NOT accepted."),
      " This form accepts ACH payment notices or check notices only. Card data is rejected by card-number and Luhn checks.",
    ),
    nonceInput,
    h("div", { class: "pf-honeypot-wrap", "aria-hidden": "true" }, h("label", { for: "pf-public-pay-hp" }, "Leave blank"), hpInput),
    field("pf-public-contract-id", "Contract ID", contractId),
    h("div", { class: "pf-field" }, h("label", { for: "pf-public-classification" }, "Notice classification"), classification),
    field("pf-public-amount", "Amount", amount),
    field("pf-public-payer-name", "Payer name", payerName),
    field("pf-public-routing-number", "ABA routing number (9 digits)", routing),
    field("pf-public-account-number", "Bank account number", account),
    consentWrap,
    errorHost,
    h("div", { class: "pf-row" }, submitButton),
    receipt,
  );
  const updateClassification = () => {
    const ach = classification.value === "ach_payment_notice";
    (routing.closest(".pf-field") as HTMLElement | null)?.toggleAttribute("hidden", !ach);
    (account.closest(".pf-field") as HTMLElement | null)?.toggleAttribute("hidden", !ach);
    consentWrap.toggleAttribute("hidden", !ach);
  };
  classification.addEventListener("change", updateClassification);
  try {
    nonce = await fetchPublicNonce();
    nonceInput.value = nonce;
  } catch (error) {
    replaceChildren(errorHost, h("div", { class: "pf-error" }, error instanceof Error ? error.message : String(error)));
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      replaceChildren(errorHost);
      replaceChildren(receipt);
      const panField = scanFormForPan(form);
      if (panField) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, "400 E_PF_PAN_DETECTED — Payment-card-like data is prohibited in this payload."));
        return;
      }
      const isAch = classification.value === "ach_payment_notice";
      if (isAch && !consent.checked) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, "400 E_PF_ACH_AUTH_REQUIRED — ACH notice consent acknowledgment is required."));
        return;
      }
      submitButton.disabled = true;
      try {
        if (!nonceInput.value) {
          nonce = await fetchPublicNonce();
          nonceInput.value = nonce;
        }
        const body: Record<string, unknown> = {
          nonce: nonceInput.value.trim(),
          _hp: hpInput.value,
          contractId: contractId.value.trim() || undefined,
          dataClassification: classification.value,
          amount: amount.value.trim(),
          payerName: payerName.value.trim(),
          ...(isAch
            ? {
                routingNumber: routing.value.trim(),
                accountNumber: account.value.trim(),
                authorizationMethod: "public_notice",
                consentVersion: CONSENT_VERSION,
                consentText: CONSENT_TEXT,
                consentAcknowledged: consent.checked,
              }
            : {}),
        };
        const result = await requestJson("POST", "/public/premium-finance/pay", body);
        if (result.ok && result.status === 201) {
          const noticeId = String(result.data?.noticeId ?? result.data?.id ?? "");
          replaceChildren(receipt,
            h("div", { class: "pf-receipt" },
              h("h2", null, "Payment Notice Received"),
              h("p", null, `Notice ID: ${noticeId}`),
              h("p", null, `Status: ${String(result.data?.status ?? "received")}`),
              h("p", { class: "pf-muted" }, "This is a pending payment notice only. No automatic bank debit was initiated."),
            ),
          );
          routing.value = "";
          account.value = "";
          consent.checked = false;
          form.reset();
          if (nonce) {
            nonce = "";
          }
          try {
            nonce = await fetchPublicNonce();
            nonceInput.value = nonce;
          } catch {
            nonce = "";
          }
        } else {
          replaceChildren(errorHost, h("div", { class: "pf-error" }, errorTextFor(result)));
          try {
            nonce = await fetchPublicNonce();
            nonceInput.value = nonce;
          } catch {
            nonce = "";
          }
        }
      } catch (error) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, error instanceof Error ? error.message : String(error)));
      } finally {
        submitButton.disabled = false;
      }
    })();
  });
  updateClassification();
  replaceChildren(root,
    h("div", { class: "pf-public-shell pf-stack" },
      h("h1", null, "Premium Finance Payment Notice"),
      h("p", { class: "pf-muted" }, "Submit a pending ACH payment notice or check notice for Pelican Premium Finance LLC (Demo)."),
      form,
    ),
  );
}

async function mountContact(root: HTMLElement): Promise<void> {
  if (root.querySelector("#pf-public-contact-form")) return;
  let nonce = "";
  const nonceInput = input("pf-public-contact-nonce", "hidden", { name: "nonce", "aria-label": "Submission nonce" });
  const hpInput = input("pf-public-contact-hp", "text", { name: "_hp", tabindex: "-1", autocomplete: "off" });
  hpInput.className = "pf-hp";
  hpInput.setAttribute("aria-hidden", "true");
  const contactName = input("pf-public-contact-name", "text", { name: "contactName", autocomplete: "name" });
  const email = input("pf-public-contact-email", "email", { name: "email", autocomplete: "email" });
  const phone = input("pf-public-contact-phone", "tel", { name: "phone", autocomplete: "tel" });
  const inquiryType = h("select", { id: "pf-public-contact-type", name: "inquiryType" },
    h("option", { value: "general" }, "General"),
    h("option", { value: "quote_request" }, "Quote request"),
    h("option", { value: "agency_onboarding" }, "Agency onboarding"),
    h("option", { value: "billing" }, "Billing"),
  ) as HTMLSelectElement;
  const subject = input("pf-public-contact-subject", "text", { name: "subject" });
  const message = h("textarea", { id: "pf-public-contact-message", name: "message", rows: "5" }) as HTMLTextAreaElement;
  const errorHost = h("div", { id: "pf-public-contact-error", role: "alert" });
  const receipt = h("div", { id: "pf-public-contact-receipt", role: "status", "aria-live": "polite" });
  const submitButton = h("button", { id: "pf-public-contact-submit", class: "pf-button", type: "submit" }, "Send Inquiry");
  const form = h("form", { id: "pf-public-contact-form", class: "pf-panel pf-stack", novalidate: true },
    nonceInput,
    h("div", { class: "pf-honeypot-wrap", "aria-hidden": "true" }, h("label", { for: "pf-public-contact-hp" }, "Leave blank"), hpInput),
    field("pf-public-contact-name", "Contact name", contactName),
    field("pf-public-contact-email", "Email", email),
    field("pf-public-contact-phone", "Phone (optional)", phone),
    h("div", { class: "pf-field" }, h("label", { for: "pf-public-contact-type" }, "Inquiry type"), inquiryType),
    field("pf-public-contact-subject", "Subject", subject),
    h("div", { class: "pf-field" }, h("label", { for: "pf-public-contact-message" }, "Message"), message),
    errorHost,
    h("div", { class: "pf-row" }, submitButton),
    receipt,
  );
  try {
    nonce = await fetchPublicNonce();
    nonceInput.value = nonce;
  } catch (error) {
    replaceChildren(errorHost, h("div", { class: "pf-error" }, error instanceof Error ? error.message : String(error)));
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      replaceChildren(errorHost);
      replaceChildren(receipt);
      const panField = scanFormForPan(form);
      if (panField) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, "400 E_PF_PAN_DETECTED — Payment-card-like data is prohibited in this payload."));
        return;
      }
      submitButton.disabled = true;
      try {
        if (!nonceInput.value) {
          nonce = await fetchPublicNonce();
          nonceInput.value = nonce;
        }
        const result = await requestJson("POST", "/public/premium-finance/contact", {
          nonce: nonceInput.value.trim(),
          _hp: hpInput.value,
          contactName: contactName.value.trim(),
          email: email.value.trim(),
          phone: phone.value.trim() || undefined,
          inquiryType: inquiryType.value,
          subject: subject.value.trim(),
          message: message.value.trim(),
        });
        if (result.ok && result.status === 201) {
          const referenceId = String(result.data?.referenceId ?? result.data?.id ?? "");
          replaceChildren(receipt,
            h("div", { class: "pf-receipt" },
              h("h2", null, "Inquiry Received"),
              h("p", null, `Reference ID: ${referenceId}`),
            ),
          );
          form.reset();
          try {
            nonce = await fetchPublicNonce();
            nonceInput.value = nonce;
          } catch {
            nonce = "";
          }
        } else {
          replaceChildren(errorHost, h("div", { class: "pf-error" }, errorTextFor(result)));
          try {
            nonce = await fetchPublicNonce();
            nonceInput.value = nonce;
          } catch {
            nonce = "";
          }
        }
      } catch (error) {
        replaceChildren(errorHost, h("div", { class: "pf-error" }, error instanceof Error ? error.message : String(error)));
      } finally {
        submitButton.disabled = false;
      }
    })();
  });
  replaceChildren(root,
    h("div", { class: "pf-public-shell pf-stack" },
      h("h1", null, "Contact Pelican Premium Finance LLC"),
      h("p", { class: "pf-muted" }, "Send a general question, quote request, agency onboarding inquiry, or billing question."),
      form,
    ),
  );
}

function bootPublic(): void {
  const root = document.getElementById("pf-public-root");
  const app = document.getElementById("pf-app");
  if (!root || !app) return;
  const page = app.dataset.page ?? "";
  if (page === "pay") void mountPay(root);
  else if (page === "contact") void mountContact(root);
}

void bootPublic();
