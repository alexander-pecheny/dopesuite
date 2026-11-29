package tests

import (
	"database/sql"
	"dope/dope/domain/core"
	"dope/dope/domain/games"
	"dope/dope/domain/imports"
	"dope/dope/domain/roster"
	"dope/dope/platform/realtime"
	"dope/dope/platform/util"
	dopeserver "dope/dope/server"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
)

type ksiTestState struct {
	Participants []games.KSIParticipant `json:"participants"`
	Themes       []struct {
		Answers [][]string `json:"answers"`
	} `json:"themes"`
}

func parts(specs ...games.KSIParticipant) []games.KSIParticipant { return specs }

func TestRemapAnswerMatrixFollowsTeams(t *testing.T) {
	t.Parallel()
	old := [][]string{
		{"", "", "", "", ""},  // A (#1)
		{"", "x", "", "", ""}, // B (#2)
		{"", "", "", "y", ""}, // C (#3)
	}
	oldParts := parts(games.KSIParticipant{Number: 1, Name: "A"}, games.KSIParticipant{Number: 2, Name: "B"}, games.KSIParticipant{Number: 3, Name: "C"})
	newParts := parts(games.KSIParticipant{Number: 3, Name: "C"}, games.KSIParticipant{Number: 2, Name: "B"}, games.KSIParticipant{Number: 9, Name: "D"}) // A removed, D added, reordered

	out := games.RemapAnswerMatrix(old, oldParts, newParts, 5, nil)
	if len(out) != 3 {
		t.Fatalf("want 3 rows, got %d: %v", len(out), out)
	}
	if out[0][3] != "y" {
		t.Fatalf("C's mark should move to its new index 0: %v", out)
	}
	if out[1][1] != "x" {
		t.Fatalf("B's mark should stay with B at index 1: %v", out)
	}
	for _, v := range out[2] {
		if v != "" {
			t.Fatalf("new team D should start empty: %v", out[2])
		}
	}
}

// TestRemapAnswerMatrixDistinguishesDuplicateNamesByNumber is the case the old
// name-keyed remap could not handle: two teams share a name but have distinct
// numbers, and a reorder must keep each team's scores attached by number.
func TestRemapAnswerMatrixDistinguishesDuplicateNamesByNumber(t *testing.T) {
	t.Parallel()
	old := [][]string{
		{"a", "", "", "", ""}, // #7 "Дубль"
		{"b", "", "", "", ""}, // #8 "Дубль"
	}
	oldParts := parts(games.KSIParticipant{Number: 7, Name: "Дубль"}, games.KSIParticipant{Number: 8, Name: "Дубль"})
	newParts := parts(games.KSIParticipant{Number: 8, Name: "Дубль"}, games.KSIParticipant{Number: 7, Name: "Дубль"}) // swap order

	out := games.RemapAnswerMatrix(old, oldParts, newParts, 5, nil)
	if out[0][0] != "b" {
		t.Fatalf("#8's mark should follow it to new index 0, got %q", out[0][0])
	}
	if out[1][0] != "a" {
		t.Fatalf("#7's mark should follow it to new index 1, got %q", out[1][0])
	}
}

// TestRemapAnswerMatrixLegacyNameFallback: an old state captured before numbers
// existed (participants have names, no number) still remaps by name onto the new
// numbered roster for that one transition.
func TestRemapAnswerMatrixLegacyNameFallback(t *testing.T) {
	t.Parallel()
	old := [][]string{
		{"x", "", "", "", ""}, // "A", no number (legacy)
		{"y", "", "", "", ""}, // "B", no number (legacy)
	}
	oldParts := parts(games.KSIParticipant{Number: 0, Name: "A"}, games.KSIParticipant{Number: 0, Name: "B"})
	newParts := parts(games.KSIParticipant{Number: 2, Name: "B"}, games.KSIParticipant{Number: 1, Name: "A"}) // now numbered, reordered
	out := games.RemapAnswerMatrix(old, oldParts, newParts, 5, nil)
	if out[0][0] != "y" {
		t.Fatalf("B should map by name to new index 0, got %q", out[0][0])
	}
	if out[1][0] != "x" {
		t.Fatalf("A should map by name to new index 1, got %q", out[1][0])
	}
}

func TestRemapAnswerMatrixLegacyNoParticipantsResizesPositionally(t *testing.T) {
	t.Parallel()
	old := [][]string{{"a"}, {"b"}}
	out := games.RemapAnswerMatrix(old, nil, parts(games.KSIParticipant{Number: 0, Name: "X"}, games.KSIParticipant{Number: 0, Name: "Y"}, games.KSIParticipant{Number: 0, Name: "Z"}), 2, nil)
	if len(out) != 3 || out[0][0] != "a" || out[1][0] != "b" || out[2][0] != "" {
		t.Fatalf("no old participants should resize positionally: %v", out)
	}
}

