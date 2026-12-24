// Package fsource is a Go port of chgksuite's "4s" parser
// (chgksuite/composer/chgksuite_parser.py). It turns a 4s source string into the
// same [type, content] structure chgksuite's exporters consume, so xy can parse
// questions in-process instead of shelling out to Python. See parse_test.go for
// parity checks against chgksuite's own --debug structure dumps.
package fsource

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"
)

// Pair is one [type, content] element of the parsed structure. Content is one of:
//   - string                      (scalar field / plain element text)
//   - []any                       (a list; see process_list — either a flat list
//     of string items, or the 2-element [preamble, []any{items…}] form)
//   - *Question                   (when Type == "Question")
//   - map[string]string           (the per-question "overrides" sub-object)
type Pair struct {
	Type    string
	Content any
}

// MarshalJSON emits a Pair as the JSON array [type, content] chgksuite uses.
func (p Pair) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{p.Type, p.Content})
}

// Doc is the whole parsed structure.
type Doc []Pair

// Question is an ordered map of a question's fields (insertion order preserved to
// match chgksuite's dict ordering). Values follow the same shapes as Pair.Content.
type Question struct {
	keys []string
	vals map[string]any
}

func newQuestion() *Question { return &Question{vals: map[string]any{}} }

// NewQuestion builds an empty question; exported for the text parser, which
// produces the same structure from a .docx/.txt package.
func NewQuestion() *Question { return newQuestion() }

func (q *Question) Has(k string) bool { _, ok := q.vals[k]; return ok }
func (q *Question) Get(k string) any  { return q.vals[k] }

// Empty reports whether the question has no fields yet.
func (q *Question) Empty() bool { return q.empty() }

// Delete removes a field, keeping the remaining keys in insertion order.
func (q *Question) Delete(k string) {
	if _, ok := q.vals[k]; !ok {
		return
	}
	delete(q.vals, k)
	for i, key := range q.keys {
		if key == k {
			q.keys = append(q.keys[:i], q.keys[i+1:]...)
			break
		}
	}
}

func (q *Question) Set(k string, v any) {
	if _, ok := q.vals[k]; !ok {
		q.keys = append(q.keys, k)
	}
	q.vals[k] = v
}

func (q *Question) Keys() []string { return q.keys }
func (q *Question) empty() bool    { return len(q.keys) == 0 }

func (q *Question) keySet() map[string]bool {
	m := make(map[string]bool, len(q.keys))
	for _, k := range q.keys {
		m[k] = true
	}
	return m
}

