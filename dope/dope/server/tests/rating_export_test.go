package tests

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"dope/dope/domain/entrants"
	"dope/dope/domain/festops"
	"dope/dope/domain/gamebuild"
	"dope/dope/domain/games"
	"dope/dope/domain/imports"
	"dope/dope/domain/multifest"
	"dope/dope/domain/ratingexport"
	"dope/dope/domain/roster"
	"dope/dope/platform/roles"

	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// fakeRatingSite is the rating site's «ввод» API with one synch tournament,
// 555, of two площадки: Минск (заявка 100, representative 7) and Брест
// (заявка 200, representative 8). Before any roster arrives the tournament
// has Гамма, with its captain 30, in Минск's заявка by mistake, and Эпсилон
// with nobody. What dope writes, the site then holds.
type fakeRatingSite struct {
	t      *testing.T
	mu     sync.Mutex
	posted []string
	bodies []map[string]any
	// rosters, requests and masks are the tournament's teams, by id.
	rosters  map[int64][]int64
	requests map[int64]int64
	masks    map[int64]string
	flags    map[int64][]int64
}

// flagNames is the short name of each зачёт the fake knows.
var flagNames = map[int64]string{59: "ЧР"}

// requestOf is each representative's заявка.
var requestOf = map[int64]int64{7: 100, 8: 200}

type fakeBody struct {
	Representative int64 `json:"representative"`
	Request        int64 `json:"request"`
	Teams          []struct {
		Team    int64   `json:"team"`
		Mask    string  `json:"mask"`
		Flags   []int64 `json:"flags"`
		Players []struct {
			Player int64 `json:"player"`
		} `json:"players"`
	} `json:"teams"`
}

func (f *fakeRatingSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer rt_secret" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.rosters == nil {
		f.rosters = map[int64][]int64{3: {30}, 5: {}}
		f.requests = map[int64]int64{3: 100, 5: 100}
		f.masks = map[int64]string{}
	}
	if f.flags == nil {
		f.flags = map[int64][]int64{}
	}
	if r.Method == http.MethodPost {
		f.post(w, r)
		return
	}
	switch r.URL.Path {
	case "/tournaments/555":
		fmt.Fprint(w, `{"questionQty": {"1": 2}}`)
	case "/tournaments/555/requests":
		fmt.Fprint(w, `[{"id": 100, "status": "A", "venue": {"id": 10}, "representative": {"id": 7, "name": "Иван", "surname": "Минский"}},
			{"id": 300, "status": "D", "venue": {"id": 20}, "representative": {"id": 9}},
			{"id": 200, "status": "A", "venue": {"id": 20}, "representative": {"id": 8, "name": "Пётр", "surname": "Брестский"}}]`)
	case "/tournaments/555/results":
		var out []map[string]any
		for team, players := range f.rosters {
			members := []map[string]any{}
			for _, p := range players {
				members = append(members, map[string]any{"player": map[string]any{"id": p, "name": "Игрок", "surname": fmt.Sprint("Номер", p)}, "flag": "Б"})
			}
			flags := []map[string]any{}
			for _, id := range f.flags[team] {
				flags = append(flags, map[string]any{"id": id, "shortName": flagNames[id]})
			}
			out = append(out, map[string]any{"team": map[string]any{"id": team}, "teamMembers": members, "flags": flags})
		}
		json.NewEncoder(w).Encode(out)
	case "/tournaments/555/results_entry":
		var teams []map[string]any
		for team, request := range f.requests {
			entry := map[string]any{"team": team, "name": fmt.Sprint("team ", team), "request": request}
			if mask, ok := f.masks[team]; ok {
				entry["mask"] = mask
			}
			teams = append(teams, entry)
		}
		json.NewEncoder(w).Encode(map[string]any{"teams": teams})
	case "/players":
		if r.URL.Query().Get("surname") == "Капитан" {
			fmt.Fprint(w, `[{"id": 77, "surname": "Капитан", "name": "Альфа", "patronymic": "Иванович"}]`)
			return
		}
		fmt.Fprint(w, `[{"id": 5, "surname": "Безымянная", "name": "Новичок"}]`)
	case "/seasons":
		fmt.Fprint(w, `[{"id": 60, "dateStart": "2000-01-01T00:00:00+03:00", "dateEnd": "2100-01-01T00:00:00+03:00"}]`)
	case "/teams/1/seasons":
		fmt.Fprint(w, `[{"idplayer": 10}]`)
	default:
		fmt.Fprint(w, `[]`)
	}
}

