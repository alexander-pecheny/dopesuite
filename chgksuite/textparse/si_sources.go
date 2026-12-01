package textparse

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/typo"
)

// Some SI authors give a question's sources as links in the answer, the
// accepted answers or the comment, often as a hyperlink on the field's label
// itself. The SI parser moves those links into the source.

var (
	// reLinkSuffix is what follows a label's link, "Answer (URL):": the bracket
	// the reader wrote around the link and the label's own separator.
	reLinkSuffix = regexp.MustCompile(`^\)` + ws + `*([:.])`)
	// reMedia is typotools.re_media: an (img …) or (aud …), whose URL is a
	// picture, not a source.
	reMedia = regexp.MustCompile(`\((?:img|aud)` + ws + `[^)]*\)`)
	// reSeparatorsOnly is what may sit between the URLs an answer is made of.
	reSeparatorsOnly = regexp.MustCompile(`^[\s\x{00a0},;]*$`)
)

// siLinkDelimiters close a link the text puts in quotes or brackets.
var siLinkDelimiters = map[rune]string{
	'«': "»", '“': "”", '‘': "’", '"': `"`, '[': "]", '{': "}", '<': ">",
}

const siLinkPunctuation = ".,;:!?…"

// unwrapLinkedLabel undoes the reader's expansion of a link on a field label:
// "Answer (URL): text" becomes "Answer: (URL) text", so the label reads as one.
func (p *siParser) unwrapLinkedLabel(stripped string) string {
	for _, sp := range typo.URLSpans(stripped) {
		start, end := sp[0], sp[1]
		suffix := reLinkSuffix.FindStringSubmatchIndex(stripped[end:])
		if start == 0 || stripped[start-1] != '(' || suffix == nil {
			continue
		}
		prefix := strings.TrimRightFunc(stripped[:start-1], unicode.IsSpace)
		separator := stripped[end+suffix[2] : end+suffix[3]]
		label := reStyleHeading.ReplaceAllString(prefix, "$2") + separator
		for _, name := range []string{"answer", "zachet", "comment"} {
			re := p.rx.field(name)
			if re == nil {
				continue
			}
			if loc := re.FindStringIndex(label); loc != nil && loc[0] == 0 {
				return prefix + separator + " (" + stripped[start:end] + ")" + stripped[end+suffix[1]:]
			}
		}
	}
	return stripped
}

// moveFieldSources moves the links in each question's answer, accepted answers
// and comment to its source, after the sources it already has and without
// repeats.
func moveFieldSources(doc fsource.Doc) {
	for _, pair := range doc {
		q, ok := pair.Content.(*fsource.Question)
		if !ok || pair.Type != "Question" {
			continue
		}
		var sources []string
		switch src := q.Get("source").(type) {
		case string:
			sources = []string{src}
		case []any:
			for _, s := range src {
				str, _ := s.(string)
				sources = append(sources, str)
			}
		}
		moved := false
		for _, field := range []string{"answer", "zachet", "comment"} {
			value, _ := q.Get(field).(string)
			text, urls := extractFieldSources(value, field != "comment")
			if len(urls) == 0 {
				continue
			}
			q.Set(field, text)
			for _, url := range urls {
				if !containsString(sources, url) {
					sources = append(sources, url)
					moved = true
				}
			}
		}
		if !moved {
			continue
		}
		if len(sources) == 1 {
			q.Set("source", sources[0])
			continue
		}
		list := make([]any, len(sources))
		for i, s := range sources {
			list[i] = s
		}
		q.Set("source", list)
	}
}

func containsString(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// extractFieldSources is _si_extract_field_sources: the field's text with its
// links taken out, and the links. A link in quotes or brackets is part of the
// sentence, so it stays where it is (and is still a source). preserveAnswer
// keeps the links an answer opens with, since such an answer is a URL, and
// keeps the whole text when taking the links out would leave nothing.
func extractFieldSources(text string, preserveAnswer bool) (string, []string) {
	media := reMedia.FindAllStringIndex(text, -1)
	var urls []string
	var removals [][2]int
	answerURLEnd := 0
	for _, sp := range typo.URLSpans(text) {
		start, end := sp[0], sp[1]
		inMedia := false
		for _, m := range media {
			if m[0] <= start && start < m[1] {
				inMedia = true
				break
			}
		}
		if inMedia {
			continue
		}
		var before rune
		if start > 0 {
			before, _ = utf8.DecodeLastRuneInString(text[:start])
		}
		reference := before == '(' && strings.HasPrefix(text[end:], ")")
		closing, delimited := siLinkDelimiters[before]
		boundary := -1
		if delimited {
			limit := end
			if limit < len(text) {
				_, size := utf8.DecodeRuneInString(text[end:])
				limit += size
			}
			if i := strings.LastIndex(text[start:limit], closing); i >= 0 {
				boundary = start + i
			}
		}
		if boundary >= start {
			end = boundary
		}
		url := text[start:end]
		if !reference && boundary == -1 {
			url = strings.TrimRight(url, siLinkPunctuation+"»”’\"'")
			for _, pair := range [][2]string{{"[", "]"}, {"{", "}"}} {
				if strings.HasSuffix(url, pair[1]) && strings.Count(url, pair[1]) > strings.Count(url, pair[0]) {
					url = url[:len(url)-1]
				}
			}
			end = start + len(url)
		}
		urls = append(urls, url)
		if boundary >= start {
			continue
		}
		if preserveAnswer && reSeparatorsOnly.MatchString(text[answerURLEnd:start]) {
			answerURLEnd = end
			continue
		}
		if reference {
			start--
			end++
		}
		if start > 0 {
			prev, size := utf8.DecodeLastRuneInString(text[:start])
			if unicode.IsSpace(prev) && followsLink(text, end) {
				start -= size
			}
		}
		removals = append(removals, [2]int{start, end})
	}

	original := text
	for i := len(removals) - 1; i >= 0; i-- {
		text = text[:removals[i][0]] + text[removals[i][1]:]
	}
	text = typo.REW(text)
	if preserveAnswer && strings.Trim(text, siLinkPunctuation) == "" {
		text = original
	}
	return text, urls
}

// followsLink reports whether the text after a removed link lets the space
// before it go too: the end, a space or punctuation.
func followsLink(text string, end int) bool {
	if end == len(text) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(text[end:])
	return unicode.IsSpace(r) || strings.ContainsRune(siLinkPunctuation, r)
}
