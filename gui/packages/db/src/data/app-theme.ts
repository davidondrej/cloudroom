import { eq } from "drizzle-orm";
import {
  defaultAppTheme,
  defaultFaviconColor,
  type FaviconColorPreference,
} from "@cloudroom/domain";
import type { DbConnection } from "../connection.js";
import { appTheme } from "../schema.js";
import { findOneRow, upsertRow } from "./table-ops.js";

const APPEARANCE_ROW_KEY = "current";

function loadCurrentAppearance(db: DbConnection) {
  return findOneRow(db, appTheme, eq(appTheme.id, APPEARANCE_ROW_KEY));
}

export function getStoredThemeId(db: DbConnection): string {
  return loadCurrentAppearance(db)?.themeId ?? defaultAppTheme.themeId;
}

export function getStoredFaviconColor(
  db: DbConnection,
): FaviconColorPreference {
  return loadCurrentAppearance(db)?.faviconColor ?? defaultFaviconColor;
}

export function setStoredAppearance(
  db: DbConnection,
  appearance: { themeId: string; faviconColor: FaviconColorPreference },
): void {
  const updatedAt = Date.now();
  upsertRow(db, appTheme, {
    target: appTheme.id,
    values: {
      id: APPEARANCE_ROW_KEY,
      themeId: appearance.themeId,
      faviconColor: appearance.faviconColor,
      updatedAt,
    },
    set: {
      themeId: appearance.themeId,
      faviconColor: appearance.faviconColor,
      updatedAt,
    },
  });
}
