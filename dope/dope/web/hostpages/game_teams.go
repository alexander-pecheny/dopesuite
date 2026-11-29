package hostpages

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"dope/dope/domain/core"
	"dope/dope/domain/imports"
	"dope/dope/domain/roster"
	"dope/dope/web/route"

	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
)

// A flat Game's entrants tab (roster.GameTeamsView, ADR-0038): its source
// and the overrides it adds, or its separate list, which the host edits in
// the fest's team editor or loads from a roster sheet. The game page's tab
// and an agent use the same routes.

type gameTeamsMode struct {
	Own  bool  `json:"own"`
	From int64 `json:"from"`
}

type gameTeamNumbers struct {
	Numbers map[string]int64 `json:"numbers"`
}

type gameTeamsList struct {
	Teams []roster.OwnTeam `json:"teams"`
}

func (s *Server) apiGameTeams(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	view, err := roster.LoadGameTeams(r.Context(), s.h.Engine().DB, sc.FestID, sc.GameID)
	if err != nil {
		return route.BadUser(err)
	}
	return route.JSON(w, view)
}

// apiSetGameTeamsMode is PUT {own, from}: the Game plays a separate list,
// made from the teams it seats now, or follows a source (from: a Game, 0 for
// the rating site).
func (s *Server) apiSetGameTeamsMode(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	return writeGameTeamsJSON(s, w, r, sc, "game-teams:mode", func(ctx context.Context, tx *sql.Tx, req gameTeamsMode) ([]roster.GameStateBroadcast, error) {
		return roster.SetTeamsSourceTx(ctx, tx, sc.FestID, sc.GameID, req.Own, req.From)
	})
}

// apiAddGameOverride is POST …/teams/overrides {override}.
func (s *Server) apiAddGameOverride(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	return writeGameTeamsJSON(s, w, r, sc, "game-teams:override", func(ctx context.Context, tx *sql.Tx, req roster.Override) ([]roster.GameStateBroadcast, error) {
		return roster.AddOverrideTx(ctx, tx, sc.FestID, sc.GameID, req)
	})
}

// apiDeleteGameOverride is DELETE …/teams/overrides/{id}.
func (s *Server) apiDeleteGameOverride(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	id, err := idstr.Parse(r.PathValue("id"))
	if err != nil || id <= 0 {
		return route.BadRequest("bad override")
	}
	return s.writeGameTeams(w, r, sc, "game-teams:override-delete", func(ctx context.Context, tx *sql.Tx) ([]roster.GameStateBroadcast, error) {
		return roster.DeleteOverrideTx(ctx, tx, sc.FestID, sc.GameID, id)
	})
}

// apiSetGameTeamNumbers is PUT …/teams/numbers {numbers}: a tethered
// Game's teams renumbered at once, a team's key to its number.
func (s *Server) apiSetGameTeamNumbers(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	return writeGameTeamsJSON(s, w, r, sc, "game-teams:numbers", func(ctx context.Context, tx *sql.Tx, req gameTeamNumbers) ([]roster.GameStateBroadcast, error) {
		return roster.SetTeamNumbersTx(ctx, tx, sc.FestID, sc.GameID, req.Numbers)
	})
}

// apiSaveGameTeams is PUT …/teams/list {teams}: the whole separate list, as
// the tab saves it after each edit.
func (s *Server) apiSaveGameTeams(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	return writeGameTeamsJSON(s, w, r, sc, "game-teams:list", func(ctx context.Context, tx *sql.Tx, req gameTeamsList) ([]roster.GameStateBroadcast, error) {
		return roster.SaveOwnTeamsTx(ctx, tx, sc.FestID, sc.GameID, req.Teams)
	})
}

// apiImportGameTeamsXLSX is POST …/teams/xlsx (field "file"): a roster
// sheet becomes the separate list. A team keeps the sheet's number, or takes
// the next one free; a number the list already had keeps that team's answers.
func (s *Server) apiImportGameTeamsXLSX(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	sheet, err := readRosterUpload(r)
	if err != nil {
		return err
	}
	return s.writeGameTeams(w, r, sc, "game-teams:xlsx", func(ctx context.Context, tx *sql.Tx) ([]roster.GameStateBroadcast, error) {
		before, err := roster.GameSheetTeams(ctx, tx, sc.FestID, sc.GameID)
		if err != nil {
			return nil, err
		}
		return roster.SaveOwnTeamsTx(ctx, tx, sc.FestID, sc.GameID, sheetOwnTeams(sheet, before))
	})
}

