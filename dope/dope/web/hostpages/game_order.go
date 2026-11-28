package hostpages

import (
	"context"
	"database/sql"
	"net/http"
	"slices"

	"dope/dope/domain/core"
	"dope/dope/storage/store"
	"dope/dope/web/route"
)

type gameOrder struct {
	IDs []int64 `json:"ids"`
}

// apiOrderGames is POST …/games/order {ids}: the fest's Games in the order
// the host dragged them to. The ids are some of the fest's Games, each once;
// they take the places those Games held among themselves, so a Game left
// out (a venue's, listed under its venue) keeps its own.
func (s *Server) apiOrderGames(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	var req gameOrder
	if err := route.DecodeJSON(r, &req); err != nil {
		return err
	}
	_, err := s.h.Engine().CommitFestWrite(r.Context(), sc.FestID, "fest:games-order", func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error) {
		return core.FestWrite{Event: "fest:games-order", Payload: req}, orderGamesTx(ctx, tx, sc.FestID, req.IDs)
	})
	if err != nil {
		return err
	}
	return route.JSON(w, req)
}

func orderGamesTx(ctx context.Context, tx *sql.Tx, festID int64, ids []int64) error {
	docs, err := store.LoadGameDocs(ctx, tx, festID)
	if err != nil {
		return err
	}
	place := map[int64]int{}
	for i, doc := range docs {
		place[doc.GameID] = i
	}
	slots := make([]int, 0, len(ids))
	seen := map[int64]bool{}
	for _, id := range ids {
		at, ok := place[id]
		if !ok || seen[id] {
			return route.BadRequest("bad game order")
		}
		seen[id] = true
		slots = append(slots, at)
	}
	slices.Sort(slots)
	// Every Game gets its place in the list as its position, so ties in the
	// old positions do not survive.
	order := make([]int64, len(docs))
	for i, doc := range docs {
		order[i] = doc.GameID
	}
	for i, id := range ids {
		order[slots[i]] = id
	}
	for position, id := range order {
		if _, err := tx.ExecContext(ctx, `update games set position = ? where id = ? and fest_id = ?`, position, id, festID); err != nil {
			return err
		}
	}
	return nil
}
