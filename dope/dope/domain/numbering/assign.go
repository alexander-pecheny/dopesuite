package numbering

import (
	"context"
	"database/sql"
	"sort"
	"strconv"

	"dope/dope/domain/core"
	"dope/dope/domain/roster"
	"dope/dope/platform/util"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// Commit runs one write to a fest and tells the open pages what it changed
// (pages.Server.Commit).
type Commit func(ctx context.Context, festID int64, label string, views []int64, fn func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error)) (int64, error)

// Numberer numbers the teams of a fest, or of one of its venues under the
// venue's own numbers (multiFestVenueID > 0), reading through Engine and
// writing through Commit.
type Numberer struct {
	Engine *core.Engine
	Commit Commit
}

// Assignment gives one team one number; 0 takes its number away.
type Assignment struct {
	TeamID int64 `json:"teamId"`
	Number int   `json:"number"`
}

// Auto numbers every team 1…n in alphabetical order, after dropping the
// teams that left the roster, whose archived numbers would otherwise block
// reuse.
func (n Numberer) Auto(ctx context.Context, festID, multiFestVenueID int64) error {
	if err := n.purgeSoftDeletedTeams(ctx, festID); err != nil {
		return err
	}
	teams, err := LoadTeams(ctx, n.Engine.DB, festID, multiFestVenueID)
	if err != nil {
		return err
	}
	if len(teams) == 0 {
		return corei18n.User(dopestrings.Default.Numbers.Page.NoTeams())
	}
	sorted := append([]Team(nil), teams...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if cmp := util.CompareAlpha(sorted[i].Name, sorted[j].Name); cmp != 0 {
			return cmp < 0
		}
		if cmp := util.CompareAlpha(sorted[i].City, sorted[j].City); cmp != 0 {
			return cmp < 0
		}
		return sorted[i].ID < sorted[j].ID
	})
	assignments := make(map[int64]int, len(sorted))
	for i, team := range sorted {
		assignments[team.ID] = i + 1
	}
	return n.Save(ctx, festID, multiFestVenueID, assignments)
}

// Clear takes every team's number away.
func (n Numberer) Clear(ctx context.Context, festID, multiFestVenueID int64) error {
	if err := n.purgeSoftDeletedTeams(ctx, festID); err != nil {
		return err
	}
	return n.Save(ctx, festID, multiFestVenueID, nil)
}

// purgeSoftDeletedTeams hard-deletes the fest's soft-deleted fest_teams rows.
// Auto and Clear are resets the host confirms as destructive, so the numbers
// archived with teams that left the roster must not block their reuse.
func (n Numberer) purgeSoftDeletedTeams(reqCtx context.Context, festID int64) error {
	return n.Engine.WithWriteTx(reqCtx, festID, "purge-soft-deleted-teams", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `delete from fest_teams where fest_id = ? and deleted = 1`, festID)
		return err
	})
}

// Save numbers the teams as assignments says; a team left out has none. A
// renumbered team's results go with it.
func (n Numberer) Save(ctx context.Context, festID, multiFestVenueID int64, assignments map[int64]int) error {
	return n.SaveAs(ctx, festID, multiFestVenueID, assignments, roster.ResultsTeams)
}

// SaveAs is Save with the host's answer to where the results of a
// renumbered team go; ResultsAsk refuses with roster.ResultsNeeded when a
// Game has results for a number that changes.
func (n Numberer) SaveAs(reqCtx context.Context, festID, multiFestVenueID int64, assignments map[int64]int, results roster.Results) error {
	_, err := n.Commit(reqCtx, festID, "fest-numbers", nil, func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error) {
		ctx, check := roster.WithResults(ctx, roster.FollowersFollow, results)
		entryRemap, err := writeTx(ctx, tx, festID, multiFestVenueID, assignments)
		if err != nil {
			return core.FestWrite{}, err
		}
		teams, err := roster.LoadFestRosterImportTeamsTx(ctx, tx, festID)
		if err != nil {
			return core.FestWrite{}, err
		}
		// Every flat Protocol carries the universal Number, so a reassignment
		// flows into each one's document; KSI's answers follow their team.
		updates, err := roster.PropagateRosterTx(ctx, tx, festID, teams, roster.Remap{Venue: multiFestVenueID, Numbers: entryRemap})
		if err == nil {
			err = check()
		}
		if err != nil {
			return core.FestWrite{}, err
		}
		written := core.FestWrite{Event: "fest:numbers", Payload: map[string]any{
			"assigned": len(assignments),
			"remapped": len(entryRemap),
		}}
		for _, update := range updates {
			written.Broadcast.States = append(written.Broadcast.States, core.GameState{GameID: update.GameID, StateJSON: update.StateJSON})
		}
		return written, nil
	})
	return err
}

// writeTx writes the numbers and answers each renumbered team's old number
// mapped to its new one (nil for none).
func writeTx(ctx context.Context, tx *sql.Tx, festID, multiFestVenueID int64, assignments map[int64]int) (map[int]int, error) {
	column, scope, args := "number", "fest_id = ?", []any{festID}
	if multiFestVenueID > 0 {
		column, scope, args = "venue_number", "fest_id = ? and multifest_venue_id = ?", []any{festID, multiFestVenueID}
	}
	oldTeams, err := LoadTeams(ctx, tx, festID, multiFestVenueID)
	if err != nil {
		return nil, err
	}
	oldByID := make(map[int64]int, len(oldTeams))
	for _, team := range oldTeams {
		oldByID[team.ID] = team.Number
	}
	var entryRemap map[int]int
	for teamID, newNum := range assignments {
		if oldNum := oldByID[teamID]; oldNum > 0 && oldNum != newNum {
			if entryRemap == nil {
				entryRemap = map[int]int{}
			}
			entryRemap[oldNum] = newNum
		}
	}
	if _, err := tx.ExecContext(ctx, `update fest_teams set `+column+` = null where `+scope, args...); err != nil {
		return nil, err
	}
	for teamID, number := range assignments {
		if _, err := tx.ExecContext(ctx, `update fest_teams set `+column+` = ? where id = ? and `+scope+` and deleted = 0`, append([]any{number, teamID}, args...)...); err != nil {
			return nil, err
		}
	}
	return entryRemap, nil
}

// Assign gives the named teams their numbers and leaves every other team's
// as it is, except that a number moved onto a team is taken from whoever
// held it. The assignments are the authority, as printed blanks are.
func (n Numberer) Assign(ctx context.Context, festID, multiFestVenueID int64, assignments []Assignment, results roster.Results) error {
	str := dopestrings.Default
	teams, err := LoadTeams(ctx, n.Engine.DB, festID, multiFestVenueID)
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
		if a.Number < 0 || a.Number > MaxNumber {
			return corei18n.User(str.Numbers.Apply.NumberRange(strconv.Itoa(MaxNumber)))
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
		for tid, number := range final {
			if number == a.Number && tid != a.TeamID {
				delete(final, tid)
			}
		}
		final[a.TeamID] = a.Number
	}
	return n.SaveAs(ctx, festID, multiFestVenueID, final, results)
}