// TestImportRatingRosterRemapsKSIScoresByTeam guards the data-integrity bug where
// the KSI answer grid is keyed by row position: re-importing a roster that drops
// one team and adds another shifts the alphabetical positions of the survivors,
// so their scores must follow them by identity instead of staying at a fixed row.
func TestImportRatingRosterRemapsKSIScoresByTeam(t *testing.T) {
	t.Parallel()
	db, err := dopeserver.OpenFestDB(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	festID, _, ksiGameID := createRosterPropagationFixture(t, db)
	srv := dopeserver.NewTestServer(func(e *core.Engine) {
		e.DB = db
		e.RT = realtime.NewManager()
	})

	initial := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета"},
		{RatingID: 3, Name: "Гамма"},
		{RatingID: 5, Name: "Эхо"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, initial, imports.RosterChoice{}); err != nil {
		t.Fatalf("initial import: %v", err)
	}

	// Inject scores keyed to specific teams at their post-import positions.
	before := loadKSIState(t, db, ksiGameID)
	idx := nameIndex(before.Participants)
	grid := make([][]string, len(before.Participants))
	for i := range grid {
		grid[i] = []string{"", "", "", "", ""}
	}
	grid[idx["Гамма"]][2] = "right"
	grid[idx["Эхо"]][4] = "wrong"
	if _, err := db.Exec(`update matches set state_json = ? where game_id = ? and code = 'main'`, util.MustJSON(map[string]any{
		"participants": before.Participants,
		"themes":       []map[string]any{{"answers": grid}},
		"finished":     false,
	}), ksiGameID); err != nil {
		t.Fatalf("seed scores: %v", err)
	}

	// Re-import: drop "Бета", add "Яков" — this moves "Гамма" and "Эхо" to new rows.
	next := []roster.FestRosterImportTeam{
		{RatingID: 3, Name: "Гамма"},
		{RatingID: 5, Name: "Эхо"},
		{RatingID: 9, Name: "Яков"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, next, imports.RosterChoice{}); err != nil {
		t.Fatalf("re-import: %v", err)
	}

	after := loadKSIState(t, db, ksiGameID)
	idx2 := nameIndex(after.Participants)
	answers := after.Themes[0].Answers

	if got := answers[idx2["Гамма"]][2]; got != "right" {
		t.Fatalf("Гамма should keep its score after the shift, got %q", got)
	}
	if got := answers[idx2["Эхо"]][4]; got != "wrong" {
		t.Fatalf("Эхо should keep its score after the shift, got %q", got)
	}
	// Regression guard: under the old positional resize, Гамма's mark would land
	// on whoever now occupies its old row index — Эхо must not inherit it.
	if got := answers[idx2["Эхо"]][2]; got != "" {
		t.Fatalf("Эхо must not inherit Гамма's score, got %q", got)
	}
	for q, v := range answers[idx2["Яков"]] {
		if v != "" {
			t.Fatalf("new team Яков should start empty, q%d = %q", q, v)
		}
	}
}

func loadKSIState(t *testing.T, db *sql.DB, gameID int64) ksiTestState {
	t.Helper()
	var raw string
	if err := db.QueryRow(`select coalesce((select m.state_json from matches m where m.game_id = games.id and m.code = 'main'), '{}') from games where id = ?`, gameID).Scan(&raw); err != nil {
		t.Fatalf("load ksi state: %v", err)
	}
	var st ksiTestState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		t.Fatalf("unmarshal ksi state: %v", err)
	}
	if len(st.Themes) == 0 {
		t.Fatalf("ksi state has no themes: %s", raw)
	}
	return st
}

func nameIndex(participants []games.KSIParticipant) map[string]int {
	idx := make(map[string]int, len(participants))
	for i, p := range participants {
		idx[p.Name] = i
	}
	return idx
}

// TestImportRatingRosterStopsOnTeamWithResults is the tournament incident of
// 2026-09-20: a team's id changed on rating.chgk.info while its name stayed,
// so the re-import saw one team leave and another arrive, gave the arrival a
// fresh number, and the results entered under the old number vanished. The
// import must stop and ask instead, and the two answers must do what they say.
func TestImportRatingRosterStopsOnTeamWithResults(t *testing.T) {
	t.Parallel()
	db, err := dopeserver.OpenFestDB(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	festID, _, ksiGameID := createRosterPropagationFixture(t, db)
	srv := dopeserver.NewTestServer(func(e *core.Engine) {
		e.DB = db
		e.RT = realtime.NewManager()
	})

	initial := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета"},
		{RatingID: 3, Name: "Эта-ноль"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, initial, imports.RosterChoice{}); err != nil {
		t.Fatalf("initial import: %v", err)
	}
	seedKSIAnswer(t, db, ksiGameID, "Эта-ноль")
	teamID, number := festTeamByRatingID(t, db, festID, 3)

	// The same team, under the id the site now gives it.
	renumbered := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета"},
		{RatingID: 93587, Name: "Эта-ноль"},
	}

	_, err = imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, renumbered, imports.RosterChoice{})
	var conflict *imports.RosterConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("import should stop on a team with results, got %v", err)
	}
	if len(conflict.Dropped) != 1 || conflict.Dropped[0].TeamID != teamID || conflict.Dropped[0].Name != "Эта-ноль" {
		t.Fatalf("dropped = %#v, want the one team with results", conflict.Dropped)
	}
	if len(conflict.Dropped[0].Games) != 1 || conflict.Dropped[0].Games[0] != "КСИ fixture" {
		t.Fatalf("dropped games = %v, want the КСИ game it has results in", conflict.Dropped[0].Games)
	}
	if len(conflict.Added) != 1 || conflict.Added[0].RatingID != 93587 {
		t.Fatalf("added = %#v, want the incoming team under its new id", conflict.Added)
	}
	// Nothing was written: the roster still holds the team under its old id.
	if _, stillThere := festTeamByRatingID(t, db, festID, 3); stillThere != number {
		t.Fatalf("a stopped import must not renumber anything")
	}

	// Merging: the row stays, keeps its number and its answers, and only the
	// id the site knows it by changes.
	choice := imports.RosterChoice{Merge: map[int64]int64{teamID: 93587}}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, renumbered, choice); err != nil {
		t.Fatalf("merging import: %v", err)
	}
	mergedID, mergedNumber := festTeamByRatingID(t, db, festID, 93587)
	if mergedID != teamID || mergedNumber != number {
		t.Fatalf("merged team = id %d number %d, want the original id %d number %d", mergedID, mergedNumber, teamID, number)
	}
	after := loadKSIState(t, db, ksiGameID)
	if got := after.Themes[0].Answers[nameIndex(after.Participants)["Эта-ноль"]][2]; got != "right" {
		t.Fatalf("merged team should keep its answer, got %q", got)
	}
}

