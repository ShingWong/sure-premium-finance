// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Commercial
// Project Sure — full premium-finance SureVerticalManifest.

import { PF_MANIFEST_SKELETON } from "@shing.wong/sure-premium-finance-model";
import { checkDisableBlockers, createPublicRoutes, createRoutes } from "./routes.js";

export const PF_MANIFEST = Object.freeze({
  ...PF_MANIFEST_SKELETON,
  createRoutes: (ports: any) => createRoutes(ports),
  createPublicRoutes: (ports: any) => createPublicRoutes(ports),
  checkDisableBlockers,
});
