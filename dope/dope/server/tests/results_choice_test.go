package tests

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
)

// A renumbering that touches a game's results asks where they go
// (roster/results.go): with "teams" a team's results move to its new number,
// with "numbers" they stay with the number they were entered under. Two
// teams that swap numbers are the case that tells them apart, in OD, whose
// entries hold numbers, and in KSI, whose answer rows follow participants.
func TestARenumberingAsksWhereResultsGo(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	db := srv.Eng().DB
	token := createTestSession(t, srv, systemUserID(t, db))
	festID := newFest(t, db, "results-choice", "Фест", systemUserID(t, db))
	seedFestTeams(t, db, festID, 3)
	api := func(method, path string, body any) (int, string) {
		t.Helper()
		resp := scopedAPIRequest(t, srv, method, fmt.Sprintf("/api/fest/%d%s", festID, path), body, token)
		return resp.Code, resp.Body.String()
	}
	create := func(body map[string]any) int64 {
		t.Helper()
		code, out := api(http.MethodPost, "/games", body)
		var game struct {
			ID int64 `json:"id"`
		}
		if code != http.StatusOK || json.Unmarshal([]byte(out), &game) != nil {
			t.Fatalf("create: %d %s", code, out)
		}
		return game.ID
	}
	type team struct {
		Key    string `json:"key"`
		Number int64  `json:"number"`
		Name   string `json:"name"`
	}
	keys := func(gameID int64) map[int64]string {
		t.Helper()
		_, out := api(http.MethodGet, fmt.Sprintf("/games/%d/teams", gameID), nil)
		var view struct {
			Teams []team `json:"teams"`
		}
		if err := json.Unmarshal([]byte(out), &view); err != nil {
			t.Fatalf("teams: %s", out)
		}
		got := map[int64]string{}
		for _, t := range view.Teams {
			got[t.Number] = t.Key
		}
		return got
	}
	state := func(gameID int64, into any) {
		t.Helper()
		_, out := api(http.MethodGet, fmt.Sprintf("/games/%d/state", gameID), nil)
		if err := json.Unmarshal([]byte(out), into); err != nil {
			t.Fatalf("state: %s", out)
		}
	}
	patch := func(gameID int64, ops ...map[string]any) {
		t.Helper()
		if code, out := api(http.MethodPatch, fmt.Sprintf("/games/%d/state", gameID), map[string]any{"ops": ops}); code != http.StatusOK {
			t.Fatalf("patch: %d %s", code, out)
		}
	}
	// swap gives teams 1 and 2 each other's numbers, answering as results says.
	swap := func(gameID int64, results string) {
		t.Helper()
		k := keys(gameID)
		path := fmt.Sprintf("/games/%d/teams/numbers", gameID)
		body := map[string]any{"numbers": map[string]int64{k[1]: 2, k[2]: 1}}
		code, out := api(http.MethodPut, path, body)
		// The game the host is on is not named: only other games would be.
		var refusal struct {
			ResultsChoice *[]string `json:"resultsChoice"`
		}
		if code != http.StatusConflict || json.Unmarshal([]byte(out), &refusal) != nil || refusal.ResultsChoice == nil || len(*refusal.ResultsChoice) != 0 {
			t.Fatalf("swap without an answer: %d %s", code, out)
		}
		if code, out := api(http.MethodPut, path+"?results="+results, body); code != http.StatusOK {
			t.Fatalf("swap %s: %d %s", results, code, out)
		}
		if k2 := keys(gameID); k2[1] != k[2] || k2[2] != k[1] {
			t.Fatalf("not swapped: %v → %v", k, k2)
		}
	}

	// OD: team 1 answers question 1, team 2 nothing.
	odGame := func() int64 {
		id := create(map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3})
		patch(id, map[string]any{"op": "set", "path": []any{"entries", 0, 0}, "value": 1},
			map[string]any{"op": "set", "path": []any{"completed", 0}, "value": true})
		return id
	}
	var od struct {
		Entries [][]int64 `json:"entries"`
	}
	teamsOD := odGame()
	swap(teamsOD, "teams")
	if state(teamsOD, &od); od.Entries[0][0] != 2 {
		t.Fatalf("OD, teams: the answer stayed at %v", od.Entries)
	}
	numbersOD := odGame()
	swap(numbersOD, "numbers")
	if state(numbersOD, &od); od.Entries[0][0] != 1 {
		t.Fatalf("OD, numbers: the answer moved to %v", od.Entries)
	}

	// KSI: the first row (team 1) answers.
	ksiGame := func() int64 {
		id := create(map[string]any{"game_type": "ksi", "ksi_themes": 2})
		patch(id, map[string]any{"op": "set", "path": []any{"themes", 0, "answers", 0, 0}, "value": "right"})
		return id
	}
	type ksiState struct {
		Participants []struct {
			Number int64 `json:"number"`
		} `json:"participants"`
		Themes []struct {
			Answers [][]string `json:"answers"`
		} `json:"themes"`
	}
	answeredNumber := func(gameID int64) int64 {
		t.Helper()
		var s ksiState
		state(gameID, &s)
		for i, row := range s.Themes[0].Answers {
			if len(row) > 0 && row[0] == "right" {
				return s.Participants[i].Number
			}
		}
		return 0
	}
	teamsKSI := ksiGame()
	if n := answeredNumber(teamsKSI); n != 1 {
		t.Fatalf("KSI: the answer is team %d's", n)
	}
	swap(teamsKSI, "teams")
	if n := answeredNumber(teamsKSI); n != 2 {
		t.Fatalf("KSI, teams: the answer is number %d's", n)
	}
	numbersKSI := ksiGame()
	swap(numbersKSI, "numbers")
	if n := answeredNumber(numbersKSI); n != 1 {
		t.Fatalf("KSI, numbers: the answer is number %d's", n)
	}

	// A renumbering that touches no result asks nothing.
	quiet := create(map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3})
	k := keys(quiet)
	if code, out := api(http.MethodPut, fmt.Sprintf("/games/%d/teams/numbers", quiet), map[string]any{"numbers": map[string]int64{k[1]: 2, k[2]: 1}}); code != http.StatusOK {
		t.Fatalf("a swap without results: %d %s", code, out)
	}

	// A game that follows the one renumbered is asked about first: kept, it
	// pins its numbers as its own overrides; followed, it changes too.
	follower := func() (source, follower int64) {
		t.Helper()
		source = create(map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3})
		follower = create(map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3})
		if code, out := api(http.MethodPut, fmt.Sprintf("/games/%d/teams", follower), map[string]any{"from": source}); code != http.StatusOK {
			t.Fatalf("follow: %d %s", code, out)
		}
		return source, follower
	}
	for _, answer := range []string{"keep", "follow"} {
		source, follows := follower()
		k := keys(source)
		path := fmt.Sprintf("/games/%d/teams/numbers", source)
		body := map[string]any{"numbers": map[string]int64{k[1]: 2, k[2]: 1}}
		code, out := api(http.MethodPut, path, body)
		var refusal struct {
			FollowersChoice []string `json:"followersChoice"`
		}
		if code != http.StatusConflict || json.Unmarshal([]byte(out), &refusal) != nil || len(refusal.FollowersChoice) != 1 {
			t.Fatalf("%s: the follower was not asked about: %d %s", answer, code, out)
		}
		if code, out := api(http.MethodPut, path+"?followers="+answer, body); code != http.StatusOK {
			t.Fatalf("%s: %d %s", answer, code, out)
		}
		if got := keys(source); got[1] != k[2] {
			t.Fatalf("%s: the source was not renumbered: %v", answer, got)
		}
		got := keys(follows)
		if answer == "keep" && (got[1] != k[1] || got[2] != k[2]) {
			t.Fatalf("keep: the follower's numbers changed: %v → %v", k, got)
		}
		if answer == "follow" && (got[1] != k[2] || got[2] != k[1]) {
			t.Fatalf("follow: the follower kept its numbers: %v → %v", k, got)
		}
	}
}