// post takes a write, as the site would.
func (f *fakeRatingSite) post(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var body map[string]any
	if err := json.Unmarshal(raw, &body); err != nil {
		f.t.Errorf("%s: %v", r.URL.Path, err)
	}
	f.posted = append(f.posted, r.URL.Path)
	f.bodies = append(f.bodies, body)
	var in fakeBody
	json.Unmarshal(raw, &in)
	switch r.URL.Path {
	case "/tournaments/555/results_entry/players":
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, `{"id": 99, "surname": "Безымянный", "name": "Новичок"}`)
		return
	case "/tournaments/555/results_entry/rosters":
		for _, t := range in.Teams {
			ids := []int64{}
			for _, p := range t.Players {
				ids = append(ids, p.Player)
			}
			f.rosters[t.Team] = ids
			if _, ok := f.requests[t.Team]; !ok {
				f.requests[t.Team] = requestOf[in.Representative]
			}
		}
	case "/tournaments/555/results_entry/move":
		var moved []int64
		for _, t := range body["teams"].([]any) {
			team := int64(t.(float64))
			f.requests[team] = in.Request
			moved = append(moved, team)
		}
		json.NewEncoder(w).Encode(map[string]any{"moved": moved, "warnings": []string{}})
		return
	case "/tournaments/555/results_entry":
		for _, t := range in.Teams {
			f.masks[t.Team] = t.Mask
		}
	case "/tournaments/555/results_entry/flags":
		for _, t := range in.Teams {
			f.flags[t.Team] = t.Flags
		}
	}
	fmt.Fprint(w, `{"warnings": []}`)
}

