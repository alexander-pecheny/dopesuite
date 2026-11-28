package pages

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"dope/dope/domain/numbering"
	"dope/dope/domain/roster"
	"dope/dope/platform/util"
	"dope/dope/web/route"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// noCandidateDistance sorts an entry with no candidate teams after every other.
const noCandidateDistance = 1 << 30

// Mass import of team numbers from an external source (e.g. printed answer
// blanks). The host pastes lines in the form `<number>\t<team name>`; the
// server matches each pasted name to a fest team — exact first, otherwise the
// closest by Levenshtein distance — and returns the proposed pairing for the
// host to confirm or correct in a second modal before anything is saved.

// importTeamOption is one team offered in the confirmation modal's dropdown.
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

// NumbersMatch is the proposed pairing of pasted `<number>\t<team>` lines to
// the fest's teams, for a person (or an agent) to confirm before applying.
type NumbersMatch struct {
	Teams   []importTeamOption `json:"teams"`
	Matches []importMatch      `json:"matches"`
	Errors  []string           `json:"errors"`
}

type importEntry struct {
	Line   int
	Number int
	Raw    string
}

// normalizeTeamName folds a name for fuzzy comparison: lowercase, yo→ye, and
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
// `<number><tab or whitespace><name>`; the number must be 1..numbering.MaxNumber.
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
		if err != nil || n <= 0 || n > numbering.MaxNumber {
			errs = append(errs, s.Numbers.Import.LineRange(strconv.Itoa(lineNo), strconv.Itoa(numbering.MaxNumber)))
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
func matchNumberImport(entries []importEntry, teams []numbering.Team) []importMatch {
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
			if dc := levenshtein(norm, normalizeTeamName(numbering.DisplayName(t))); dc < d {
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

// MatchFestNumbers pairs pasted lines with the teams of the fest, or of one
// venue. Nothing is saved.
func (s *Server) MatchFestNumbers(ctx context.Context, festID, multiFestVenueID int64, text string) (NumbersMatch, error) {
	teams, err := numbering.LoadTeams(ctx, s.h.Engine().DB, festID, multiFestVenueID)
	if err != nil {
		return NumbersMatch{}, err
	}
	entries, errs := parseNumberImport(text)
	matches := matchNumberImport(entries, teams)

	options := make([]importTeamOption, 0, len(teams))
	sorted := append([]numbering.Team(nil), teams...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if cmp := util.CompareAlpha(sorted[i].Name, sorted[j].Name); cmp != 0 {
			return cmp < 0
		}
		return sorted[i].ID < sorted[j].ID
	})
	for _, t := range sorted {
		options = append(options, importTeamOption{ID: t.ID, Label: numbering.DisplayName(t)})
	}
	if matches == nil {
		matches = []importMatch{}
	}
	if errs == nil {
		errs = []string{}
	}
	return NumbersMatch{Teams: options, Matches: matches, Errors: errs}, nil
}

func (s *Server) HandleHostFestNumbersImportMatch(w http.ResponseWriter, r *http.Request, sc route.Scope) {
	festID := sc.FestID
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad form", http.StatusBadRequest)
		return
	}
	venue, _, err := s.NumbersVenue(r, sc)
	if err != nil {
		route.WriteError(w, r, err)
		return
	}
	match, err := s.MatchFestNumbers(r.Context(), festID, venue, r.Form.Get("text"))
	if err != nil {
		route.WriteError(w, r, err)
		return
	}
	if err := route.JSON(w, match); err != nil {
		route.WriteError(w, r, err)
	}
}

// NumberAssignment gives one team one number; 0 takes its number away, as a
// blank field does on the numbers page.
type NumberAssignment struct {
	TeamID int64 `json:"teamId"`
	Number int   `json:"number"`
}

type importApplyRequest struct {
	Assignments []NumberAssignment `json:"assignments"`
	// Results is the host's answer to where a renumbered team's results go.
	Results string `json:"results"`
}

type importApplyResponse struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Assigned int    `json:"assigned,omitempty"`
	// ResultsChoice is the Games that need the host's answer first.
	ResultsChoice []string `json:"resultsChoice,omitempty"`
}

// AssignFestNumbers gives the named teams their numbers and leaves every other
// team's as it is, except that a number moved onto a team is taken from
// whoever held it. The assignments are the authority, as printed blanks are.
func (s *Server) AssignFestNumbers(ctx context.Context, festID, multiFestVenueID int64, assignments []NumberAssignment, results roster.Results) error {
	str := dopestrings.Default
	teams, err := numbering.LoadTeams(ctx, s.h.Engine().DB, festID, multiFestVenueID)
	if err != nil {
		return err
	}
	final := make(map[int64]int, len(teams))
	validIDs := make(map[int64]bool, len(teams))
	for _, t := range teams {
		validIDs[t.ID] = true
		if t.Number > 0 {
			final[t.ID] = t.Number
		}
	}
	seenTeam := make(map[int64]bool, len(assignments))
	for _, a := range assignments {
		if !validIDs[a.TeamID] {
			return corei18n.User(str.Numbers.Apply.ForeignTeam())
		}
		if a.Number < 0 || a.Number > numbering.MaxNumber {
			return corei18n.User(str.Numbers.Apply.NumberRange(strconv.Itoa(numbering.MaxNumber)))
		}
		if seenTeam[a.TeamID] {
			return corei18n.User(str.Numbers.Apply.TeamRepeated())
		}
		seenTeam[a.TeamID] = true
	}
	for _, a := range assignments {
		if a.Number == 0 {
			delete(final, a.TeamID)
			continue
		}
		for tid, n := range final {
			if n == a.Number && tid != a.TeamID {
				delete(final, tid)
			}
		}
		final[a.TeamID] = a.Number
	}
	return s.SaveFestNumbersAs(ctx, festID, multiFestVenueID, final, results)
}

func (s *Server) HandleHostFestNumbersImportApply(w http.ResponseWriter, r *http.Request, sc route.Scope) {
	festID := sc.FestID
	var req importApplyRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		if err := route.JSON(w, importApplyResponse{Error: dopestrings.Default.Numbers.Apply.ReadFailed()}); err != nil {
			route.WriteError(w, r, err)
		}
		return
	}
	venue, _, err := s.NumbersVenue(r, sc)
	if err == nil {
		err = s.AssignFestNumbers(r.Context(), festID, venue, req.Assignments, roster.ParseResults(req.Results))
	}
	if needed, ok := errors.AsType[*roster.ResultsNeeded](err); ok {
		if err := route.JSON(w, importApplyResponse{ResultsChoice: needed.Games}); err != nil {
			route.WriteError(w, r, err)
		}
		return
	}
	if err != nil {
		msg, _ := corei18n.Reveal(err, dopestrings.Default.Server.Error.Internal())
		if err := route.JSON(w, importApplyResponse{Error: msg}); err != nil {
			route.WriteError(w, r, err)
		}
		return
	}
	if err := route.JSON(w, importApplyResponse{OK: true, Assigned: len(req.Assignments)}); err != nil {
		route.WriteError(w, r, err)
	}
}
