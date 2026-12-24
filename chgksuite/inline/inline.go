// Package inline is the 4s inline layer shared by every exporter: it tokenizes a
// 4s text element into runs (bold/italic/img/screen/hyperlink/…), applies the
// typographic passes (backtick stress accents, non-breaking-space gluing,
// non-breaking hyphens), and parses the (img …) sizing options.
//
// It was lifted verbatim out of docx when the typst PDF exporter
// (typstdoc) needed the same text pipeline: the two exports must
// agree character-for-character on where the nbsp/nbhyphen land, so there can only
// be one copy of this.
package inline

import (
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"unicode"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/typo"
)

// run is one inline element of 4s markup (port of chgksuite _parse_4s_elem /
// xy chgk.js parse4sElem). Kind is "" for plain text, or one of italic/bold/
// underline/italicbold/boldunderline/italicunderline/italicboldunderline/strike/sc/img/screen/
// linebreak/pagebreak/hyperlink/hidden-comment.
type Run struct {
	Kind      string
	Text      string
	ForPrint  string // screen runs only
	ForScreen string // screen runs only
	Href      string // a named link's address; Text is then what it shows
}

const (
	underscorePlaceholder = "\x00UNDERSCORE\x00"
	tildePlaceholder      = "\x00TILDE\x00"
)

var rePercent = regexp.MustCompile(`(%[0-9a-fA-F]{2})+`)

// backtickReplace: a backtick before a Cyrillic letter adds a combining stress
// accent to it (chgksuite backtick_replace); otherwise the backtick is dropped.
func BacktickReplace(s string) string {
	r := []rune(s)
	var out []rune
	for i := 0; i < len(r); i++ {
		if r[i] != '`' {
			out = append(out, r[i])
			continue
		}
		if i+1 >= len(r) {
			continue
		}
		next := r[i+1]
		if isCyrillic(next) {
			out = append(out, next, '́')
			i++
		}
		// non-cyrillic after backtick: drop the backtick, keep scanning
	}
	return string(out)
}

func isCyrillic(r rune) bool {
	return (r >= 'а' && r <= 'я') || r == 'ё' || (r >= 'А' && r <= 'Я') || r == 'Ё'
}

func isSpace(r rune) bool {
	return unicode.IsSpace(r)
}

const hiddenComment = "(hidden-comment"

// Directive openings that wrap their argument in parentheses.
const (
	imgOpen    = "(img"
	screenOpen = "(screen"
	scOpen     = "(sc"
)

// How many underscores on each side spell each emphasis.
const (
	italicMarks        = 1
	boldMarks          = 2
	underlineMarks     = 3
	italicBoldMarks    = 4
	boldUnderlineMarks = 5
	// Six and more are all three styles, except seven, which the Python tool never had.
	italicUnderlineMarks = 7
)

// startsHiddenComment: the keyword must end the bracket or be followed by space,
// so a question about a "(hidden-commentary)" is not swallowed as a directive.
func startsHiddenComment(r []rune, i int) bool {
	if !hasPrefixAt(r, i, hiddenComment) {
		return false
	}
	j := i + len(hiddenComment)
	return j >= len(r) || r[j] == ')' || isSpace(r[j])
}

// dropHiddenComments removes hidden-comment runs and welds the plain text back
// together, so the space the directive took with it is not counted twice.
func dropHiddenComments(parts []Run) []Run {
	var result []Run
	justDropped := false
	for _, p := range parts {
		if p.Kind == "hidden-comment" {
			justDropped = true
			continue
		}
		if justDropped && p.Kind == "" && len(result) > 0 && result[len(result)-1].Kind == "" {
			result[len(result)-1].Text += p.Text
		} else {
			result = append(result, p)
		}
		justDropped = false
	}
	return result
}

func hasPrefixAt(r []rune, i int, p string) bool {
	pr := []rune(p)
	if i+len(pr) > len(r) {
		return false
	}
	for k, c := range pr {
		if r[i+k] != c {
			return false
		}
	}
	return true
}

