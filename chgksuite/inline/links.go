package inline

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

// NamedLink is "(url text|address)", a link shown by its text. Only metadata may
// hold one (fsource.IsMetadata): a question's links have to be readable on paper.
type NamedLink struct {
	Start, End int // byte offsets of the directive
	Text, URL  string
}

const urlOpen = "(url"

var (
	reURLMask    = regexp.MustCompile("\x00URL(\\d+)\x00")
	linkUnescape = strings.NewReplacer(`\(`, "(", `\)`, ")", `\|`, "|", `\_`, "_", `\~`, "~")
)

// NamedLinks finds every named link. Paired brackets need no escaping, the last
// "|" separates the address, and a directive without an http(s) one stays text.
// chgk.ts namedLinks is the browser's copy.
func NamedLinks(s string) []NamedLink {
	var out []NamedLink
	for i := 0; i < len(s); i++ {
		if !strings.HasPrefix(s[i:], urlOpen) {
			continue
		}
		end, bar := closeNamedLink(s, i)
		if end < 0 || bar < 0 {
			continue
		}
		body := s[i+len(urlOpen) : bar]
		text, addr := strings.TrimSpace(body), strings.TrimSpace(s[bar+1:end])
		_, host, _ := strings.Cut(addr, "://")
		if text == "" || strings.TrimLeftFunc(body, unicode.IsSpace) == body || !HasScheme(addr) || host == "" || strings.ContainsFunc(addr, unicode.IsSpace) {
			continue
		}
		out = append(out, NamedLink{Start: i, End: end + 1, Text: linkUnescape.Replace(text), URL: addr})
		i = end
	}
	return out
}

// closeNamedLink is where the bracket at i closes, and the last "|" before that.
func closeNamedLink(s string, i int) (end, bar int) {
	depth := 0
	bar = -1
	for j := i; j < len(s); j++ {
		switch s[j] {
		case '\\':
			j++
		case '|':
			bar = j
		case '(':
			depth++
		case ')':
			if depth--; depth == 0 {
				return j, bar
			}
		}
	}
	return -1, bar
}

func replaceLinks(s string, with func(i int, l NamedLink) string) string {
	var b strings.Builder
	last := 0
	for i, l := range NamedLinks(s) {
		b.WriteString(s[last:l.Start] + with(i, l))
		last = l.End
	}
	return b.String() + s[last:]
}

// UnwrapLinks leaves each named link as its text, for a place that is no rich text.
func UnwrapLinks(s string) string {
	return replaceLinks(s, func(_ int, l NamedLink) string { return l.Text })
}

// Parse is Parse4sElem that reads named links too when links is set.
func Parse(s string, links bool) []Run {
	var found []NamedLink
	if links {
		found = NamedLinks(s)
	}
	if len(found) == 0 {
		return Parse4sElem(s)
	}
	source := s
	masked := replaceLinks(s, func(i int, _ NamedLink) string { return fmt.Sprintf("\x00URL%d\x00", i) })
	unmask := func(t string) string {
		return reURLMask.ReplaceAllStringFunc(t, func(m string) string {
			n, _ := strconv.Atoi(reURLMask.FindStringSubmatch(m)[1])
			return source[found[n].Start:found[n].End]
		})
	}
	var out []Run
	for _, r := range Parse4sElem(masked) {
		if r.Kind == "screen" || r.Kind == "img" {
			out = append(out, Run{Kind: r.Kind, Text: unmask(r.Text), ForPrint: unmask(r.ForPrint), ForScreen: unmask(r.ForScreen)})
			continue
		}
		last := 0
		for _, m := range reURLMask.FindAllStringSubmatchIndex(r.Text, -1) {
			n, _ := strconv.Atoi(r.Text[m[2]:m[3]])
			out = append(out, Run{Kind: r.Kind, Text: r.Text[last:m[0]]}, Run{Kind: "hyperlink", Text: found[n].Text, Href: found[n].URL})
			last = m[1]
		}
		out = append(out, Run{Kind: r.Kind, Text: r.Text[last:]})
	}
	return out
}

// Target is the address a hyperlink run points at.
func (r Run) Target() string {
	if r.Href != "" {
		return LinkTarget(r.Href)
	}
	return LinkTarget(r.Text)
}