// TestImportRatingRosterDropsWhenTheHostSaysSo: the other answer. A team that
// really withdrew goes, results and all, once the host has said as much.
func TestImportRatingRosterDropsWhenTheHostSaysSo(t *testing.T) {
	t.Parallel()
	db, err := dopeserver.OpenFestDB(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	festID, _, ksiGameID := createRosterPropagationFixture(t, db)
	srv := dopeserver.NewTestServer(func(e *core.Engine) {
		e.DB = db
		e.RT = realtime.NewManager()
	})

	initial := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета"},
		{RatingID: 3, Name: "Гамма"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, initial, imports.RosterChoice{}); err != nil {
		t.Fatalf("initial import: %v", err)
	}
	seedKSIAnswer(t, db, ksiGameID, "Гамма")
	teamID, _ := festTeamByRatingID(t, db, festID, 3)

	withoutGamma := []roster.FestRosterImportTeam{{RatingID: 2, Name: "Бета"}}
	choice := imports.RosterChoice{Drop: map[int64]bool{teamID: true}}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, withoutGamma, choice); err != nil {
		t.Fatalf("dropping import: %v", err)
	}
	after := loadKSIState(t, db, ksiGameID)
	if _, stillSeated := nameIndex(after.Participants)["Гамма"]; stillSeated {
		t.Fatalf("Гамма should have left the game, participants = %v", after.Participants)
	}
}