func findMatchingBracket(r []rune, index int) int {
	open := r[index]
	var clo rune
	switch open {
	case '(':
		clo = ')'
	case '[':
		clo = ']'
	case '{':
		clo = '}'
	default:
		return -1
	}
	counter := 0
	for i := index; i < len(r); i++ {
		if r[i] == open {
			counter++
		}
		if r[i] == clo {
			counter--
			if counter == 0 {
				return i
			}
		}
	}
	return -1
}

func findNextUnescaped(r []rune, index, length int) int {
	j := index + length
	for j < len(r) {
		if r[j] == '\\' && j+2 < len(r) {
			j += 2
		}
		if j+length <= len(r) && string(r[j:j+length]) == string(r[index:index+length]) {
			return j
		}
		j++
	}
	return -1
}

func ProcessEsc(s string) string {
	s = strings.ReplaceAll(s, "\\_", "_")
	s = strings.ReplaceAll(s, "\\.", ".")
	s = strings.ReplaceAll(s, underscorePlaceholder, "_")
	s = strings.ReplaceAll(s, tildePlaceholder, "~")
	return s
}

// Parse4sElem tokenizes a 4s inline string into runs, dropping hidden comments —
// what every exporter wants, since a hidden comment reaches no rendering.
func Parse4sElem(s string) []Run {
	return dropHiddenComments(tokenize(s))
}

// Parse4sElemKeep is the same tokenizer with the hidden comments left in, as
// Kind "hidden-comment" runs carrying their payload (chgksuite's
// keep_hidden_comments=True): for a caller reading them as directives.
func Parse4sElemKeep(s string) []Run {
	return tokenize(s)
}

func tokenize(s string) []Run {
	s = strings.ReplaceAll(s, "\\_", underscorePlaceholder)
	s = strings.ReplaceAll(s, "\\~", tildePlaceholder)

	// protect underscores/tildes inside URLs — every URL, not only the ones that
	// spell out http:// (typo.URLSpans, as composer_common does)
	{
		var b strings.Builder
		last := 0
		for _, sp := range typo.URLSpans(s) {
			b.WriteString(s[last:sp[0]])
			seg := s[sp[0]:sp[1]]
			seg = strings.ReplaceAll(seg, "_", underscorePlaceholder)
			seg = strings.ReplaceAll(seg, "~", tildePlaceholder)
			b.WriteString(seg)
			last = sp[1]
		}
		b.WriteString(s[last:])
		s = b.String()
	}

	// percent-decode (longest matches first)
	grs := dedup(rePercent.FindAllString(s, -1))
	sort.SliceStable(grs, func(i, j int) bool { return len(grs[i]) > len(grs[j]) })
	for _, gr := range grs {
		if dec, err := url.QueryUnescape(gr); err == nil {
			s = strings.ReplaceAll(s, gr, dec)
		}
	}

	r := []rune(s)
	topart, hidden := scanDirectives(r)
	hiddenStarts := map[int]bool{}
	for _, h := range hidden {
		hiddenStarts[h[0]] = true
	}

	sort.Ints(topart)
	segs := partition(r, topart)
	starts := append([]int{0}, topart...)
	var parts []Run
	for k, seg := range segs {
		text := strings.ReplaceAll(seg, "敥", "")
		parts = append(parts, Run{Kind: kindAt(hiddenStarts, starts, k), Text: text})
	}

	for idx := range parts {
		p := &parts[idx]
		if p.Text == "" {
			continue
		}
		if p.Kind == "hidden-comment" {
			body := strings.TrimSpace(p.Text)
			p.Text = ProcessEsc(strings.TrimSpace(body[len(hiddenComment) : len(body)-1]))
			continue
		}
		// A run of bare underscores is a blank to fill in, ___ed, and no emphasis.
		if strings.HasPrefix(p.Text, "_") && strings.HasSuffix(p.Text, "_") && strings.Trim(p.Text, "_") != "" {
			pr := []rune(p.Text)
			j := 1
			for j < len(pr) && pr[j] == '_' && pr[len(pr)-j-1] == '_' {
				j++
			}
			p.Text = string(pr[j : len(pr)-j])
			switch {
			case j == italicMarks:
				p.Kind = "italic"
			case j == boldMarks:
				p.Kind = "bold"
			case j == underlineMarks:
				p.Kind = "underline"
			case j == italicBoldMarks:
				p.Kind = "italicbold"
			case j == boldUnderlineMarks:
				p.Kind = "boldunderline"
			case j == italicUnderlineMarks:
				p.Kind = "italicunderline"
			default:
				p.Kind = "italicboldunderline"
			}
		}
		if strings.HasPrefix(p.Text, "~") && strings.HasSuffix(p.Text, "~") {
			p.Kind = "strike"
			p.Text = strings.TrimPrefix(strings.TrimSuffix(p.Text, "~"), "~")
		}
		if p.Text == "(PAGEBREAK)" {
			p.Kind = "pagebreak"
			p.Text = ""
		}
		if p.Text == "(LINEBREAK)" {
			p.Kind = "linebreak"
			p.Text = ""
		}
		if len([]rune(p.Text)) > len(imgOpen) && strings.HasPrefix(p.Text, imgOpen) {
			if !strings.HasSuffix(p.Text, ")") {
				p.Text += ")"
			}
			pr := []rune(p.Text)
			p.Text = string(pr[len(imgOpen) : len(pr)-1])
			p.Kind = "img"
		}
		if len([]rune(p.Text)) > len(screenOpen) && strings.HasPrefix(p.Text, screenOpen) {
			if !strings.HasSuffix(p.Text, ")") {
				p.Text += ")"
			}
			pr := []rune(p.Text)
			inner := string(pr[len(screenOpen)+1 : len(pr)-1]) // past the space
			fp, fs, _ := strings.Cut(inner, "|")
			p.ForPrint = ProcessEsc(fp)
			p.ForScreen = ProcessEsc(fs)
			p.Kind = "screen"
			p.Text = ""
			continue
		}
		if isLink(p.Text) {
			p.Kind = "hyperlink"
		}
		if len([]rune(p.Text)) > len(scOpen) && strings.HasPrefix(p.Text, scOpen) {
			if !strings.HasSuffix(p.Text, ")") {
				p.Text += ")"
			}
			pr := []rune(p.Text)
			p.Text = string(pr[len(scOpen) : len(pr)-1])

			p.Kind = "sc"
		}
		p.Text = ProcessEsc(p.Text)
	}
	return parts
}

