package games

import (
	"encoding/json"
	"strings"
)

// RosterTeam is a fest roster entry as a flat document lists it: the name and
// city it shows, the Number it is scored under (ADR-0009).
type RosterTeam struct {
	Name   string
	City   string
	Number int64
	// Flags are the team's Divisions by short name (ADR-0020). They ride with
	// the name and the city: the document carries them so the page can offer a
	// Division without a second fetch.
	Flags []string
	// Venue and VenueNumber place a team of a synch fest, for a document of
	// the whole fest that keeps a sheet per venue (VenueSheets).
	Venue       int64
	VenueNumber int64
}

// VenueSheets is a flat Protocol whose document of a synch fest keeps a sheet
// per venue, keyed by the venue's own numbers: a venue renumbered remaps its
// own sheet alone.
type VenueSheets interface {
	RemapVenueSheet(stateJSON []byte, venueID int64, remap map[int]int) ([]byte, error)
}

// RosterFolder is a flat Protocol whose scheme and document carry the fest
// roster: OD's teams array and entries grid, KSI's participants and answer
// rows. FoldRoster rewrites both for a new roster; entryRemap (old number to
// new) renumbers the cells that key on a Number.
type RosterFolder interface {
	FoldRoster(schemeJSON, stateJSON string, teams []RosterTeam, entryRemap map[int]int) (scheme, state []byte, err error)
}

func RawJSONObject(raw string) (map[string]json.RawMessage, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "null" {
		return map[string]json.RawMessage{}, nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		obj = map[string]json.RawMessage{}
	}
	return obj, nil
}

func teamParticipantsFromRoster(teams []RosterTeam) []KSIParticipant {
	out := make([]KSIParticipant, 0, len(teams))
	for _, team := range teams {
		out = append(out, KSIParticipant{Number: int(team.Number), Name: team.Name, City: team.City, Flags: team.Flags})
	}
	return out
}

// compactEntries is a question's entries with the numbers ahead of the
// blank slots when they no longer all fit in size: a smaller roster then
// drops blanks, never a number.
func compactEntries(values []int, size int) []int {
	if len(values) <= size {
		return values
	}
	out := make([]int, 0, len(values))
	for _, v := range values {
		if v != 0 {
			out = append(out, v)
		}
	}
	for len(out) < len(values) {
		out = append(out, 0)
	}
	return out
}

func resizeIntSlice(values []int, size int) []int {
	if len(values) > size {
		return values[:size]
	}
	out := append([]int(nil), values...)
	for len(out) < size {
		out = append(out, 0)
	}
	return out
}

// RemapAnswerMatrix rebuilds a KSI answer grid for a new participant order,
// moving each old row to wherever its team now sits so scores follow their team
// across roster reorders, additions, and removals. Teams are matched by NUMBER
// (the universal, unique identity) — so two teams sharing a name keep distinct
// scores — falling back to name only when the old participant has no number
// (legacy state captured before numbers were stored). A Multi guest team's
// number, below zero, matches the same way. New teams get an empty
// row; teams that dropped out lose their row. Each old row is claimed at most
// once. With no old participants at all, a plain positional resize is used.
// claimOldRow finds the unclaimed old row that p was: by number first, then by
// name where either side has no number. It marks the row consumed and returns
// its index, or -1.
func claimOldRow(oldParts []KSIParticipant, consumed []bool, p KSIParticipant) int {
	claim := func(match func(KSIParticipant) bool) int {
		for i, o := range oldParts {
			if !consumed[i] && match(o) {
				consumed[i] = true
				return i
			}
		}
		return -1
	}
	idx := -1
	if p.Number != 0 {
		idx = claim(func(o KSIParticipant) bool { return o.Number == p.Number })
	}
	if idx < 0 && p.Name != "" {
		idx = claim(func(o KSIParticipant) bool { return o.Name == p.Name && (o.Number == 0 || p.Number == 0) })
	}
	return idx
}

//
// remap (an old number to its new one) renumbers the old rows first, so a team the host
// renumbered takes its row along; without it a row stays with its number.
func RemapAnswerMatrix[T any](values [][]T, oldParts, newParts []KSIParticipant, cols int, remap map[int]int) [][]T {
	if len(oldParts) == 0 {
		return resizeMatrix(values, len(newParts), cols)
	}
	if len(remap) > 0 {
		renumbered := make([]KSIParticipant, len(oldParts))
		for i, o := range oldParts {
			if n, ok := remap[o.Number]; ok && o.Number != 0 {
				o.Number = n
			}
			renumbered[i] = o
		}
		oldParts = renumbered
	}
	consumed := make([]bool, len(oldParts))
	out := make([][]T, len(newParts))
	for j, p := range newParts {
		idx := claimOldRow(oldParts, consumed, p)
		var srcRow []T
		if idx >= 0 && idx < len(values) {
			srcRow = values[idx]
		}
		out[j] = resizeRow(srcRow, cols)
	}
	return out
}

func resizeMatrix[T any](values [][]T, rows, cols int) [][]T {
	if len(values) > rows {
		values = values[:rows]
	}
	out := make([][]T, rows)
	for row := 0; row < rows; row++ {
		if row < len(values) {
			out[row] = resizeRow(values[row], cols)
		} else {
			out[row] = make([]T, cols)
		}
	}
	return out
}

func resizeRow[T any](values []T, size int) []T {
	if len(values) > size {
		return values[:size]
	}
	out := append([]T(nil), values...)
	var zero T
	for len(out) < size {
		out = append(out, zero)
	}
	return out
}