// TestImportRatingRosterAsksNothingAboutAnEmptyTeam: a team that leaves with
// nothing entered against it is not worth a question, and goes as it always did.
func TestImportRatingRosterAsksNothingAboutAnEmptyTeam(t *testing.T) {
	t.Parallel()
	db, err := dopeserver.OpenFestDB(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	festID, _, _ := createRosterPropagationFixture(t, db)
	srv := dopeserver.NewTestServer(func(e *core.Engine) {
		e.DB = db
		e.RT = realtime.NewManager()
	})

	initial := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета"},
		{RatingID: 3, Name: "Гамма"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, initial, imports.RosterChoice{}); err != nil {
		t.Fatalf("initial import: %v", err)
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533,
		[]roster.FestRosterImportTeam{{RatingID: 2, Name: "Бета"}}, imports.RosterChoice{}); err != nil {
		t.Fatalf("re-import without Гамма: %v", err)
	}
}

// seedKSIAnswer writes one right answer for a team into the КСИ game's document,
// at the row that team currently occupies.
func seedKSIAnswer(t *testing.T, db *sql.DB, gameID int64, team string) {
	t.Helper()
	before := loadKSIState(t, db, gameID)
	grid := make([][]string, len(before.Participants))
	for i := range grid {
		grid[i] = []string{"", "", "", "", ""}
	}
	row, ok := nameIndex(before.Participants)[team]
	if !ok {
		t.Fatalf("team %q is not seated: %v", team, before.Participants)
	}
	grid[row][2] = "right"
	if _, err := db.Exec(`update matches set state_json = ? where game_id = ? and code = 'main'`, util.MustJSON(map[string]any{
		"participants": before.Participants,
		"themes":       []map[string]any{{"answers": grid}},
		"finished":     false,
	}), gameID); err != nil {
		t.Fatalf("seed ksi answer: %v", err)
	}
}

// festTeamByRatingID returns a fest team's row id and number, by the rating id
// it is currently known under.
func festTeamByRatingID(t *testing.T, db *sql.DB, festID, ratingID int64) (int64, int64) {
	t.Helper()
	var id, number int64
	if err := db.QueryRow(`select id, coalesce(number, 0) from fest_teams where fest_id = ? and rating_id = ?`, festID, ratingID).Scan(&id, &number); err != nil {
		t.Fatalf("team with rating id %d: %v", ratingID, err)
	}
	return id, number
}

// A team's Flags reach both flat documents through the roster, and a Flag that
// changed is a change: the import's "unchanged → no-op" short-circuit must not
// swallow it, or the pages would keep offering yesterday's Divisions.
func TestImportRatingRosterPropagatesFlags(t *testing.T) {
	t.Parallel()
	db, err := dopeserver.OpenFestDB(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	festID, odGameID, ksiGameID := createRosterPropagationFixture(t, db)
	srv := dopeserver.NewTestServer(func(e *core.Engine) {
		e.DB = db
		e.RT = realtime.NewManager()
	})

	flagged := func(short ...string) []roster.FestRosterFlag {
		var out []roster.FestRosterFlag
		for _, s := range short {
			out = append(out, roster.FestRosterFlag{Short: s, Full: s})
		}
		return out
	}
	teams := []roster.FestRosterImportTeam{
		{RatingID: 2, Name: "Бета", Flags: flagged("Школ", "Е")},
		{RatingID: 3, Name: "Гамма"},
	}
	if _, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, teams, imports.RosterChoice{}); err != nil {
		t.Fatalf("import: %v", err)
	}

	od := loadODStateFlags(t, db, odGameID)
	if got := od["Бета"]; len(got) != 2 || got[0] != "Школ" || got[1] != "Е" {
		t.Fatalf("od flags %v", got)
	}
	if got := od["Гамма"]; len(got) != 0 {
		t.Fatalf("unflagged od team carries %v", got)
	}
	ksi := loadKSIState(t, db, ksiGameID)
	for _, p := range ksi.Participants {
		if p.Name == "Бета" && (len(p.Flags) != 2 || p.Flags[0] != "Школ") {
			t.Fatalf("ksi flags %v", p.Flags)
		}
	}

	// Re-importing the same roster with a different Flag is not a no-op.
	teams[1].Flags = flagged("Студ")
	result, err := imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, teams, imports.RosterChoice{})
	if err != nil {
		t.Fatalf("re-import: %v", err)
	}
	if result.Unchanged {
		t.Fatal("a changed Flag was reported as unchanged")
	}
	if got := loadODStateFlags(t, db, odGameID)["Гамма"]; len(got) != 1 || got[0] != "Студ" {
		t.Fatalf("re-imported od flags %v", got)
	}

	// And the very same roster twice over still short-circuits.
	result, err = imports.ImportFestRoster(srv.Eng(), t.Context(), festID, 13533, teams, imports.RosterChoice{})
	if err != nil {
		t.Fatalf("third import: %v", err)
	}
	if !result.Unchanged {
		t.Fatal("an identical roster was not reported as unchanged")
	}
}

func loadODStateFlags(t *testing.T, db *sql.DB, gameID int64) map[string][]string {
	t.Helper()
	var raw string
	if err := db.QueryRow(`select coalesce((select m.state_json from matches m where m.game_id = games.id and m.code = 'main'), '{}') from games where id = ?`, gameID).Scan(&raw); err != nil {
		t.Fatalf("load od state: %v", err)
	}
	var st struct {
		Teams []games.ODTeam `json:"teams"`
	}
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		t.Fatalf("unmarshal od state: %v", err)
	}
	out := make(map[string][]string, len(st.Teams))
	for _, team := range st.Teams {
		out[team.Name] = team.Flags
	}
	return out
}
