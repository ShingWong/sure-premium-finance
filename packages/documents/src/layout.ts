// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — safe layout builders backed by @shing.wong/sure-document.

import { renderDocument } from "@shing.wong/sure-document";

export interface DocumentLine {
  readonly label?: string;
  readonly value: string;
}

export interface DocumentTable {
  readonly columns: readonly { readonly label: string; readonly field: string; readonly align?: "left" | "right" | "center" }[];
  readonly rows: readonly Record<string, unknown>[];
}

export function renderSafeDocument(input: {
  readonly title: string;
  readonly subtitle?: string;
  readonly lines: readonly DocumentLine[];
  readonly table?: DocumentTable;
}): { readonly html: string; readonly sheetCount: number } {
  const elements: Record<string, unknown>[] = [
    {
      kind: "text",
      x: 36,
      y: 36,
      w: 540,
      h: 20,
      text: input.title,
      bold: true,
      size: 15,
    },
  ];
  if (input.subtitle) {
    elements.push({
      kind: "text",
      x: 36,
      y: 58,
      w: 540,
      h: 14,
      text: input.subtitle,
      size: 9,
    });
  }
  let cursorY = input.subtitle ? 80 : 60;
  for (const line of input.lines.slice(0, 18)) {
    const text = line.label ? `${line.label}: ${line.value}` : line.value;
    elements.push({
      kind: "text",
      x: 36,
      y: cursorY,
      w: 540,
      h: 12,
      text,
      size: 9,
    });
    cursorY += 13;
  }
  if (input.table && input.table.rows.length > 0) {
    const tableY = Math.min(Math.max(cursorY + 8, 96), 360);
    elements.push({
      kind: "table",
      x: 36,
      y: tableY,
      w: 540,
      h: 600,
      columns: input.table.columns.map((column) => ({
        label: column.label,
        field: column.field,
        ...(column.align ? { align: column.align } : {}),
      })),
      rows: input.table.rows,
      repeatHeader: true,
      rowHeight: 14,
    });
  }
  const result = renderDocument({
    layout: {
      mode: "flow",
      sheet: { size: "letter", orientation: "portrait", margins: 36 },
      bands: [{ elements }],
    },
    data: { params: {}, rows: [] },
  });
  return { html: result.html, sheetCount: result.sheetCount };
}