// An organizer's export sends each площадка's rosters as its representative,
// moves the team the site had in the wrong заявка first, and sends every
// team's answers at once; a player the site does not know is created there
// first, and goes in with the id the site gave. A team with nobody the site
// knows goes with its answers, and with an empty roster only when the site
// lacks it, so a roster entered there stays.
func TestTheExportSendsEachVenuesRostersAsItsRepresentative(t *testing.T) {
	t.Parallel()
	site := &fakeRatingSite{t: t}
	fake := httptest.NewServer(site)
	t.Cleanup(fake.Close)
	srv := newAuthTestServer(t)
	srv.Eng().RatingAPI = fake.URL
	db := srv.Eng().DB
	res, err := db.Exec(`insert into fests(title, rating_id, revision, created_at, updated_at, kind) values('Синхрон', 555, 1, '2026-10-25', '2026-10-25', ?)`, multifest.Synch)
	if err != nil {
		t.Fatal(err)
	}
	festID, _ := res.LastInsertId()
	minsk, brest := multifest.RatingVenue{ID: 10, Request: 100, Title: "Минск"}, multifest.RatingVenue{ID: 20, Request: 200, Title: "Брест"}
	team := func(id int64, name string, venue multifest.RatingVenue) roster.FestRosterImportTeam {
		return roster.FestRosterImportTeam{RatingID: id, Name: name, Venue: venue,
			Players: []roster.FestRosterImportPlayer{{RatingID: id * 10, FirstName: name, LastName: "Капитан"}}}
	}
	gamma := team(3, "Гамма", brest)
	gamma.Players = append(gamma.Players, roster.FestRosterImportPlayer{FirstName: "Новичок", LastName: "Безымянный"})
	delta, epsilon := team(4, "Дельта", minsk), team(5, "Эпсилон", minsk)
	delta.Players, epsilon.Players = nil, nil
	teams := []roster.FestRosterImportTeam{team(1, "Альфа", minsk), team(2, "Бета", minsk), gamma, delta, epsilon}
	if _, err := entrants.ImportFestRoster(srv.Eng(), t.Context(), festID, 555, teams, imports.RosterChoice{}); err != nil {
		t.Fatalf("import: %v", err)
	}
	var gameID, minskID int64
	db.QueryRow(`select id from multifest_venues where fest_id = ? and rating_venue_id = 10`, festID).Scan(&minskID)
	withTx(t, db, func(ctx context.Context, tx *sql.Tx) (err error) {
		gameID, _, err = festops.CreateGameTx(ctx, tx, gamebuild.Spec{FestID: festID, Type: games.OD, Label: "ОД", TourComp: []int{2}})
		return err
	})
	adminID, token := createAPITestSession(t, srv, "boss")
	addAPITestRole(t, srv, festID, adminID, roles.Admin)
	sheet := fmt.Sprint(minskID)
	resp := scopedAPIRequest(t, srv, http.MethodPatch, fmt.Sprintf("/api/fest/%d/games/%d/state", festID, gameID), map[string]any{"ops": []map[string]any{
		{"op": "set", "path": []any{"venues", sheet, "entries", 0}, "value": []int{2, 0}},
		{"op": "set", "path": []any{"venues", sheet, "completed", 0}, "value": true},
	}}, token)
	if resp.Code != http.StatusOK {
		t.Fatalf("enter Бета's answer: %d %s", resp.Code, resp.Body)
	}

	exportURL := fmt.Sprintf("/api/fest/%d/rating-export", festID)
	if resp := scopedAPIRequest(t, srv, http.MethodGet, exportURL, nil, token); resp.Code != http.StatusBadRequest || !strings.Contains(resp.Body.String(), "токен") {
		t.Fatalf("an export without a token: %d %s", resp.Code, resp.Body)
	}
	if resp := scopedAPIRequest(t, srv, http.MethodPut, "/api/auth/rating-token", map[string]string{"token": " rt_secret "}, token); resp.Code != http.StatusOK || !strings.Contains(resp.Body.String(), `"tail":"cret"`) {
		t.Fatalf("save the token: %d %s", resp.Code, resp.Body)
	}

	type answer struct {
		Plan   ratingexport.Plan    `json:"plan"`
		Report *ratingexport.Report `json:"report"`
	}
	preview := decodeInto[answer](t, scopedAPIRequest(t, srv, http.MethodGet, exportURL, nil, token))
	plan := preview.Plan
	if preview.Report != nil || len(site.posted) != 0 {
		t.Fatalf("the preview sent something: %v", site.posted)
	}
	venues := map[string]ratingexport.Venue{}
	for _, v := range plan.Venues {
		venues[v.Title] = v
	}
	if len(plan.Venues) != 2 || venues["Минск"].Representative != 7 || venues["Брест"].Representative != 8 || venues["Брест"].Request != 200 {
		t.Fatalf("the площадки are %+v", plan.Venues)
	}
	if minskTeams := venues["Минск"].Teams; len(minskTeams) != 3 || minskTeams[2].Name != "Дельта" || len(minskTeams[2].Players) != 0 {
		t.Fatalf("Минск's rosters are %+v", minskTeams)
	}
	if got := venues["Минск"].Teams[0].Players[0].Flag + venues["Минск"].Teams[1].Players[0].Flag; got != "БЛ" {
		t.Fatalf("Альфа's and Бета's flags are %s", got)
	}
	if len(plan.Moves) != 1 || plan.Moves[0].Team != 3 || plan.Moves[0].Request != 200 {
		t.Fatalf("the moves are %+v", plan.Moves)
	}
	masks := map[int64]string{}
	for _, r := range plan.Results {
		masks[r.Team] = r.Mask
	}
	if masks[1] != "00" || masks[2] != "10" || masks[3] != "00" || masks[4] != "00" || masks[5] != "00" {
		t.Fatalf("the masks are %v", masks)
	}
	if len(plan.Unknown) != 1 || plan.Unknown[0].Name != "Безымянный Новичок" || len(plan.Unknown[0].Candidates) != 0 ||
		plan.Unknown[0].Default() != ratingexport.ChoiceNew || len(plan.Skipped) != 0 || len(plan.Warnings) != 2 {
		t.Fatalf("unknown %+v, skipped %+v, warnings %v", plan.Unknown, plan.Skipped, plan.Warnings)
	}

	identify := map[string]any{"choices": map[string]string{plan.Unknown[0].Ref: ratingexport.ChoiceNew}}
	identified := decodeInto[answer](t, scopedAPIRequest(t, srv, http.MethodPost, exportURL+"/identify", identify, token))
	if len(identified.Plan.Unknown) != 0 || site.posted[0] != "/tournaments/555/results_entry/players" ||
		site.bodies[0]["surname"] != "Безымянный" || site.bodies[0]["name"] != "Новичок" {
		t.Fatalf("identify posted %v %v, unknown left %+v", site.posted, site.bodies, identified.Plan.Unknown)
	}
	var gammaPlayers []int64
	for _, team := range identified.Plan.Venues {
		for _, r := range team.Teams {
			if r.Name == "Гамма" {
				for _, p := range r.Players {
					gammaPlayers = append(gammaPlayers, p.Player)
				}
			}
		}
	}
	if !slices.Contains(gammaPlayers, 99) {
		t.Fatalf("Гамма's roster after the identify is %v", gammaPlayers)
	}
	var stored int64
	db.QueryRow(`select coalesce(rating_id, 0) from fest_players where fest_id = ? and last_name = 'Безымянный'`, festID).Scan(&stored)
	if stored != 99 {
		t.Fatalf("the fest roster keeps rating id %d for the new player", stored)
	}
	site.posted, site.bodies = site.posted[1:], site.bodies[1:]

	sent := decodeInto[answer](t, scopedAPIRequest(t, srv, http.MethodPost, exportURL, nil, token))
	want := []string{"/tournaments/555/results_entry/move", "/tournaments/555/results_entry/rosters", "/tournaments/555/results_entry/rosters", "/tournaments/555/results_entry"}
	if strings.Join(site.posted, " ") != strings.Join(want, " ") || sent.Report == nil || sent.Report.Results != 5 {
		t.Fatalf("sent %v, report %+v", site.posted, sent.Report)
	}
	var gammaBase, betaAnswers string
	db.QueryRow(`select value from rating_sync_base where fest_id = ? and rating_team = 3 and fact = 'roster'`, festID).Scan(&gammaBase)
	db.QueryRow(`select value from rating_sync_base where fest_id = ? and rating_team = 2 and fact = 'answers'`, festID).Scan(&betaAnswers)
	if gammaBase != "[30,99]" || betaAnswers != "10" {
		t.Fatalf("the base after the send: Гамма's roster %s, Бета's answers %s", gammaBase, betaAnswers)
	}
	reps := []any{site.bodies[1]["representative"], site.bodies[2]["representative"]}
	if !slices.Contains(reps, any(float64(7))) || !slices.Contains(reps, any(float64(8))) {
		t.Fatalf("the rosters went as %v", reps)
	}

	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/fest/%d/rating/export", festID), nil)
	req.AddCookie(&http.Cookie{Name: session.CookieName, Value: token})
	page := httptest.NewRecorder()
	srv.HandleFestRouter(page, req)
	if page.Code != http.StatusOK || !strings.Contains(page.Body.String(), "Выгружать нечего") {
		t.Fatalf("the page once the site has it all: %d %s", page.Code, page.Body)
	}
	req = httptest.NewRequest(http.MethodPost, fmt.Sprintf("/fest/%d/rating/export", festID), strings.NewReader(fmt.Sprintf("game=%d", gameID)))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.AddCookie(&http.Cookie{Name: session.CookieName, Value: token})
	page = httptest.NewRecorder()
	srv.HandleFestRouter(page, req)
	if page.Code != http.StatusOK || !strings.Contains(page.Body.String(), "rating.chgk.info/tournament/555") {
		t.Fatalf("the page after a send: %d %s", page.Code, page.Body)
	}
}

