package inline

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/typo"
)

// The "screen mode" transforms (composer_common.py): the host's copy of a
// question carries stress accents and bracketed reading instructions; the
// screen's copy carries neither. A bracket whose body opens with the handout
// marker is a handout — the players see it, so it and everything inside it
// survive both passes. The same port lives in web/ts/chgk.ts for the browser.

// reHandoutShort is regexes_ru.json's handout_short, and wider than the Python
// tool's: the marker may follow a line break or start in lowercase. The letter
// after the stem keeps a lowercase «раздать …» a note to the host.
var reHandoutShort = regexp.MustCompile(`^(?:Р[Аа][Зз][Дд][Аа][Тт]|[\s\p{Z}]*(?i:раздат[ок]))`)

// IsHandoutBody reports whether a square-bracket body is a handout marker.
func IsHandoutBody(body string) bool { return reHandoutShort.MatchString(body) }

// ReplaceEscaped unescapes \[ and \] (common.py replace_escaped).
func ReplaceEscaped(s string) string {
	return strings.NewReplacer(`\[`, "[", `\]`, "]").Replace(s)
}

func isEscapedBracket(r []rune, i int) bool {
	return r[i] == '\\' && i+1 < len(r) && (r[i+1] == '[' || r[i+1] == ']')
}

// matchingSquareBracket returns the index of the "]" closing the "[" at i,
// counting nesting and skipping escaped brackets, or -1.
func matchingSquareBracket(r []rune, i int) int {
	if i >= len(r) || r[i] != '[' {
		return -1
	}
	depth := 0
	for i < len(r) {
		if isEscapedBracket(r, i) {
			i += 2
			continue
		}
		switch r[i] {
		case '[':
			depth++
		case ']':
			depth--
			if depth == 0 {
				return i
			}
		}
		i++
	}
	return -1
}

// RemoveAccents drops combining stress marks everywhere but inside handout
// brackets.
func RemoveAccents(s string) string {
	r := []rune(s)
	var b strings.Builder
	prev := 0
	for i := 0; i < len(r); {
		if isEscapedBracket(r, i) {
			i += 2
			continue
		}
		if r[i] != '[' {
			i++
			continue
		}
		end := matchingSquareBracket(r, i)
		if end < 0 {
			i++
			continue
		}
		if IsHandoutBody(string(r[i+1 : end])) {
			b.WriteString(dropAccents(string(r[prev:i])))
			b.WriteString(string(r[i : end+1]))
			prev = end + 1
		}
		i = end + 1
	}
	b.WriteString(dropAccents(string(r[prev:])))
	return b.String()
}

func dropAccents(s string) string { return strings.ReplaceAll(s, "́", "") }

// RemoveSquareBrackets drops the host-only bracketed notes, keeping handout
// brackets, then unescapes the literal ones. A note set in italics on its own,
// "_[note]_", goes with its underscores, or they would turn the rest of the line
// italic; and when the note is followed by a space, the spaces before it go too,
// so the text either side keeps a single one.
func RemoveSquareBrackets(s string) string {
	r := []rune(s)
	var notes [][2]int
	for i := 0; i < len(r); {
		if isEscapedBracket(r, i) {
			i += 2
			continue
		}
		end := -1
		if r[i] == '[' {
			end = matchingSquareBracket(r, i)
		}
		if end < 0 {
			i++
			continue
		}
		if !IsHandoutBody(string(r[i+1 : end])) {
			notes = append(notes, [2]int{i, end + 1})
		}
		i = end + 1
	}
	if len(notes) == 0 {
		return ReplaceEscaped(s)
	}
	var styled map[[2]int][2]int
	if strings.Contains(s, "_") {
		styled = italicNoteSpans(r, notes)
	}
	isSpace := func(c rune) bool { return strings.ContainsRune(noteSpaces, c) }
	var out []rune
	prev := 0
	for _, note := range notes {
		span, ok := styled[note]
		if !ok {
			span = note
		}
		start, end := span[0], span[1]
		preceding := r[prev:start]
		if end < len(r) && isSpace(r[end]) {
			preceding = trimRightRunes(preceding, isSpace)
			for end+1 < len(r) && isSpace(r[end+1]) {
				end++
			}
		} else {
			preceding = trimRightRunes(preceding, func(c rune) bool { return c == ' ' })
		}
		out = append(out, preceding...)
		prev = end
	}
	out = append(out, r[prev:]...)
	return ReplaceEscaped(strings.TrimSpace(string(out)))
}

