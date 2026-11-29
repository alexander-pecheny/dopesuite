// translit.ts — a file name with its Cyrillic spelled in Latin letters, the
// browser's copy of internal/server/translit.go. Some computers still mangle
// Cyrillic file names (in a zip above all), so every file xy names for a
// download goes through it. Both are held to internal/server/testdata/translit.json.

// The passport spelling of each letter, and the punctuation a title carries
// that a file name does not want.
const TABLE: Record<string, string> = {
  "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo",
  "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
  "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
  "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch", "ъ": "",
  "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
  "і": "i", "ї": "yi", "є": "ye", "ґ": "g", "ў": "u",
  "«": "", "»": "", "„": "", "“": "", "”": "", "–": "-", "—": "-", "№": "N",
};

const ASCII_END = 0x80;
const MARK = /\p{Mn}/u;
const UPPER = /\p{Lu}/u;
const LETTER = /\p{L}/u;

// shouting reports whether the capital at i stands in an all-caps word: the
// next letter is a capital too, or there is none and the one before is.
function shouting(rs: string[], i: number): boolean {
  for (let j = i + 1; j < rs.length; j++) {
    if (MARK.test(rs[j])) continue;
    if (LETTER.test(rs[j])) return UPPER.test(rs[j]);
    break;
  }
  return i > 0 && UPPER.test(rs[i - 1]);
}

// translit folds name to printable ASCII: Cyrillic through the table, stress
// marks dropped, anything else that is not ASCII "_". A capital stays one: all
// capitals in a capitalised word (SHCHI), otherwise the first letter (Shchi).
export function translit(name: string): string {
  const rs = Array.from(name);
  let out = "";
  rs.forEach((r, i) => {
    if (r.codePointAt(0)! < ASCII_END) { out += r; return; }
    if (MARK.test(r)) return;
    const lat = TABLE[r.toLowerCase()];
    if (lat === undefined) { out += "_"; return; }
    if (!UPPER.test(r) || lat === "") { out += lat; return; }
    out += shouting(rs, i) ? lat.toUpperCase() : lat[0].toUpperCase() + lat.slice(1);
  });
  return out;
}
