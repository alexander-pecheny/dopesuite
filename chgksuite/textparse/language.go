package textparse

import "code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"

// When another language's question and answer labels fit a package more than
// mismatchRatio times as often as the chosen one's, on at least
// minMismatchLabels lines, the package is in that language. The ratio leaves
// alone the languages whose markers overlap, such as by and by_tar.
const (
	mismatchRatio     = 2
	minMismatchLabels = 4
)

// LikelyLanguage is the language whose labels a package uses, when that is not
// the one it is about to be parsed in, and "" otherwise.
func LikelyLanguage(text, language string) string {
	if language == "" {
		language = i18n.DefaultLanguage
	}
	lines := splitLines(text)
	chosen := labelLines(lines, language)
	best, bestCount := "", 0
	for _, l := range i18n.Languages() {
		if n := labelLines(lines, l); n > bestCount {
			best, bestCount = l, n
		}
	}
	if best == language || bestCount < minMismatchLabels || bestCount <= mismatchRatio*chosen {
		return ""
	}
	return best
}

// labelLines counts the lines that a language's own question or answer marker
// matches.
func labelLines(lines []string, language string) int {
	rx, err := i18n.LoadRegexes(language)
	if err != nil {
		return 0
	}
	n := 0
	for _, line := range lines {
		for _, k := range []string{"question", "answer"} {
			if re := rx.Get(k); re != nil && re.MatchString(line) {
				n++
			}
		}
	}
	return n
}