// A площадка whose заявка the site has not accepted stays out of the export:
// its teams are skipped with the reason, and the other площадки still go.
func TestTheExportSkipsAVenueTheSiteRefused(t *testing.T) {
	t.Parallel()
	fake := httptest.NewServer(&fakeRatingSite{t: t})
	t.Cleanup(fake.Close)
	srv := newAuthTestServer(t)
	srv.Eng().RatingAPI = fake.URL
	db := srv.Eng().DB
	res, err := db.Exec(`insert into fests(title, rating_id, revision, created_at, updated_at, kind) values('Синхрон', 555, 1, '2026-10-25', '2026-10-25', ?)`, multifest.Synch)
	if err != nil {
		t.Fatal(err)
	}
	festID, _ := res.LastInsertId()
	minsk, gomel := multifest.RatingVenue{ID: 10, Request: 100, Title: "Минск"}, multifest.RatingVenue{ID: 30, Request: 400, Title: "Гомель"}
	teams := []roster.FestRosterImportTeam{
		{RatingID: 1, Name: "Альфа", Venue: minsk, Players: []roster.FestRosterImportPlayer{{RatingID: 10, FirstName: "Альфа", LastName: "Капитан"}}},
		{RatingID: 4, Name: "Дельта", Venue: gomel, Players: []roster.FestRosterImportPlayer{{RatingID: 40, FirstName: "Дельта", LastName: "Капитан"}}},
	}
	if _, err := entrants.ImportFestRoster(srv.Eng(), t.Context(), festID, 555, teams, imports.RosterChoice{}); err != nil {
		t.Fatalf("import: %v", err)
	}
	withTx(t, db, func(ctx context.Context, tx *sql.Tx) error {
		_, _, err := festops.CreateGameTx(ctx, tx, gamebuild.Spec{FestID: festID, Type: games.OD, Label: "ОД", TourComp: []int{2}})
		return err
	})
	adminID, token := createAPITestSession(t, srv, "boss")
	addAPITestRole(t, srv, festID, adminID, roles.Admin)
	if resp := scopedAPIRequest(t, srv, http.MethodPut, "/api/auth/rating-token", map[string]string{"token": "rt_secret"}, token); resp.Code != http.StatusOK {
		t.Fatalf("save the token: %d %s", resp.Code, resp.Body)
	}
	resp := scopedAPIRequest(t, srv, http.MethodGet, fmt.Sprintf("/api/fest/%d/rating-export", festID), nil, token)
	if resp.Code != http.StatusOK {
		t.Fatalf("the preview: %d %s", resp.Code, resp.Body)
	}
	plan := decodeInto[struct {
		Plan ratingexport.Plan `json:"plan"`
	}](t, resp).Plan
	if len(plan.Venues) != 1 || plan.Venues[0].Title != "Минск" || len(plan.Skipped) != 1 || plan.Skipped[0].Team != "Дельта" {
		t.Fatalf("the площадки are %+v, the skipped %+v", plan.Venues, plan.Skipped)
	}
}