// noteSpaces are the spaces a removed note's surroundings are trimmed of:
// space, no-break space, thin space and narrow no-break space.
const noteSpaces = " \u00a0\u2009\u202f"

func trimRightRunes(r []rune, drop func(rune) bool) []rune {
	n := len(r)
	for n > 0 && drop(r[n-1]) {
		n--
	}
	return r[:n]
}

// italicNoteSpans maps each note that is all an italic run holds to the run,
// underscores included. Underscores that are not markup are masked first: the
// notes themselves, escaped ones, and the ones inside links and inside
// (img …), (aud …), (screen …) and (hidden-comment …).
func italicNoteSpans(r []rune, notes [][2]int) map[[2]int][2]int {
	masked := slices.Clone(r)
	for _, n := range notes {
		for i := n[0]; i < n[1]; i++ {
			masked[i] = ' '
		}
	}
	for i := 0; i+1 < len(masked); i++ {
		if masked[i] == '\\' && masked[i+1] == '_' {
			masked[i], masked[i+1] = ' ', ' '
		}
	}
	text := string(masked)
	for _, sp := range typo.URLSpans(text) {
		from, to := utf8.RuneCountInString(text[:sp[0]]), utf8.RuneCountInString(text[:sp[1]])
		maskUnderscores(masked[from:to])
	}
	for _, loc := range reDirectiveOpen.FindAllStringIndex(text, -1) {
		start := utf8.RuneCountInString(text[:loc[0]])
		if end := findMatchingBracket(masked, start); end >= 0 {
			maskUnderscores(masked[start : end+1])
		}
	}
	// re.finditer over (?<!_)(?P<marker>_+)(?!_)(?P<body>.*?)(?P=marker): a whole
	// run of underscores opens, the nearest equal run closes, and the search
	// resumes after the close.
	out := map[[2]int][2]int{}
	for i := 0; i < len(masked); {
		if masked[i] != '_' || (i > 0 && masked[i-1] == '_') {
			i++
			continue
		}
		n := 0
		for i+n < len(masked) && masked[i+n] == '_' {
			n++
		}
		closing := indexRunes(masked, i+n, n)
		if closing < 0 {
			i++
			continue
		}
		body := masked[i+n : closing]
		if len(body) > 0 && strings.TrimSpace(string(body)) == "" {
			out[[2]int{i + n, closing}] = [2]int{i, closing + n}
		}
		i = closing + n
	}
	return out
}

// reDirectiveOpen finds the directives whose parentheses may hold underscores
// that are not italics.
var reDirectiveOpen = regexp.MustCompile(`\((?:img|aud|screen|hidden-comment)[\s)]`)

func maskUnderscores(r []rune) {
	for i, c := range r {
		if c == '_' {
			r[i] = 'x'
		}
	}
}

// indexRunes is the first index from start where n underscores begin.
func indexRunes(r []rune, start, n int) int {
	for i := start; i+n <= len(r); i++ {
		j := 0
		for j < n && r[i+j] == '_' {
			j++
		}
		if j == n {
			return i
		}
	}
	return -1
}

// Span is one top-level square-bracket run: Start and End are byte offsets of
// the "[" and just past the "]", Body what stands between them.
type Span struct {
	Start, End int
	Body       string
}

// BracketSpans lists the top-level "[…]" runs of s, nesting counted and escaped
// brackets skipped (chgk.ts bracketSpans).
func BracketSpans(s string) []Span {
	r := []rune(s)
	var out []Span
	byteAt := func(i int) int { return len(string(r[:i])) }
	for i := 0; i < len(r); {
		if isEscapedBracket(r, i) {
			i += 2
			continue
		}
		if r[i] != '[' {
			i++
			continue
		}
		end := matchingSquareBracket(r, i)
		if end < 0 {
			i++
			continue
		}
		out = append(out, Span{Start: byteAt(i), End: byteAt(end + 1), Body: string(r[i+1 : end])})
		i = end + 1
	}
	return out
}
