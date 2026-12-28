// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — TypeScript Compiler AST no-float lint for packages/rules/src.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BANNED_IDENTIFIERS = new Set([
  "parseFloat",
  "Number",
  "Math",
  "Float32Array",
  "Float64Array",
  "DataView",
  "isNaN",
  "isFinite",
]);

const BANNED_PROPERTY_METHODS = new Set(["toFixed", "toPrecision", "toExponential"]);

const ARITHMETIC_BINARY_OPERATORS = new Set([
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
]);

const ALLOWED_DB_NUMBER_MEMBERS = new Set([
  "MIN_SAFE_INTEGER",
  "MAX_SAFE_INTEGER",
  "isSafeInteger",
]);

function isDbCodecFile(fileName) {
  return /(^|\/)db-codec\.ts$/.test(fileName.replaceAll("\\", "/"));
}

function isFloatingOrScientificLiteral(node, sourceFile) {
  const text = node.getText(sourceFile);
  if (/^0[xXbBoO]/.test(text)) return false;
  return text.includes(".") || text.includes("e") || text.includes("E");
}

export function scanSource(fileName, sourceText) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const dbCodec = isDbCodecFile(fileName);
  const violations = [];

  const report = (node, message) => {
    const start = node.getStart(sourceFile);
    const pos = sourceFile.getLineAndCharacterOfPosition(start);
    violations.push({
      fileName,
      line: pos.line + 1,
      column: pos.character + 1,
      message,
    });
  };

  const visit = (node, parent, inToDbRational) => {
    if (node.kind === ts.SyntaxKind.NumericLiteral) {
      if (isFloatingOrScientificLiteral(node, sourceFile)) {
        report(node, `floating-point or scientific literal is forbidden: ${node.getText(sourceFile)}`);
      }
    }

    if (ts.isIdentifier(node)) {
      const name = node.text;
      if (dbCodec) {
        if (name === "Number") {
          const isAllowedMember =
            parent !== undefined &&
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === node &&
            ALLOWED_DB_NUMBER_MEMBERS.has(parent.name.text);
          const isAllowedConversion =
            parent !== undefined &&
            ts.isCallExpression(parent) &&
            parent.expression === node &&
            inToDbRational;
          if (!isAllowedMember && !isAllowedConversion) {
            report(
              node,
              "Number is only permitted as MIN/MAX_SAFE_INTEGER, isSafeInteger, or conversion inside toDbRational",
            );
          }
        } else if (BANNED_IDENTIFIERS.has(name)) {
          report(node, `forbidden floating-point identifier: ${name}`);
        }
      } else if (BANNED_IDENTIFIERS.has(name)) {
        report(node, `forbidden floating-point identifier: ${name}`);
      }
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      if (BANNED_PROPERTY_METHODS.has(node.name.text)) {
        report(node, `forbidden floating-point method: .${node.name.text}`);
      }
    }

    if (
      ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.PlusToken
    ) {
      report(node, "unary plus coercion is forbidden");
    }

    if (dbCodec && ts.isBinaryExpression(node)) {
      if (ARITHMETIC_BINARY_OPERATORS.has(node.operatorToken.kind)) {
        report(node, "numeric arithmetic operators are forbidden in db-codec.ts");
      }
    }

    let childInToDb = inToDbRational;
    if (
      dbCodec &&
      ts.isFunctionDeclaration(node) &&
      node.name !== undefined &&
      node.name.text === "toDbRational"
    ) {
      childInToDb = true;
    }
    ts.forEachChild(node, (child) => visit(child, node, childInToDb));
  };

  visit(sourceFile, undefined, false);
  return violations;
}

function collectTypeScriptFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTypeScriptFiles(fullPath));
    } else if (entry.isFile() && extname(entry.name) === ".ts") {
      files.push(fullPath);
    }
  }
  return files;
}

export function runNoFloatCheck(options = {}) {
  const root = resolve(options.root ?? ROOT);
  const sourceDirectory = resolve(root, "packages/rules/src");
  const files = collectTypeScriptFiles(sourceDirectory);
  const violations = [];
  for (const fullPath of files) {
    const rel = relative(root, fullPath).replaceAll("\\", "/");
    const text = readFileSync(fullPath, "utf8");
    violations.push(...scanSource(rel, text));
  }
  return Object.freeze({
    ok: violations.length === 0,
    filesScanned: files.length,
    violations: Object.freeze(violations),
  });
}

function main() {
  const result = runNoFloatCheck();
  if (!result.ok) {
    console.error(`check:no-float FAILED (${result.violations.length} violation(s)):`);
    for (const violation of result.violations) {
      console.error(
        `  - ${violation.fileName}:${violation.line}:${violation.column}: ${violation.message}`,
      );
    }
    process.exit(1);
  }
  console.log(
    `check:no-float OK (${result.filesScanned} TypeScript files scanned: 0 violations)`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
