package numbering

import (
	"context"
	"sort"
	"strconv"
	"strings"

	"dope/dope/platform/util"
	dopestrings "dope/i18nstrings"
)

// noCandidateDistance sorts an entry with no candidate teams after every other.
const noCandidateDistance = 1 << 30

// Mass import of team numbers from an external source (e.g. printed answer
// blanks). The caller sends lines in the form `<number>\t<team name>`; the
// server matches each pasted name to a fest team — exact first, otherwise the
// closest by Levenshtein distance — and returns the proposed pairing, which
// the caller confirms or corrects and then applies with Numberer.Assign.

// importTeamOption is one team the pairing may be corrected to.
type importTeamOption struct {
	ID    int64  `json:"id"`
	Label string `json:"label"`
}

// importMatch is the proposed pairing for one pasted line. TeamID is 0 when no
// team could be matched (more pasted lines than teams, or all teams already
// claimed by closer matches).
type importMatch struct {
	Line     int    `json:"line"`
	Number   int    `json:"number"`
	Raw      string `json:"raw"`
	TeamID   int64  `json:"teamId"`
	Distance int    `json:"distance"`
	Exact    bool   `json:"exact"`
}

// Match is the proposed pairing of pasted `<number>\t<team>` lines to the
// fest's teams, for a person (or an agent) to confirm before applying.
type Match struct {
	Teams   []importTeamOption `json:"teams"`
	Matches []importMatch      `json:"matches"`
	Errors  []string           `json:"errors"`
}

type importEntry struct {
	Line   int
	Number int
	Raw    string
}

// normalizeTeamName folds a name for fuzzy comparison: lowercase, yo as ye, and
// collapsed internal whitespace.
func normalizeTeamName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "ё", "е")
	return strings.Join(strings.Fields(s), " ")
}

// levenshtein returns the edit distance between two strings, counting on runes
// so multibyte (Cyrillic) text is measured per character, not per byte.
func levenshtein(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	la, lb := len(ra), len(rb)
	if la == 0 {
		return lb
	}
	if lb == 0 {
		return la
	}
	prev := make([]int, lb+1)
	curr := make([]int, lb+1)
	for j := 0; j <= lb; j++ {
		prev[j] = j
	}
	for i := 1; i <= la; i++ {
		curr[0] = i
		for j := 1; j <= lb; j++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			del := prev[j] + 1
			ins := curr[j-1] + 1
			sub := prev[j-1] + cost
			best := del
			if ins < best {
				best = ins
			}
			if sub < best {
				best = sub
			}
			curr[j] = best
		}
		prev, curr = curr, prev
	}
	return prev[lb]
}

// parseNumberImport turns pasted text into entries. Each non-empty line must be
// `<number><tab or whitespace><name>`; the number must be 1..MaxNumber.
// Malformed lines and duplicate numbers are reported in errs and skipped.
func parseNumberImport(text string) (entries []importEntry, errs []string) {
	seenNumber := make(map[int]int) // number -> first line it appeared on
	lineNo := 0
	s := dopestrings.Default
	for _, raw := range strings.Split(text, "\n") {
		lineNo++
		line := strings.TrimSpace(strings.TrimSuffix(raw, "\r"))
		if line == "" {
			continue
		}
		numTxt, name := splitNumberLine(line)
		if numTxt == "" || name == "" {
			errs = append(errs, s.Numbers.Import.LineFormat(strconv.Itoa(lineNo)))
			continue
		}
		n, err := strconv.Atoi(numTxt)
		if err != nil || n <= 0 || n > MaxNumber {
			errs = append(errs, s.Numbers.Import.LineRange(strconv.Itoa(lineNo), strconv.Itoa(MaxNumber)))
			continue
		}
		if prev, ok := seenNumber[n]; ok {
			errs = append(errs, s.Numbers.Import.LineDup(strconv.Itoa(lineNo), strconv.Itoa(n), strconv.Itoa(prev)))
			continue
		}
		seenNumber[n] = lineNo
		entries = append(entries, importEntry{Line: lineNo, Number: n, Raw: name})
	}
	return entries, errs
}

// splitNumberLine separates the leading number token from the team name. It
// prefers a tab separator (the documented format) but also tolerates the number
// being followed by spaces.
func splitNumberLine(line string) (numTxt, name string) {
	if i := strings.IndexByte(line, '\t'); i >= 0 {
		return strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:])
	}
	if i := strings.IndexFunc(line, func(r rune) bool { return r == ' ' || r == '\t' }); i >= 0 {
		return strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:])
	}
	return "", ""
}

// matchNumberImport pairs each pasted entry with the closest unused team.
// Entries are assigned in order of how confident their best candidate is (the
// smallest distance first), so strong matches claim their team before weaker
// entries can steal it. Each team is used at most once.
func matchNumberImport(entries []importEntry, teams []Team) []importMatch {
	type cand struct {
		teamID   int64
		distance int
	}
	// Precompute, for each entry, its team candidates sorted by distance.
	normTeams := make([]string, len(teams))
	for i, t := range teams {
		// Match against both the bare name and the "name (city)" display so
		// blanks that include the city still line up.
		normTeams[i] = normalizeTeamName(t.Name)
	}
	cands := make([][]cand, len(entries))
	bestDist := make([]int, len(entries))
	for ei, e := range entries {
		norm := normalizeTeamName(e.Raw)
		list := make([]cand, len(teams))
		for ti, t := range teams {
			d := levenshtein(norm, normTeams[ti])
			if dc := levenshtein(norm, normalizeTeamName(DisplayName(t))); dc < d {
				d = dc
			}
			list[ti] = cand{teamID: t.ID, distance: d}
		}
		sort.SliceStable(list, func(a, b int) bool { return list[a].distance < list[b].distance })
		cands[ei] = list
		if len(list) > 0 {
			bestDist[ei] = list[0].distance
		} else {
			bestDist[ei] = noCandidateDistance
		}
	}

	order := make([]int, len(entries))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return bestDist[order[a]] < bestDist[order[b]] })

	used := make(map[int64]bool, len(teams))
	matches := make([]importMatch, len(entries))
	for _, ei := range order {
		e := entries[ei]
		m := importMatch{Line: e.Line, Number: e.Number, Raw: e.Raw}
		for _, c := range cands[ei] {
			if used[c.teamID] {
				continue
			}
			used[c.teamID] = true
			m.TeamID = c.teamID
			m.Distance = c.distance
			m.Exact = c.distance == 0
			break
		}
		matches[ei] = m
	}
	return matches
}

// Match pairs pasted lines with the teams. Nothing is saved.
func (n Numberer) Match(ctx context.Context, festID, multiFestVenueID int64, text string) (Match, error) {
	teams, err := LoadTeams(ctx, n.Engine.DB, festID, multiFestVenueID)
	if err != nil {
		return Match{}, err
	}
	entries, errs := parseNumberImport(text)
	matches := matchNumberImport(entries, teams)

	options := make([]importTeamOption, 0, len(teams))
	sorted := append([]Team(nil), teams...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if cmp := util.CompareAlpha(sorted[i].Name, sorted[j].Name); cmp != 0 {
			return cmp < 0
		}
		return sorted[i].ID < sorted[j].ID
	})
	for _, t := range sorted {
		options = append(options, importTeamOption{ID: t.ID, Label: DisplayName(t)})
	}
	if matches == nil {
		matches = []importMatch{}
	}
	if errs == nil {
		errs = []string{}
	}
	return Match{Teams: options, Matches: matches, Errors: errs}, nil
}
