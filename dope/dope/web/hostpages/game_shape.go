package hostpages

import (
	"context"
	"database/sql"
	"net/http"
	"net/url"

	"dope/dope/domain/core"
	"dope/dope/domain/festops"
	"dope/dope/web/route"
	dopeui "dope/dope/web/ui"
	dopestrings "dope/i18nstrings"
)

// A Multi game's minigames, written again on a Game already created
// (games.Reshaper): the organizers drop a minigame, or split one into its
// tasks. The settings page shows the spec as the creation form took it.

// GameShape is a Game's shape: its minigames' spec and its sorting.
type GameShape = festops.Shape

// shapeFields are a Multi game's minigames: the spec and the sorting. The
// settings form shows the Game's; the creation form starts them empty, with
// placeholders and the hints on how to write them.
func shapeFields(shape GameShape, creating bool) []dopeui.Item {
	s := dopestrings.Default
	spec := []dopeui.Item{dopeui.Name("multi_games"), dopeui.Rows("8"), dopeui.Spellcheck("false")}
	sorting := []dopeui.Item{dopeui.Name("multi_sorting")}
	if !creating {
		return []dopeui.Item{
			dopeui.Field(dopeui.Label(s.Host.Games.MinigamesLabel()), dopeui.Editor(append(spec, dopeui.Text(shape.Spec))...)),
			dopeui.Field(dopeui.Label(s.Host.Games.MultiSortingLabel()), dopeui.Textfield(append(sorting, dopeui.Value(shape.Sorting))...)),
		}
	}
	return []dopeui.Item{
		dopeui.Field(dopeui.Label(s.Host.Games.MinigamesLabel()), dopeui.Editor(append(spec, dopeui.Placeholder(s.Host.Games.MinigamesPlaceholder()))...)),
		dopeui.Hint(dopeui.Text(s.Host.Games.MinigamesHint())),
		dopeui.Hint(dopeui.Text(s.Host.Games.MinigamesShareHint())),
		dopeui.Field(dopeui.Label(s.Host.Games.MultiSortingLabel()), dopeui.Textfield(append(sorting, dopeui.Placeholder("total, game2, plus"))...)),
		dopeui.Hint(dopeui.Text(s.Host.Games.MultiSortingHint())),
	}
}

// typedShape is the minigames a form carries.
func typedShape(form url.Values) GameShape {
	return GameShape{Spec: form.Get("multi_games"), Sorting: form.Get("multi_sorting")}
}

// formShape is the shape the settings form carries, nil for a form without
// the minigames.
func formShape(form url.Values) *GameShape {
	if !form.Has("multi_games") {
		return nil
	}
	shape := typedShape(form)
	return &shape
}

// SetGameShape gives a Game a new shape (festops.SetShapeTx).
func (s *Server) SetGameShape(ctx context.Context, festID, gameID int64, shape GameShape) error {
	_, err := s.commit(ctx, festID, "game-shape", []int64{gameID}, func(ctx context.Context, tx *sql.Tx) (core.FestWrite, error) {
		return festops.SetShapeTx(ctx, tx, festID, gameID, shape)
	})
	return err
}

// apiGameShape is the settings form's minigames as an API call: POST {spec,
// sorting}; it answers the Game's settings.
func (s *Server) apiGameShape(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	var shape GameShape
	if err := route.DecodeJSON(r, &shape); err != nil {
		return err
	}
	if err := s.SetGameShape(r.Context(), sc.FestID, sc.GameID, shape); err != nil {
		return err
	}
	return s.apiGameSettings(w, r, sc)
}
