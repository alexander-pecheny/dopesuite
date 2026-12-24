// Package typoedit is the typography pass the card editor's Typograph button
// runs: chgksuite's typotools (quotes → guillemets, hyphen runs → em dashes,
// percent-escapes → the text they encode) plus the non-breaking-space/hyphen
// gluing the exporters apply, over 4s source.
//
// Both halves already exist — typo is the typotools port, inline owns the gluing
// that the .docx and .pdf exporters must agree on — and neither is reimplemented
// here. What this package adds is the one thing they can't do themselves: apply
// them to a 4s *document* rather than to a field's value. Every line is split at
// its marker first (fsource.SplitMarker), because a pass that sees the raw source
// would read a list item's leading "-" as a stray hyphen and turn it into an em
// dash — silently destroying the list.
//
// NO PRODUCTION CALLER: the button runs the TypeScript port (xy/web/ts/typo.ts),
// because question text must not be posted to a server that is not allowed to
// see it. This package is the parity ORACLE, and testdata/pass_cases.json is
// read by its tests AND by xy/jstest/typo.test.js.
package typoedit

import (
	"fmt"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/inline"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/typo"
)

// opts: the typotools knobs the button promises. Percent-decoding turns the
// escapes in a pasted Wikipedia URL back into the words they stand for, which is
// what chgk sources are full of.
var opts = typo.Options{Quotes: typo.On, Dashes: true, Percent: true}

// accentOpts adds detect_accent: chgk marks stress by capitalising the vowel
// (as in "brAzer"), and this turns that into a real combining acute ("brázer").
// It is a heuristic on capitalisation, so it is its own mode rather than part of
// the default — see PassAccents.
var accentOpts = typo.Options{Quotes: typo.On, Dashes: true, Percent: true, Accents: typo.On}

// Pass typographs 4s source, marker by marker. It is idempotent: the gluing
// rules match plain spaces, so text that already carries the NBSPs is left alone.
func Pass(source string) string { return pass(source, opts) }

// PassAccents is Pass plus stress-mark detection.
func PassAccents(source string) string { return pass(source, accentOpts) }

func pass(source string, o typo.Options) string {
	lines := strings.Split(source, "\n")
	for i, line := range lines {
		prefix, rest := fsource.SplitMarker(line)
		if strings.TrimSpace(rest) == "" {
			continue
		}
		// A named link's address keeps its %-escapes: a decoded %29 would close it.
		links := inline.NamedLinks(rest)
		mask := func(k int) string { return fmt.Sprintf("|\x00%d\x00)", k) }
		for k, l := range links {
			rest = strings.Replace(rest, "|"+l.URL+")", mask(k), 1)
		}
		rest = inline.ReplaceNoBreak(typo.Typography(rest, o), inline.NoBreak{})
		for k, l := range links {
			rest = strings.Replace(rest, mask(k), "|"+l.URL+")", 1)
		}
		lines[i] = prefix + rest
	}
	return strings.Join(lines, "\n")
}
