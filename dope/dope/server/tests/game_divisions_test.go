package tests

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"testing"

	"dope/dope/domain/roster"
)

// A game offers the зачёты of the teams it plays, so a team an override adds
// under a зачёт of its own («Тренеры») can be ranked out of competition.
func TestAGameOffersTheDivisionsOfItsOwnTeams(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	db := srv.Eng().DB
	token := createTestSession(t, srv, systemUserID(t, db))
	festID := newFest(t, db, "game-divisions", "Фест", systemUserID(t, db))
	seedFestTeams(t, db, festID, 2)
	api := func(method, path string, body any) (int, string) {
		t.Helper()
		resp := scopedAPIRequest(t, srv, method, fmt.Sprintf("/api/fest/%d%s", festID, path), body, token)
		return resp.Code, resp.Body.String()
	}
	code, out := api(http.MethodPost, "/games", map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3})
	var game struct {
		ID int64 `json:"id"`
	}
	if code != http.StatusOK || json.Unmarshal([]byte(out), &game) != nil {
		t.Fatalf("create: %d %s", code, out)
	}
	add := roster.Override{Kind: roster.OverrideAddTeam, Add: &roster.OwnTeam{Name: "Тренеры-1", Flags: []string{"Тренеры"}}}
	if code, out := api(http.MethodPost, fmt.Sprintf("/games/%d/teams/overrides", game.ID), add); code != http.StatusOK {
		t.Fatalf("override: %d %s", code, out)
	}
	code, out = api(http.MethodGet, fmt.Sprintf("/games/%d/settings", game.ID), nil)
	var settings struct {
		Divisions []string `json:"divisions"`
	}
	if code != http.StatusOK || json.Unmarshal([]byte(out), &settings) != nil || !slices.Contains(settings.Divisions, "Тренеры") {
		t.Fatalf("settings: %d %s", code, out)
	}
	if code, out := api(http.MethodPatch, fmt.Sprintf("/games/%d/settings", game.ID), map[string]any{"outside_divisions": []string{"Тренеры"}}); code != http.StatusOK {
		t.Fatalf("outside: %d %s", code, out)
	}
}
