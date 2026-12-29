// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — entry point for the packaged standalone Node 22 SEA.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { main } from "../packages/cli/dist/cli.js";

// The packaged prelude extracts embedded assets into SURE_APP_UI_DIR.
if (process.env.SURE_APP_UI_DIR) {
  const contracts = join(process.env.SURE_APP_UI_DIR, "contracts", "engines.json");
  if (existsSync(contracts)) process.env.SURE_STORE_CONTRACTS = contracts;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
