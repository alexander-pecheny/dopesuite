package route

import (
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"dope/dope/domain/core"

	"code.pecheny.me/pecheny/dopesuite/dopecore/authcred"
	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// The access matrix: every level × every caller, on a public and a private
// fest. Callers are named by their role on the fest; "anon" has no session,
// "outsider" a session and no role, "link" no session and the private fest's
// link for viewers.
func newTable(t *testing.T) (*Table, map[string]string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file::memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
create table users(id integer primary key, username text, telegram_username text, is_system integer default 0);
create table sessions(id integer primary key, user_id integer, token_hash text unique, created_at text, expires_at text, last_seen_at text);
create table fests(id integer primary key, slug text unique, is_public integer default 0, created_by integer, view_token text);
create table fest_organizers(fest_id integer, user_id integer, role text, added_at text);
create table fest_game_hosts(fest_id integer, game_id integer, user_id integer);
create table fest_venue_hosts(fest_id integer, multifest_venue_id integer, user_id integer);
create table multifest_venues(id integer primary key, fest_id integer, position integer);
create table games(id integer primary key, fest_id integer, slug text, game_type text default 'od', multifest_venue_id integer);
create table fest_teams(id integer primary key, fest_id integer, name text, city text default '', position real, number integer, deleted integer default 0, multifest_venue_id integer, venue_number integer);
create table game_participants(game_id integer, participant_id integer, position integer, number integer default 0);
insert into users(id, username) values (1,'creator'),(2,'admin'),(3,'host'),(4,'outsider'),(5,'viewer');
insert into fests(id, slug, is_public, created_by, view_token) values (10,'open',1,1,null),(20,'closed',0,1,'secret');
insert into fest_organizers values (10,2,'admin',''),(10,3,'host',''),(10,5,'viewer',''),(20,2,'admin',''),(20,3,'host',''),(20,5,'viewer','');
insert into games(id, fest_id, slug) values (100,10,'g'),(200,20,'g');
insert into fest_teams(fest_id, name, position, number) values (10,'A',1,1),(20,'B',1,null);`); err != nil {
		t.Fatal(err)
	}
	tokens := map[string]string{}
	now := time.Now()
	for uid, name := range map[int64]string{1: "creator", 2: "admin", 3: "host", 4: "outsider", 5: "viewer"} {
		tok, err := authcred.CreateSession(t.Context(), db, uid, now)
		if err != nil {
			t.Fatal(err)
		}
		tokens[name] = tok
	}
	return New(&core.Engine{DB: db}, DenyAPI), tokens
}

func TestAccessMatrix(t *testing.T) {
	tbl, tokens := newTable(t)
	ok := func(w http.ResponseWriter, r *http.Request, sc Scope) error { return JSON(w, sc.Role) }
	levels := map[string]Access{"public": Public, "session": Session, "publicfest": PublicFest, "read": Read, "member": Member, "editor": Editor, "roster": Roster, "manager": Manager, "creator": Creator}
	for name, a := range levels {
		tbl.Handle("POST /"+name+"/{fest}/games/{game}", a, ok)
	}
	tbl.Handle("POST /numbered/{fest}/games/{game}", Editor.Numbered(), ok)

	const o = 200
	type row struct {
		level, fest                                        string
		anon, link, outsider, viewer, host, admin, creator int
	}
	rows := []row{
		{"public", "open", o, o, o, o, o, o, o},
		{"public", "closed", o, o, o, o, o, o, o},
		{"session", "open", 401, 401, o, o, o, o, o},
		{"publicfest", "open", o, o, o, o, o, o, o},
		{"publicfest", "closed", 404, 404, 404, 404, 404, 404, 404},
		{"read", "open", o, o, o, o, o, o, o},
		{"read", "closed", 404, o, 404, o, o, o, o},
		{"member", "open", 401, 401, 403, 403, o, o, o},
		{"member", "closed", 401, 401, 403, 403, o, o, o},
		{"editor", "closed", 401, 401, 403, 403, o, o, o},
		{"roster", "closed", 401, 401, 403, 403, 403, o, o},
		{"manager", "closed", 401, 401, 403, 403, 403, o, o},
		{"creator", "closed", 401, 401, 403, 403, 403, 403, o},
		{"numbered", "open", 401, 401, 403, 403, o, o, o},
		{"numbered", "closed", 401, 401, 403, 403, 409, 409, 409},
	}
	for _, rw := range rows {
		for caller, want := range map[string]int{"anon": rw.anon, "link": rw.link, "outsider": rw.outsider, "viewer": rw.viewer, "host": rw.host, "admin": rw.admin, "creator": rw.creator} {
			path := "/" + rw.level + "/" + rw.fest + "/games/g"
			if caller == "link" {
				path += ViewLinkQuery("secret")
			}
			req := httptest.NewRequest("POST", path, nil)
			if caller != "anon" && caller != "link" {
				req.AddCookie(&http.Cookie{Name: session.CookieName, Value: tokens[caller]})
			}
			rec := httptest.NewRecorder()
			tbl.Mux.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Errorf("%s on %s as %s: %d, want %d (%s)", rw.level, rw.fest, caller, rec.Code, want, rec.Body.String())
			}
		}
	}
}

// A followed link for viewers leaves a cookie that opens the private fest
// without the query, a wrong secret opens nothing, and a new link stops the
// old cookie.
func TestViewLinkCookie(t *testing.T) {
	tbl, _ := newTable(t)
	tbl.Handle("GET /read/{fest}", Read, func(w http.ResponseWriter, r *http.Request, sc Scope) error { return nil })
	get := func(path string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		for _, c := range cookies {
			req.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		tbl.Mux.ServeHTTP(rec, req)
		return rec
	}
	if rec := get("/read/closed" + ViewLinkQuery("wrong")); rec.Code != http.StatusNotFound {
		t.Fatalf("wrong secret: %d", rec.Code)
	}
	rec := get("/read/closed" + ViewLinkQuery("secret"))
	cookies := rec.Result().Cookies()
	if rec.Code != http.StatusOK || len(cookies) != 1 {
		t.Fatalf("link: %d, cookies %v", rec.Code, cookies)
	}
	if rec := get("/read/closed", cookies...); rec.Code != http.StatusOK {
		t.Fatalf("cookie: %d", rec.Code)
	}
	if _, err := tbl.Eng.DB.Exec(`update fests set view_token = 'other' where id = 20`); err != nil {
		t.Fatal(err)
	}
	if rec := get("/read/closed", cookies...); rec.Code != http.StatusNotFound {
		t.Fatalf("old cookie after a new link: %d", rec.Code)
	}
}

func TestPathResolutionAndErrors(t *testing.T) {
	tbl, _ := newTable(t)
	tbl.Handle("GET /f/{fest}/g/{game}", Public, func(w http.ResponseWriter, r *http.Request, sc Scope) error {
		return JSON(w, []int64{sc.FestID, sc.GameID})
	})
	tbl.Handle("GET /boom/{fest}", Public, func(http.ResponseWriter, *http.Request, Scope) error { return BadRequest("nope") })
	tbl.Handle("GET /gone/{fest}", Public, func(http.ResponseWriter, *http.Request, Scope) error { return sql.ErrNoRows })
	cases := map[string]struct {
		code int
		body string
	}{
		"/f/open/g/g":   {200, "[10,100]"},
		"/f/10/g/100":   {200, "[10,100]"},
		"/f/open/g/200": {404, ""},
		"/f/nope/g/g":   {404, ""},
		"/boom/open":    {400, "nope\n"},
		"/gone/open":    {404, ""},
	}
	for path, want := range cases {
		rec := httptest.NewRecorder()
		tbl.Mux.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != want.code || (want.body != "" && rec.Body.String() != want.body) {
			t.Errorf("%s: %d %q, want %d %q", path, rec.Code, rec.Body.String(), want.code, want.body)
		}
	}
	rec := httptest.NewRecorder()
	tbl.Mux.ServeHTTP(rec, httptest.NewRequest("POST", "/f/open/g/g", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("wrong method: %d", rec.Code)
	}
}

func TestSameOriginOnUnsafeMethods(t *testing.T) {
	tbl, _ := newTable(t)
	tbl.Handle("POST /x", Public, func(w http.ResponseWriter, r *http.Request, sc Scope) error { return nil })
	req := httptest.NewRequest("POST", "/x", nil)
	req.Host = "dope.test"
	req.Header.Set("Origin", "https://evil.test")
	rec := httptest.NewRecorder()
	tbl.Mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin POST: %d", rec.Code)
	}
	t.Setenv(TrustedOriginHostsEnv, "https://evil.test")
	rec = httptest.NewRecorder()
	tbl.Mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("trusted origin: %d", rec.Code)
	}
}

func TestGamePagePath(t *testing.T) {
	cases := []struct {
		parts []string
		want  bool
	}{
		{[]string{"game", "g"}, true},
		{[]string{"game", "g", "venues"}, true},
		{[]string{"game", "g", "seed-import"}, true},
		{[]string{"game", "g", "entrants"}, true},
		{[]string{"game", "g", "entrants", "x"}, false},
		{[]string{"game", "g", "stage", "s1"}, true},
		{[]string{"game", "g", "stage"}, false},
		{[]string{"game", ""}, false},
		{[]string{"team", "g"}, false},
	}
	for _, c := range cases {
		if got := GamePagePath(c.parts); got != c.want {
			t.Errorf("%v: %v", c.parts, got)
		}
	}
}

// Every old sub-path of a game page lands on its tab or bout of the one page.
func TestGamePageTarget(t *testing.T) {
	cases := []struct {
		parts []string
		want  string
		ok    bool
	}{
		{[]string{"game", "g"}, "", false},
		{[]string{"game", "g", "venues"}, "#venues", true},
		{[]string{"game", "g", "stats"}, "#stats", true},
		{[]string{"game", "g", "roster"}, "#roster", true},
		{[]string{"game", "g", "seed-import"}, "#entrants", true},
		{[]string{"game", "g", "entrants"}, "#entrants", true},
		{[]string{"game", "g", "stage", "s1-r1"}, "#stage:s1-r1", true},
		{[]string{"game", "g", "matches", "AB"}, "#@AB", true},
	}
	for _, c := range cases {
		if got, ok := GamePageTarget(c.parts); got != c.want || ok != c.ok {
			t.Errorf("%v: %q %v, want %q %v", c.parts, got, ok, c.want, c.ok)
		}
	}
	rec := httptest.NewRecorder()
	if !RedirectToGamePage(rec, httptest.NewRequest(http.MethodGet, "/fest/f/game/g/matches/A/static", nil), "/fest/f", []string{"game", "g", "matches", "A"}, true) {
		t.Fatal("an old bout address was not redirected")
	}
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/fest/f/game/g/static#@A" {
		t.Fatalf("redirect = %d %q", rec.Code, rec.Header().Get("Location"))
	}
}

// A JSONStatus refusal carries its body as JSON under its own status, so the
// caller can act on the details.
func TestWriteErrorJSONStatus(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, httptest.NewRequest(http.MethodPost, "/", nil),
		fmt.Errorf("wrapped: %w", &JSONStatus{Code: http.StatusConflict, Body: map[string]int{"dropped": 2}}))
	if rec.Code != http.StatusConflict || rec.Body.String() != `{"dropped":2}` ||
		!strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("got %d %q %q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
}
