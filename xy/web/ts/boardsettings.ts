// boardsettings.ts: the settings a board keeps for all its members. They
// travel as one encrypted JSON (boards.settings), patched whole; the dialog
// that edits them is boardsettingspanel.ts.
import { FIELD_KEYS, type FieldKey } from "./missingfields.js";

export interface BoardSettings {
  // The empty fields the red chip does not name. Stored as the ones switched
  // off, so a field added later is warned about on every board.
  warnOff: FieldKey[];
  // Cards wear a pill with each question author's initials (authorpills.ts).
  authors: boolean;
}

export const DEFAULT_SETTINGS: BoardSettings = { warnOff: [], authors: false };

export function parseSettings(raw: string): BoardSettings {
  let v: Partial<BoardSettings> = {};
  try { v = raw ? JSON.parse(raw) : {}; } catch { /* a broken value reads as the defaults */ }
  return {
    warnOff: FIELD_KEYS.filter((k) => Array.isArray(v.warnOff) && v.warnOff.includes(k)),
    authors: v.authors === true,
  };
}

export const xyBoardSettings = { parseSettings };