// MarshalJSON emits the fields in insertion order.
func (q *Question) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, k := range q.keys {
		if i > 0 {
			buf.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		vb, err := json.Marshal(q.vals[k])
		if err != nil {
			return nil, err
		}
		buf.Write(vb)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// markerMapping mirrors the prefix→type table in parse_4s. It is the one
// marker table on both sides: `go generate` writes it into web/ts/markers_gen.ts.
//
//go:generate go run ./genmarkers ../web/ts/markers_gen.ts
var markerMapping = map[string]string{
	"#":         "meta",
	"##":        "section",
	"###":       "heading",
	"###LJ":     "ljheading",
	"#B":        "battle",
	"#R":        "round",
	"#T":        "theme",
	"#EDITOR":   "editor",
	"#PREAMBLE": "preamble",
	"#DATE":     "date",
	"?":         "question",
	"№":         "number",
	"№№":        "setcounter",
	"!":         "answer",
	"=":         "zachet",
	"!=":        "nezachet",
	"^":         "source",
	"/":         "comment",
	"@":         "author",
	">":         "handout",
}

// MarkerTypes returns the marker → element type table, a copy.
func MarkerTypes() map[string]string {
	out := make(map[string]string, len(markerMapping))
	for k, v := range markerMapping {
		out[k] = v
	}
	return out
}

// FileBreak is the line "(FILEBREAK)": where a package is cut into separate
// files when it is exported with split files, and a page break otherwise. It
// parses into an element of its own type, between questions.
const FileBreak = "(FILEBREAK)"

// formMarker opens a question's "form" field (the shape the answer takes, in
// "Своя игра" and "Эрудит-квартет"). Only SI and troika read it, so it is not in
// markerMapping, which also feeds the browser's reader.
const formMarker = "&"

// markersFor is common.get_4s_markers: the marker table for a game.
func markersFor(game string) map[string]string {
	if !FormGame(game) {
		return markerMapping
	}
	m := MarkerTypes()
	m[formMarker] = "form"
	return m
}

// FormGame reports whether a game's 4s has the "&" form field.
func FormGame(game string) bool { return game == "si" || game == "troika" }

// questionLabels mirrors common.QUESTION_LABELS.
var questionLabels = map[string]bool{
	"handout": true, "question": true, "form": true, "answer": true, "zachet": true,
	"nezachet": true, "comment": true, "source": true, "author": true,
	"number": true, "setcounter": true,
}

// IsMetadata reports whether an element is about the package (a heading, an
// editor, a date, a note) and no part of a question.
func IsMetadata(typ string) bool { return typ != "Question" && !questionLabels[typ] }

var requiredLabels = []string{"question", "answer"}

const overridePrefix = "!!"

// themeFirstNumber is where chgksuite restarts question numbering at each
// theme outside troika.
const themeFirstNumber = 10

// ── whitespace normalisation (typotools.remove_excessive_whitespace) ──
// WHITESPACE = {space, newline, nbsp(U+00A0)}.
var (
	reBadWspStart = regexp.MustCompile(`^[ \x{00a0}\n]+`)
	reBadWspEnd   = regexp.MustCompile(`[ \x{00a0}\n]+$`)
	reWsNl        = regexp.MustCompile(`\s+\n\s+`)
)

func rew(s string) string {
	s = reBadWspStart.ReplaceAllString(s, "")
	s = reBadWspEnd.ReplaceAllString(s, "")
	s = reWsNl.ReplaceAllString(s, "\n")
	return s
}

// firstField returns the first whitespace-delimited token (Python str.split()[0]).
func firstField(line string) (string, bool) {
	f := strings.Fields(line)
	if len(f) == 0 {
		return "", false
	}
	return f[0], true
}

// dropRunes returns line with its first n runes removed (Python line[len(marker):],
// which counts code points, not bytes).
func dropRunes(line string, n int) string {
	r := []rune(line)
	if n >= len(r) {
		return ""
	}
	return string(r[n:])
}

const markerEscape = `\`

func isMarker(token string) bool {
	_, ok := markerMapping[token]
	return ok
}

// UnescapeLine reports whether line starts with an escaped marker such as
// `\>` or `\\?`, which keeps the line in the previous field, and returns it
// with one backslash removed.
func UnescapeLine(line string) (string, bool) { return unescapeLine(line, markerMapping) }

func unescapeLine(line string, markers map[string]string) (string, bool) {
	first, ok := firstField(line)
	if _, marker := markers[strings.TrimLeft(first, markerEscape)]; !ok || !strings.HasPrefix(first, markerEscape) || !marker {
		return line, false
	}
	return strings.Replace(line, markerEscape, "", 1), true
}

// escapeMarkers is UnescapeLine's inverse for a whole field value: every line
// after the first whose first token is a marker, escaped or not, gets one more
// backslash.
func escapeMarkers(value string, markers map[string]string) string {
	lines := strings.Split(value, "\n")
	for i := 1; i < len(lines); i++ {
		first, ok := firstField(lines[i])
		if _, marker := markers[strings.TrimLeft(first, markerEscape)]; !ok || !marker {
			continue
		}
		indent := len(lines[i]) - len(strings.TrimLeftFunc(lines[i], unicode.IsSpace))
		lines[i] = lines[i][:indent] + markerEscape + lines[i][indent:]
	}
	return strings.Join(lines, "\n")
}

// SplitMarker splits a 4s line into everything structural at its head — an
// element marker ("? ", "! ", "^ ", "## "…) or a list item's "-", together with
// the whitespace that follows it — and the editorial text after that. A line
// that carries no marker comes back as ("", line).
//
// It exists because the typography passes are defined on a *field's value*: the
// parser applies them after this split, never to raw 4s. Anything that
// typographs the source directly (the editor's Typograph button) has to make the
// same split first, or it rewrites a list item's leading "-" into an em dash.
func SplitMarker(line string) (prefix, rest string) {
	first, ok := firstField(line)
	if !ok {
		return "", line
	}
	// A list item is a bare leading "-", which is not in markerMapping: the parser
	// only sees it later, inside an element's content (processList).
	head := first
	if !isMarker(first) {
		if !strings.HasPrefix(strings.TrimLeft(line, " \t"), "-") {
			return "", line
		}
		head = "-"
	}
	idx := strings.Index(line, head) + len(head)
	rest = line[idx:]
	n := len(rest) - len(strings.TrimLeft(rest, " \t"))
	return line[:idx] + rest[:n], rest[n:]
}

// ── counters (4SCOUNTER macros) ──
var reCounterUnify = regexp.MustCompile(`(4SCOUNTER([0-9a-zA-Z_]*)|set 4SCOUNTER([0-9a-zA-Z_]*) = ([0-9+]+))`)
var reSetCounter = regexp.MustCompile(`set 4SCOUNTER([0-9a-zA-Z_]*) = ([0-9+]+)`)

func replaceCounters(s string) string {
	dd := map[string]int{}
	for {
		loc := reCounterUnify.FindStringSubmatchIndex(s)
		if loc == nil {
			return s
		}
		s = s[:loc[0]] + expandCounter(s[loc[0]:loc[1]], dd) + s[loc[1]:]
	}
}

// expandCounter is what one counter macro is replaced with: nothing for a
// "set", which only moves the counter, and the next value for a use.
func expandCounter(matched string, dd map[string]int) string {
	if m := reSetCounter.FindStringSubmatch(matched); m != nil {
		// counter_value is [0-9+]+; Python int() of e.g. "3" → 3 (it never
		// actually contains '+', the regex just tolerates it).
		val, _ := strconv.Atoi(strings.TrimRight(m[2], "+"))
		dd[m[1]] = val
		return ""
	}
	id := reCounterUnify.FindStringSubmatch(matched)[2]
	v, ok := dd[id]
	if !ok {
		v = 1
	}
	dd[id] = v + 1
	return strconv.Itoa(v)
}

// ── process_list: detect "- " list markers and reshape content ──
var reListDash = regexp.MustCompile(`(^|\n)- +`)

func processList(e *rawElem) {
	str, ok := e.Content.(string)
	if !ok {
		return
	}
	preamble, items := SplitList(str)
	if items == nil {
		e.Content = preamble
		return
	}
	inner := make([]any, len(items))
	for i, item := range items {
		inner[i] = item
	}
	if preamble != "" {
		e.Content = []any{preamble, inner}
	} else {
		e.Content = inner
	}
}

// SplitList splits a field's text into its "- " items and the text before them.
// A text with fewer than two such lines is no list: items is nil.
func SplitList(text string) (preamble string, items []string) {
	sp := strings.Split(text, "\n")
	var markers []int
	for i, x := range sp {
		sp[i] = rew(x)
		if strings.HasPrefix(sp[i], "-") {
			markers = append(markers, i)
		}
	}
	switch len(markers) {
	case 0:
		return text, nil
	case 1:
		return rew(reListDash.ReplaceAllString(text, "$1")), nil
	}
	for num, index := range markers {
		end := len(sp)
		if num+1 < len(markers) {
			end = markers[num+1]
		}
		items = append(items, rew(dropRunes(strings.Join(sp[index:end], "\n"), 1)))
	}
	return strings.Join(sp[:markers[0]], "\n"), items
}

type rawElem struct {
	Type    string
	Content any
}

// Parse ports chgksuite's parse_4s. game mirrors the --game flag ("" = default;
// "si"/"troika"/"brain" tweak numbering). xy passes "" (chgk default).
func Parse(s string, game string) Doc {
	// strip a leading BOM
	if strings.HasPrefix(s, "\ufeff") && utf8.RuneCountInString(s) > 1 {
		s = s[len("\ufeff"):]
	}
	s = replaceCounters(s)
	markers := markersFor(game)

	// ── phase 1: raw line structure ──
	var structure []*rawElem
	for _, line := range strings.Split(s, "\n") {
		first, hasField := firstField(line)
		if first == FileBreak && strings.TrimSpace(line) == FileBreak {
			structure = append(structure, &rawElem{"filebreak", ""}, &rawElem{"", ""})
			continue
		}
		if rew(line) == "" || !hasField {
			structure = append(structure, &rawElem{"", ""})
			continue
		}
		if typ, ok := markers[first]; ok {
			structure = append(structure, &rawElem{typ, rew(dropRunes(line, utf8.RuneCountInString(first)))})
		} else if len(structure) >= 1 {
			last := structure[len(structure)-1]
			if cur, ok := last.Content.(string); ok {
				if unescaped, escaped := unescapeLine(line, markers); escaped {
					line = unescaped
				}
				last.Content = cur + "\n" + line
			}
		}
	}

	// ── phase 2: consolidate questions, number them ──
	var final Doc
	current := newQuestion()
	counter := 1

	emit := func() bool {
		// returns true if the question was emitted (or intentionally dropped)
		for _, lbl := range requiredLabels {
			if !current.Has(lbl) {
				return false // missing required → caller keeps current_question
			}
		}
		if current.Has("setcounter") {
			if n, err := strconv.Atoi(toStr(current.Get("setcounter"))); err == nil {
				counter = n
			}
		}
		if !current.Has("number") {
			current.Set("number", counter)
			counter++
		}
		final = append(final, Pair{"Question", current})
		current = newQuestion()
		return true
	}

	for _, e := range structure {
		processList(e)

		switch {
		case questionLabels[e.Type]:
			if current.empty() && e.Type != "question" && e.Type != "form" && e.Type != "answer" && e.Type != "number" && e.Type != "setcounter" {
				final = append(final, Pair{e.Type, e.Content})
			} else if current.Has(e.Type) {
				current.Set(e.Type, mergeField(current.Get(e.Type), e.Content))
			} else {
				current.Set(e.Type, e.Content)
			}

		case e.Type == "" || e.Type == "filebreak":
			ks := current.keySet()
			onlySetcounter := len(ks) == 1 && ks["setcounter"]
			if !current.empty() && !onlySetcounter {
				// On missing-required, emit() leaves current intact (mirrors
				// `continue`), except that nothing carries over a file break.
				if !emit() && e.Type == "filebreak" {
					current = newQuestion()
				}
			}
			if e.Type == "filebreak" {
				final = append(final, Pair{"filebreak", ""})
			}

		default:
			switch {
			case e.Type == "theme":
				if game == "troika" {
					counter = 1
				} else {
					counter = themeFirstNumber
				}
			case (game == "brain" || game == "troika") && (e.Type == "battle" || e.Type == "section"):
				counter = 1
			}
			final = append(final, Pair{e.Type, e.Content})
		}
	}

	if !current.empty() {
		emit()
	}

	numberThemes(final, game)
	applyOverrides(final)
	return final
}

// mergeField ports the str/list merge cases when a field marker repeats.
func mergeField(cur, elem any) any {
	curStr, curIsStr := cur.(string)
	elemStr, elemIsStr := elem.(string)
	curList, curIsList := cur.([]any)
	elemList, elemIsList := elem.([]any)
	switch {
	case curIsStr && elemIsStr:
		return curStr + "\n" + elemStr
	case curIsList && elemIsStr:
		if len(curList) > 0 {
			curList[0] = toStr(curList[0]) + "\n" + elemStr
		}
		return curList
	case curIsStr && elemIsList:
		if len(elemList) >= 2 {
			return []any{toStr(elemList[0]) + "\n" + curStr, elemList[1]}
		}
		return elem
	case curIsList && elemIsList:
		return mergeLists(curList, elemList)
	}
	return cur
}

// mergeLists joins two [intro, items] fields: the intros by a line break, the
// items one after the other.
func mergeLists(curList, elemList []any) []any {
	if len(curList) < 2 || len(elemList) < 2 {
		return curList
	}
	curList[0] = toStr(curList[0]) + "\n" + toStr(elemList[0])
	if a, ok := curList[1].([]any); ok {
		if b, ok := elemList[1].([]any); ok {
			curList[1] = append(a, b...)
		}
	}
	return curList
}

func toStr(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// numberThemes ports the inline SI/troika theme numbering (final pass).
var reThemeLabel = regexp.MustCompile(`(?i)^тема\s+\d+(\s*\([^)]+\))?\.\s*(.+)`)

func numberThemes(final Doc, game string) {
	themeNumber := 0
	for i := range final {
		switch final[i].Type {
		case "battle", "section":
			themeNumber = 0
		case "theme":
			if raw, ok := final[i].Content.(string); ok {
				themeNumber++
				var name, label string
				if m := reThemeLabel.FindStringSubmatch(raw); m != nil {
					name = strings.TrimSpace(m[2])
					label = raw
				} else {
					name = raw
					label = chgkstrings.Default.Fsource.Theme.DefaultLabel(strconv.Itoa(themeNumber), name)
				}
				q := newQuestion()
				q.Set("name", name)
				q.Set("number", themeNumber)
				q.Set("label", label)
				final[i].Content = q
			}
		}
	}
}

// applyOverrides ports the trailing "!!Label " field-label override pass.
func applyOverrides(final Doc) {
	fields := []string{"handout", "question", "form", "answer", "zachet", "nezachet", "comment", "source", "author"}
	for _, p := range final {
		if p.Type != "Question" {
			continue
		}
		q, ok := p.Content.(*Question)
		if !ok {
			continue
		}
		for _, field := range fields {
			if !q.Has(field) {
				continue
			}
			val := q.Get(field)
			isList := false
			var scalar string
			if lst, ok := val.([]any); ok {
				isList = true
				if len(lst) > 0 {
					scalar = toStr(lst[0])
				}
			} else {
				scalar = toStr(val)
			}
			sp := strings.SplitN(scalar, " ", 2)
			if len(sp) == 1 {
				continue
			}
			sp1, sp2 := sp[0], sp[1]
			if strings.HasPrefix(sp1, overridePrefix) {
				ov, _ := q.Get("overrides").(map[string]string)
				if ov == nil {
					ov = map[string]string{}
					q.Set("overrides", ov)
				}
				ov[field] = strings.ReplaceAll(sp1[len(overridePrefix):], "~", " ")
				if isList {
					lst := q.Get(field).([]any)
					lst[0] = sp2
				} else {
					q.Set(field, sp2)
				}
			}
		}
	}
}
