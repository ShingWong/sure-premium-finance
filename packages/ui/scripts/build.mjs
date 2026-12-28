// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — packages/ui build pipeline: sure-factor catalog components,
// sure-ui themes, 4 presentation skins, tsc compile and esbuild browser bundles.

import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { generateClientComponent } from "@shing.wong/sure-factor";
import { COMPONENTS, MAIL_COMPONENTS, compose } from "@shing.wong/sure-ui/compose";
import { PF_TABLES } from "@shing.wong/sure-premium-finance-model";

const here = dirname(fileURLToPath(import.meta.url));
const UI_ROOT = resolve(here, "..");
const REPO_ROOT = resolve(UI_ROOT, "..", "..");
const DIST = join(UI_ROOT, "dist");
const GENERATED = join(UI_ROOT, "src", "generated");
const require = createRequire(import.meta.url);
const THEMES = ["nord", "forest", "dracula", "dark", "positronic", "vision-system", "vision-atkinson"];
const SKINS = ["classic", "compact", "ledger", "executive"];
const UI_COMPONENTS = COMPONENTS.filter((name) => !MAIL_COMPONENTS.includes(name));
const SPDX = "SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial";

function dataType(type) {
  switch (type) {
    case "text":
      return "TEXT";
    case "bigint":
      return "BIGINT";
    case "integer":
      return "INTEGER";
    case "boolean":
      return "BOOLEAN";
    case "json":
      return "JSON";
    case "timestamp":
      return "TEXT";
    default:
      return "TEXT";
  }
}

function defaultValueFor(value) {
  if (value === undefined) return null;
  if (typeof value === "string") return `'${value}'`;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value);
}

export function buildPfSchemaInfo() {
  return {
    tables: PF_TABLES.map((table) => ({
      tableName: table.name,
      schema: "",
      columns: table.columns.map((column) => ({
        columnName: column.name,
        dataType: dataType(column.type),
        isNullable: Boolean(column.nullable),
        maxLength: null,
        defaultValue: defaultValueFor(column.default),
        isPrimaryKey: column.primaryKey === true,
        foreignKey: column.references
          ? { table: column.references.table, column: column.references.column }
          : null,
        comment: column.comment ?? null,
        group: null,
        enumValues: column.enumValues ? [...column.enumValues] : null,
      })),
    })),
    indexes: PF_TABLES.flatMap((table) =>
      (table.indexes ?? []).map((index) => ({
        name: index.name ?? `${table.name}_${index.columns.join("_")}_${index.unique ? "uniq" : "idx"}`,
        table: table.name,
        columns: [...index.columns],
        ...(index.unique ? { unique: true } : {}),
        ...(index.kind ? { kind: index.kind } : index.where ? { kind: "partial" } : {}),
      })),
    ),
  };
}

async function generateComponents() {
  await mkdir(GENERATED, { recursive: true });
  const schema = buildPfSchemaInfo();
  const definitions = [
    { file: "form.ts", component: "form", exportName: "PremiumFinanceForm" },
    { file: "data-table.ts", component: "data-table", exportName: "PremiumFinanceDataTable" },
  ];
  for (const definition of definitions) {
    const output = generateClientComponent(schema, {
      tier: "production",
      component: definition.component,
      exportName: definition.exportName,
    });
    const sanitized = output.module.replace(/\n\s*style: \{ cursor: options\.onRowClick \? 'pointer' : '' \},/g, "");
    await writeFile(
      join(GENERATED, definition.file),
      `// ${SPDX}\n${sanitized}\n`,
      "utf8",
    );
  }
  return definitions.length;
}

async function main() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(join(DIST, "themes"), { recursive: true });
  await mkdir(join(DIST, "skins"), { recursive: true });
  const generatedCount = await generateComponents();

  const tscBin = require.resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tscBin, "-p", join(UI_ROOT, "tsconfig.json")], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });

  for (const theme of THEMES) {
    const css = compose({ theme, components: UI_COMPONENTS, mobile: true });
    const header = `/* ${SPDX} — sure-ui ${theme} theme */\n`;
    await writeFile(join(DIST, "themes", `${theme}.css`), header + css, "utf8");
  }
  for (const skin of SKINS) {
    const source = await readFile(join(UI_ROOT, "src", "styles", "skins", `${skin}.css`), "utf8");
    await writeFile(join(DIST, "skins", `${skin}.css`), source, "utf8");
  }
  const appCss = await readFile(join(UI_ROOT, "src", "styles", "app.css"), "utf8");
  await writeFile(join(DIST, "app.css"), appCss, "utf8");

  const common = {
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    sourcemap: false,
    minify: false,
    legalComments: "inline",
    logLevel: "warning",
    metafile: true,
  };
  const appBuild = await build({
    ...common,
    entryPoints: [join(UI_ROOT, "src", "app.ts")],
    outfile: join(DIST, "app.js"),
  });
  await writeFile(join(DIST, "app.metafile.json"), JSON.stringify(appBuild.metafile, null, 2), "utf8");
  const publicBuild = await build({
    ...common,
    entryPoints: [join(UI_ROOT, "src", "public.ts")],
    outfile: join(DIST, "public.js"),
  });
  await writeFile(join(DIST, "public.metafile.json"), JSON.stringify(publicBuild.metafile, null, 2), "utf8");

  const uiPkg = dirname(dirname(require.resolve("@shing.wong/sure-ui")));
  const fonts = join(uiPkg, "fonts");
  if (existsSync(fonts)) await cp(fonts, join(DIST, "fonts"), { recursive: true });

  const app = await stat(join(DIST, "app.js"));
  const pub = await stat(join(DIST, "public.js"));
  console.log(
    `build:ui: ${generatedCount} generated components · ${THEMES.length} themes · ${SKINS.length} skins · app.js ${app.size} B · public.js ${pub.size} B`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
