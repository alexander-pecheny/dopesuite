package pages

import (
	"context"
	"database/sql"
	"sort"

	"dope/dope/domain/core"
	"dope/dope/domain/numbering"
	"dope/dope/domain/roster"
	"dope/dope/platform/util"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// AutoFestNumbers numbers every team of the fest, or of one venue, 1…n in
// alphabetical order, after dropping the teams that left the roster, whose
// archived numbers would otherwise block reuse.
func (s *Server) AutoFestNumbers(ctx context.Context, festID, multiFestVenueID int64) error {
	if err := s.purgeFestSoftDeletedTeams(ctx, festID); err != nil {
		return err
	}
	teams, err := numbering.LoadTeams(ctx, s.h.Engine().DB, festID, multiFestVenueID)
	if err != nil {
		return err
	}
	if len(teams) == 0 {
		return corei18n.User(dopestrings.Default.Numbers.Page.NoTeams())
	}
	sorted := append([]numbering.Team(nil), teams...)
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
	return s.SaveFestNumbers(ctx, festID, multiFestVenueID, assignments)
}

// ClearFestNumbers takes every team's number away, in the fest or one venue.
func (s *Server) ClearFestNumbers(ctx context.Context, festID, multiFestVenueID int64) error {
	if err := s.purgeFestSoftDeletedTeams(ctx, festID); err != nil {
		return err
	}
	return s.SaveFestNumbers(ctx, festID, multiFestVenueID, nil)
}

// purgeFestSoftDeletedTeams hard-deletes any soft-deleted fest_teams rows for
// this fest. Used by the "assign numbers" and "clear" actions, which the host
// has explicitly confirmed as destructive resets — archived numbers from participants
// that left the roster must not block reuse of those numbers.
func (s *Server) purgeFestSoftDeletedTeams(reqCtx context.Context, festID int64) error {
	return s.h.Engine().WithWriteTx(reqCtx, festID, "purge-soft-deleted-teams", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `delete from fest_teams where fest_id = ? and deleted = 1`, festID)
		return err
	})
}

// SaveFestNumbers numbers the fest's teams, or one venue's under the venue's
// own numbers, as assignments says; a team left out has none. A renumbered
// team's results go with it.
func (s *Server) SaveFestNumbers(reqCtx context.Context, festID, multiFestVenueID int64, assignments map[int64]int) error {
	return s.SaveFestNumbersAs(reqCtx, festID, multiFestVenueID, assignments, roster.ResultsTeams)
}

// SaveFestNumbersAs is SaveFestNumbers with the host's answer to where the
// results of a renumbered team go; ResultsAsk refuses with
// roster.ResultsNeeded when a Game has results for a number that changes.
func (s *Server) SaveFestNumbersAs(reqCtx context.Context, festID, multiFestVenueID int64, assignments map[int64]int, results roster.Results) error {
	_, err := s.Commit(reqCtx, festID, "fest-numbers", nil, func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error) {
		ctx, check := roster.WithResults(ctx, roster.FollowersFollow, results)
		entryRemap, err := writeFestNumbersTx(ctx, tx, festID, multiFestVenueID, assignments)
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

// writeFestNumbersTx writes the numbers, of the fest or of one venue, and
// answers each renumbered team's old number mapped to its new one (nil for
// none).
func writeFestNumbersTx(ctx context.Context, tx *sql.Tx, festID, multiFestVenueID int64, assignments map[int64]int) (map[int]int, error) {
	column, scope, args := "number", "fest_id = ?", []any{festID}
	if multiFestVenueID > 0 {
		column, scope, args = "venue_number", "fest_id = ? and multifest_venue_id = ?", []any{festID, multiFestVenueID}
	}
	oldTeams, err := numbering.LoadTeams(ctx, tx, festID, multiFestVenueID)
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
