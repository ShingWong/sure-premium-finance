// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — formula-injection-safe CSV projection.

const FORMULA_START = new Set(["=", "+", "-", "@", "\t", "\r"]);

export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (text.length > 0 && FORMULA_START.has(text[0] ?? "")) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function renderCsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(",")).join("\n") + "\n";
}
