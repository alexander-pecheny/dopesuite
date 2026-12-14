package tests

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"dope/dope/platform/roles"

	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// A private fest's viewer, given by the access list, sees the fest page and its
// games as anyone sees a public fest's, and none of the organizers' pages or
// writes.
func TestAViewerSeesAPrivateFestAndRunsNothing(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	festID, gameID := scopedAPITestIDs(t, srv)
	db := srv.Eng().DB
	if _, err := db.Exec(`update fests set is_public = 0 where id = ?`, festID); err != nil {
		t.Fatal(err)
	}
	adminID, adminToken := createAPITestSession(t, srv, "boss")
	addAPITestRole(t, srv, festID, adminID, roles.Admin)
	_, viewerToken := createAPITestSession(t, srv, "watcher")

	page := func(path, token string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.AddCookie(&http.Cookie{Name: session.CookieName, Value: token})
		rec := httptest.NewRecorder()
		srv.HandleFestRouter(rec, req)
		return rec
	}
	festPage := fmt.Sprintf("/fest/%d", festID)
	gamePage := fmt.Sprintf("/fest/%d/game/%d/", festID, gameID)
	if got := page(gamePage, viewerToken); got.Code != http.StatusNotFound {
		t.Fatalf("a stranger opened a private game: %d", got.Code)
	}

	access := fmt.Sprintf("/api/fest/%d/access", festID)
	grant := map[string]any{"lines": "watcher:viewer"}
	if resp := scopedAPIRequest(t, srv, http.MethodPost, access, grant, adminToken); resp.Code != http.StatusOK {
		t.Fatalf("grant viewer: %d %s", resp.Code, resp.Body.String())
	}
	if !strings.Contains(page(festPage, adminToken).Body.String(), `value="viewer"`) {
		t.Fatal("the dashboard does not offer the viewer role")
	}
	for _, path := range []string{festPage, gamePage} {
		if got := page(path, viewerToken); got.Code != http.StatusOK {
			t.Fatalf("the viewer could not open %s: %d", path, got.Code)
		}
	}
	if got := page(festPage+"/teams", viewerToken); got.Code != http.StatusForbidden {
		t.Fatalf("the viewer opened the teams page: %d", got.Code)
	}
	state := fmt.Sprintf("/api/fest/%d/games/%d/state", festID, gameID)
	if resp := scopedAPIRequest(t, srv, http.MethodGet, state, nil, viewerToken); resp.Code != http.StatusOK {
		t.Fatalf("the viewer could not read the state: %d", resp.Code)
	}
	if resp := scopedAPIRequest(t, srv, http.MethodPatch, state, map[string]any{}, viewerToken); resp.Code != http.StatusForbidden {
		t.Fatalf("the viewer wrote the state: %d", resp.Code)
	}
}

// An admin makes a private fest a link for viewers. Without a login it opens
// the fest page and any of its game pages, and a new link stops the old one.
func TestAViewerLinkOpensAPrivateFestAndItsGames(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	festID, gameID := scopedAPITestIDs(t, srv)
	if _, err := srv.Eng().DB.Exec(`update fests set is_public = 0 where id = ?`, festID); err != nil {
		t.Fatal(err)
	}
	adminID, adminToken := createAPITestSession(t, srv, "boss")
	addAPITestRole(t, srv, festID, adminID, roles.Admin)
	hostID, hostToken := createAPITestSession(t, srv, "runner")
	addAPITestRole(t, srv, festID, hostID, roles.Host)

	link := fmt.Sprintf("/api/fest/%d/view-link", festID)
	if resp := scopedAPIRequest(t, srv, http.MethodPost, link, map[string]any{"on": true}, hostToken); resp.Code != http.StatusForbidden {
		t.Fatalf("a host made a link: %d", resp.Code)
	}
	type viewLink struct{ URL, Query string }
	mint := func() viewLink {
		t.Helper()
		resp := scopedAPIRequest(t, srv, http.MethodPost, link, map[string]any{"on": true}, adminToken)
		if resp.Code != http.StatusOK {
			t.Fatalf("make link: %d %s", resp.Code, resp.Body.String())
		}
		return decodeInto[viewLink](t, resp)
	}
	first := mint()
	if !strings.HasSuffix(first.URL, fmt.Sprintf("/fest/%d%s", festID, first.Query)) {
		t.Fatalf("link: %+v", first)
	}
	open := func(path string) int {
		t.Helper()
		rec := httptest.NewRecorder()
		srv.HandleFestRouter(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec.Code
	}
	festPage := fmt.Sprintf("/fest/%d", festID)
	gamePage := fmt.Sprintf("/fest/%d/game/%d/", festID, gameID)
	for _, path := range []string{festPage, gamePage} {
		if code := open(path); code != http.StatusNotFound {
			t.Fatalf("%s opened without the link: %d", path, code)
		}
		if code := open(path + first.Query); code != http.StatusOK {
			t.Fatalf("%s did not open by the link: %d", path, code)
		}
	}
	if !strings.Contains(dashboard(t, srv, festID, adminToken), url.QueryEscape(strings.TrimPrefix(first.Query, "?token="))) {
		t.Fatal("the dashboard does not show the link")
	}

	second := mint()
	if code := open(gamePage + first.Query); code != http.StatusNotFound {
		t.Fatalf("the old link still opens a game: %d", code)
	}
	if code := open(gamePage + second.Query); code != http.StatusOK {
		t.Fatalf("the new link does not open a game: %d", code)
	}
	if resp := scopedAPIRequest(t, srv, http.MethodPost, link, map[string]any{"on": false}, adminToken); resp.Code != http.StatusOK {
		t.Fatalf("turn off: %d", resp.Code)
	}
	if code := open(festPage + second.Query); code != http.StatusNotFound {
		t.Fatalf("a link turned off still opens the fest: %d", code)
	}
}

func dashboard(t *testing.T, srv interface {
	HandleFestRouter(http.ResponseWriter, *http.Request)
}, festID int64, token string) string {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/fest/%d", festID), nil)
	req.AddCookie(&http.Cookie{Name: session.CookieName, Value: token})
	rec := httptest.NewRecorder()
	srv.HandleFestRouter(rec, req)
	return rec.Body.String()
}