// A flat game whose own list numbers the fest's teams its own way and adds a
// team that is no fest team keeps no entrant list (game_participants), yet
// the export reads each fest team's answers under the number the game seats
// it at: here Gamma (1 in the fest) plays as 2 and takes the first question,
// Epsilon (2 in the fest) plays as 3 and takes the second.
func TestTheExportReadsEachTeamsAnswersUnderItsNumberInTheGame(t *testing.T) {
	t.Parallel()
	site := &fakeRatingSite{t: t}
	fake := httptest.NewServer(site)
	t.Cleanup(fake.Close)
	srv := newAuthTestServer(t)
	srv.Eng().RatingAPI = fake.URL
	db := srv.Eng().DB
	res, err := db.Exec(`insert into fests(title, rating_id, revision, created_at, updated_at) values('Фест', 555, 1, '2026-10-25', '2026-10-25')`)
	if err != nil {
		t.Fatal(err)
	}
	festID, _ := res.LastInsertId()
	teams := []roster.FestRosterImportTeam{{RatingID: 3, Name: "Гамма"}, {RatingID: 5, Name: "Эпсилон"}}
	if _, err := entrants.ImportFestRoster(srv.Eng(), t.Context(), festID, 555, teams, imports.RosterChoice{}); err != nil {
		t.Fatal(err)
	}
	adminID, token := createAPITestSession(t, srv, "boss")
	addAPITestRole(t, srv, festID, adminID, roles.Admin)
	api := festAPI(t, srv, festID, token)
	gameID := createGame(t, api, map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 2})
	code, body := api(http.MethodPut, fmt.Sprintf("/games/%d/teams", gameID), map[string]any{"own": true})
	var got gameTeamsView
	if code != http.StatusOK || json.Unmarshal([]byte(body), &got) != nil {
		t.Fatalf("separate list: %d %s", code, body)
	}
	festNumber := map[string]int64{}
	list := slices.Clone(got.Teams)
	inGame := map[string]int64{"Гамма": 2, "Эпсилон": 3}
	for i := range list {
		festNumber[list[i].Name] = list[i].Number
		list[i].Prev = list[i].Number
		list[i].Number = inGame[list[i].Name]
	}
	if festNumber["Гамма"] != 1 || festNumber["Эпсилон"] != 2 {
		t.Fatalf("the fest numbers its teams %v", festNumber)
	}
	// The guest takes number 1, Gamma's in the fest, so it is no fest team
	// and the game seats it without one.
	list = append(list, roster.OwnTeam{Number: 1, Name: "Гость"})
	if code, body := api(http.MethodPut, fmt.Sprintf("/games/%d/teams/list", gameID), map[string]any{"teams": list}); code != http.StatusOK {
		t.Fatalf("renumber: %d %s", code, body)
	}
	// The guest answers both questions, Gamma the first, Epsilon the second.
	if code, body := api(http.MethodPatch, fmt.Sprintf("/games/%d/state", gameID), map[string]any{"ops": []map[string]any{
		{"op": "set", "path": []any{"entries", 0, 0}, "value": 1},
		{"op": "set", "path": []any{"entries", 0, 1}, "value": 2},
		{"op": "set", "path": []any{"entries", 1, 0}, "value": 1},
		{"op": "set", "path": []any{"entries", 1, 1}, "value": 3},
		{"op": "set", "path": []any{"completed", 0}, "value": true},
		{"op": "set", "path": []any{"completed", 1}, "value": true},
	}}); code != http.StatusOK {
		t.Fatalf("answer: %d %s", code, body)
	}
	var entrantList int
	if err := db.QueryRow(`select count(*) from game_participants where game_id = ?`, gameID).Scan(&entrantList); err != nil {
		t.Fatal(err)
	}
	if entrantList != 0 {
		t.Fatalf("the game keeps an entrant list of %d; the test needs a game without one", entrantList)
	}

	if resp := scopedAPIRequest(t, srv, http.MethodPut, "/api/auth/rating-token", map[string]string{"token": "rt_secret"}, token); resp.Code != http.StatusOK {
		t.Fatalf("save the token: %d %s", resp.Code, resp.Body)
	}
	plan := decodeInto[struct {
		Plan ratingexport.Plan `json:"plan"`
	}](t, scopedAPIRequest(t, srv, http.MethodGet, fmt.Sprintf("/api/fest/%d/rating-export?game=%d", festID, gameID), nil, token)).Plan
	masks := map[int64]string{}
	for _, r := range plan.Results {
		masks[r.Team] = r.Mask
	}
	if masks[3] != "10" || masks[5] != "01" || len(masks) != 2 {
		t.Fatalf("the export sends %v, want Gamma (3) 10 and Epsilon (5) 01", masks)
	}
}