// kindAt marks segment k by the offset it starts at, which is how chgksuite tells
// a hidden comment from the text around it.
func kindAt(hidden map[int]bool, starts []int, k int) string {
	if k < len(starts) && hidden[starts[k]] {
		return "hidden-comment"
	}
	return ""
}

func partition(r []rune, indices []int) []string {
	bounds := append([]int{0}, indices...)
	bounds = append(bounds, len(r))
	var out []string
	for k := 0; k+1 < len(bounds); k++ {
		out = append(out, string(r[bounds[k]:bounds[k+1]]))
	}
	return out
}

func dedup(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// URLQuote mirrors urllib.parse.quote(url, safe=HYPERLINK_SAFE_CHARS): keep
// unreserved chars (alnum + "_.-~") and chgksuite's hyperlink-safe set;
// percent-encode every other byte (UTF-8).
func URLQuote(s string) string {
	const safe = "%/:?#[]@!$&'()*+,;="
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9',
			c == '_', c == '.', c == '-', c == '~', strings.IndexByte(safe, c) >= 0:
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// scanDirectives walks a 4s element once and reports every index the tokenizer
// cuts at, plus the [start, end) span of each hidden comment, brackets and the
// one whitespace rune it takes with it included. DropHidden reads the same walk,
// as chgk.ts's dropHidden reads its scanDirectives.
func scanDirectives(r []rune) (topart []int, hidden [][2]int) {
	i := 0
	for i < len(r) {
		if r[i] == '_' || r[i] == '~' {
			j := i + 1
			for j < len(r) && r[j] == r[i] {
				j++
			}
			length := j - i
			topart = append(topart, i)
			nxt := findNextUnescaped(r, i, length)
			if nxt != -1 {
				topart = append(topart, nxt+length)
				i = nxt + length // the next run may start right here: _a___b__
				continue
			}
		}
		if r[i] == '(' && hasPrefixAt(r, i, "(img") {
			topart = append(topart, i)
			if close := findMatchingBracket(r, i); close != -1 {
				topart = append(topart, close+1)
				i = close
			}
		}
		if r[i] == '(' && hasPrefixAt(r, i, "(screen") {
			topart = append(topart, i)
			if close := findMatchingBracket(r, i); close != -1 {
				topart = append(topart, close+1)
				i = close
			}
		}
		if startsHiddenComment(r, i) {
			// Unterminated, it stays literal: eating the rest of the field would
			// hide more than the editor meant to hide.
			if close := findMatchingBracket(r, i); close != -1 {
				start, end := i, close+1
				if start > 0 && isSpace(r[start-1]) {
					start--
				} else if end < len(r) && isSpace(r[end]) {
					end++
				}
				hidden = append(hidden, [2]int{start, end})
				topart = append(topart, start, end)
				i = close
			}
		}
		if hasPrefixAt(r, i, "(PAGEBREAK)") {
			topart = append(topart, i, i+len("(PAGEBREAK)"))
		}
		if hasPrefixAt(r, i, "(LINEBREAK)") {
			topart = append(topart, i, i+len("(LINEBREAK)"))
		}
		http := hasPrefixAt(r, i, "http://") || hasPrefixAt(r, i, "https://")
		if http || (isBareLinkStart(r[i]) && (i == 0 || !isLinkRune(r[i-1]))) {
			j := linkEnd(r, i)
			if http || reBareLink.MatchString(string(r[i:j])) {
				end := j
				if r[j-1] == ',' || r[j-1] == '.' || r[j-1] == ';' {
					end = j - 1
				}
				topart = append(topart, i, end)
				i = j
			}
		}
		i++
	}
	return topart, hidden
}

// reBareLink is a link typed without "https://": a www host, or a domain with
// a path (chgk.ts BARE_LINK). It is still a link, and the exports point it at https.
var reBareLink = regexp.MustCompile(`^(?:www\d{0,3}[.]|[a-z0-9.\-]+[.][a-z]{2,4}/)`)

func isBareLinkStart(c rune) bool { return c >= 'a' && c <= 'z' || c >= '0' && c <= '9' }

func isLinkRune(c rune) bool {
	return unicode.IsLetter(c) || unicode.IsDigit(c) || strings.ContainsRune("._@/\\-", c)
}

// linkEnd is where a link starting at i runs out: at whitespace or at a ")"
// that closes a bracket opened before the link.
func linkEnd(r []rune, i int) int {
	j := i + 1
	bracket := 0
	for j < len(r) && !(isSpace(r[j]) || (r[j] == ')' && bracket == 0)) {
		if r[j] == '(' {
			bracket++
		} else if r[j] == ')' && bracket > 0 {
			bracket--
		}
		j++
	}
	return j
}

// HasScheme says whether a link spells out its http:// or https://.
func HasScheme(s string) bool {
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

func isLink(s string) bool { return HasScheme(s) || reBareLink.MatchString(s) }

// LinkTarget is the address a hyperlink run points at: its text, given https
// when it was typed without a scheme, and URL-quoted.
func LinkTarget(s string) string {
	if !HasScheme(s) {
		s = "https://" + s
	}
	return URLQuote(s)
}

// DropHidden removes every hidden comment from raw 4s, markup and all, for a
// reader that wants a card's source text unrendered: the handout a .hndt block
// prints, the board's card titles (chgk.ts dropHidden).
func DropHidden(s string) string {
	r := []rune(s)
	_, hidden := scanDirectives(r)
	var b strings.Builder
	last := 0
	for _, h := range hidden {
		b.WriteString(string(r[last:h[0]]))
		last = h[1]
	}
	b.WriteString(string(r[last:]))
	return b.String()
}
