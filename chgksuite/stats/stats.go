// Package stats is a Go port of chgksuite's `compose add_stats`
// (chgksuite/composer/stats.py plus the question-table readers in
// common.py). It appends the per-question stats line — label: taken/total
// (percent) — to each question's comment from a tournament's results, taken
// either from rating.chgk.info or from a local csv/xlsx export in the same
// shape.
package stats

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"

	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"
	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

const (
	percent = 100
	// allQuestions is the upper bound of an empty question range.
	allQuestions = 9999
)

// Result is one team's row of a results table: the mask is one character per
// question, "1" for taken.
type Result struct {
	TeamID int
	Name   string
	Mask   string
	// Flags are the short names of the team's tournament flags, when the
	// results were fetched with them.
	Flags []string
}

// Options are the switches `compose add_stats` takes.
type Options struct {
	// Label heads the line; the default is the catalog's stats.options.label.
	Label string
	// QuestionRange narrows the mask to a slice of it, "25-36" style. Empty
	// means the whole of it.
	QuestionRange string
	// TeamNamingThreshold: a question this few teams took gets them named.
	TeamNamingThreshold int
	// Flags is --rating_flags: tournament flags, by short name, that get a
	// stats line of their own above the line for the whole field. With flags,
	// the teams are named on the flags' lines only.
	Flags []string
}

// DefaultOptions are chgksuite's, with its label from the catalog.
func DefaultOptions() Options {
	return Options{Label: chgkstrings.Default.Stats.Options.Label(), TeamNamingThreshold: 2}
}

// Add appends the stats lines to every non-warm-up question of the package, in
// order: the results' masks are positional, so question N of the structure is
// bit N of the mask. The warnings name the flags no team in the results has.
func Add(doc fsource.Doc, results []Result, o Options) ([]string, error) {
	var questions []*fsource.Question
	for _, p := range doc {
		q, ok := p.Content.(*fsource.Question)
		if p.Type != "Question" || !ok || strings.HasPrefix(fmt.Sprintf("%v", q.Get("number")), "0") {
			continue
		}
		questions = append(questions, q)
	}
	sets, warnings, err := lineSets(results, o, len(questions))
	if err != nil {
		return nil, err
	}
	for i, q := range questions {
		for _, line := range sets[i] {
			patchQuestion(q, line)
		}
	}
	return warnings, nil
}

// Lines is the stats line of each of the first n questions, for a caller that
// keeps its questions apart and appends the lines itself. A question's lines
// for Options.Flags come first, one per line of the text.
func Lines(results []Result, o Options, n int) ([]string, error) {
	sets, _, err := lineSets(results, o, n)
	if err != nil {
		return nil, err
	}
	lines := make([]string, n)
	for i, set := range sets {
		lines[i] = strings.Join(set, "\n")
	}
	return lines, nil
}

// groupQuestion is one question as one stats line counts it: over the whole
// field (flag "") or over the teams with a flag.
type groupQuestion struct {
	flag string
	q    int
}

func lineSets(results []Result, o Options, n int) ([][]string, []string, error) {
	s := chgkstrings.Default
	start, end, err := parseRange(o.QuestionRange)
	if err != nil {
		return nil, nil, err
	}
	taken := map[groupQuestion]int{}
	byQuestion := map[groupQuestion]map[string]bool{}
	total := map[string]int{}
	for _, r := range results {
		if r.Mask == "" {
			continue
		}
		groups := []string{""}
		for _, f := range r.Flags {
			if slices.Contains(o.Flags, f) && !slices.Contains(groups, f) {
				groups = append(groups, f)
			}
		}
		for _, g := range groups {
			total[g]++
		}
		qnum := 1
		for i, c := range r.Mask {
			if i+1 < start || i+1 > end {
				continue
			}
			if c == '1' {
				for _, g := range groups {
					key := groupQuestion{g, qnum}
					taken[key]++
					if g != "" || len(o.Flags) == 0 {
						if byQuestion[key] == nil {
							byQuestion[key] = map[string]bool{}
						}
						byQuestion[key][r.Name] = true
					}
				}
			}
			qnum++
		}
	}
	var active, warnings []string
	for _, f := range o.Flags {
		if total[f] > 0 {
			active = append(active, f)
		} else {
			warnings = append(warnings, s.Stats.Flags.NoResults(f))
		}
	}
	if total[""] == 0 {
		return nil, nil, corei18n.User(s.Stats.Results.Empty())
	}
	sets := make([][]string, n)
	for i := range sets {
		qnumber := i + 1
		for _, g := range append(slices.Clone(active), "") {
			key := groupQuestion{g, qnumber}
			scored := taken[key]
			// Python's round() is half-to-even, and a package where exactly an
			// eighth of the field took a question would round the other way here.
			percent := int(math.RoundToEven(float64(scored) / float64(total[g]) * percent))
			label := o.Label
			if g != "" {
				label += " " + g
			}
			line := s.Stats.Question.Line(label, strconv.Itoa(scored), strconv.Itoa(total[g]),
				strconv.Itoa(percent))
			if (g != "" || len(o.Flags) == 0) && scored > 0 && scored <= o.TeamNamingThreshold {
				names := make([]string, 0, len(byQuestion[key]))
				for name := range byQuestion[key] {
					names = append(names, name)
				}
				sort.Strings(names)
				line += s.Stats.Question.Takers(strings.Join(names, ", "))
			}
			sets[i] = append(sets[i], line)
		}
	}
	return sets, warnings, nil
}

// HasStats is telegram.py's structure_has_stats, which `stop_if_no_stats` uses
// to refuse to publish a package nobody has played yet.
func HasStats(doc fsource.Doc) bool {
	for _, p := range doc {
		q, ok := p.Content.(*fsource.Question)
		if p.Type != "Question" || !ok {
			continue
		}
		if c, ok := q.Get("comment").(string); ok && strings.Contains(c, "Взятия:") {
			return true
		}
	}
	return false
}

// patchQuestion adds the line to whatever shape the comment already has: a new
// comment, another paragraph of a plain one, or another item of a list.
func patchQuestion(q *fsource.Question, message string) {
	switch c := q.Get("comment").(type) {
	case nil:
		q.Set("comment", message)
	case string:
		q.Set("comment", c+"\n"+message)
	case []any:
		if len(c) > 1 {
			if items, ok := c[1].([]any); ok {
				c[1] = append(items, message)
				q.Set("comment", c)
				return
			}
		}
		q.Set("comment", append(c, message))
	}
}

func parseRange(s string) (int, int, error) {
	if s == "" {
		return 1, allQuestions, nil
	}
	from, to, ok := strings.Cut(s, "-")
	if !ok {
		return 0, 0, corei18n.User(chgkstrings.Default.Stats.Range.Bad(s))
	}
	start, err1 := strconv.Atoi(strings.TrimSpace(from))
	end, err2 := strconv.Atoi(strings.TrimSpace(to))
	if err1 != nil || err2 != nil {
		return 0, 0, corei18n.User(chgkstrings.Default.Stats.Range.Bad(s))
	}
	return start, end, nil
}