// sheetOwnTeams is a roster sheet as a separate list's rows.
func sheetOwnTeams(sheet []imports.SheetTeam, before []roster.FestRosterImportTeam) []roster.OwnTeam {
	had := map[int64]bool{}
	for _, team := range before {
		had[team.Number] = true
	}
	teams := make([]roster.FestRosterImportTeam, 0, len(sheet))
	for _, row := range sheet {
		team := roster.FestRosterImportTeam{Number: row.Number, RatingID: row.RatingID, Name: row.Name, City: row.City, Players: row.Players}
		if row.Flags != nil {
			team.Flags = roster.ParseFlags(*row.Flags)
		}
		teams = append(teams, team)
	}
	out := roster.NumberedOwnTeams(roster.OwnTeams(teams))
	for i := range out {
		if had[out[i].Number] {
			out[i].Prev = out[i].Number
		}
	}
	return out
}

// apiGameTeamsSheet is GET …/teams/sample.xlsx: the teams the tab shows, as
// the roster sheet the xlsx import reads.
func (s *Server) apiGameTeamsSheet(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	teams, err := roster.GameSheetTeams(r.Context(), s.h.Engine().DB, sc.FestID, sc.GameID)
	if err != nil {
		return route.BadUser(err)
	}
	book, err := imports.RosterSheetXLSX(teams)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", `attachment; filename="teams.xlsx"`)
	_, err = w.Write(book)
	return err
}

// writeGameTeams runs one write to the Game's teams, sends the documents it
// rewrote (the Game's and its followers') to their open pages, and answers
// the tab afresh.
// writeGameTeamsJSON is writeGameTeams for a write the request's JSON body
// describes.
func writeGameTeamsJSON[T any](s *Server, w http.ResponseWriter, r *http.Request, sc route.Scope, event string,
	write func(ctx context.Context, tx *sql.Tx, req T) ([]roster.GameStateBroadcast, error)) error {
	var req T
	if err := route.DecodeJSON(r, &req); err != nil {
		return err
	}
	return s.writeGameTeams(w, r, sc, event, func(ctx context.Context, tx *sql.Tx) ([]roster.GameStateBroadcast, error) {
		return write(ctx, tx, req)
	})
}

func (s *Server) writeGameTeams(w http.ResponseWriter, r *http.Request, sc route.Scope, event string,
	write func(ctx context.Context, tx *sql.Tx) ([]roster.GameStateBroadcast, error)) error {
	follow, mode := roster.ParseFollowers(r.URL.Query().Get("followers")), roster.ParseResults(r.URL.Query().Get("results"))
	_, err := s.commit(r.Context(), sc.FestID, event, []int64{sc.GameID}, func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error) {
		ctx, check := roster.WithResults(ctx, follow, mode)
		updates, err := write(ctx, tx)
		if err == nil {
			err = check()
		}
		if err != nil {
			return core.FestWrite{}, err
		}
		written := core.FestWrite{Event: event, Payload: map[string]any{"gameID": sc.GameID}}
		for _, update := range updates {
			// A bout game's update carries no document: its pages read its
			// views again.
			if len(update.StateJSON) > 0 {
				written.Broadcast.States = append(written.Broadcast.States, core.GameState{GameID: update.GameID, StateJSON: update.StateJSON})
			}
			written.Broadcast.Views = append(written.Broadcast.Views, update.GameID)
		}
		return written, nil
	})
	if err != nil {
		return askingResults(err, sc.GameID, route.BadUser)
	}
	return s.apiGameTeams(w, r, sc)
}

// askingResults answers a renumbering refused for want of the host's answer
// with 409 and the other games that need it (roster.ResultsNeeded), the one
// the host is on (0: none) left out; the page asks and sends again. Any other
// error goes to other.
func askingResults(err error, gameID int64, other func(error) error) error {
	if needed, ok := errors.AsType[*roster.ResultsNeeded](err); ok {
		return &route.Status{Code: http.StatusConflict, Msg: needed.JSON(gameID)}
	}
	return other(err)
}

func asIs(err error) error { return err }
