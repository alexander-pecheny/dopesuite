package tests

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// A fest has one address for its host and its viewers: the old /host/…
// pages answer with the same page without the prefix, for good, and a host's
// /fest/… is the host's page, shown as a viewer sees it with ?viewer=1.
func TestAFestHasOneAddress(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	db := srv.Eng().DB
	token := createTestSession(t, srv, systemUserID(t, db))
	festID := newFest(t, db, "one-address", "Фест", systemUserID(t, db))
	if _, err := db.Exec(`update fests set is_public = 1 where id = ?`, festID); err != nil {
		t.Fatal(err)
	}
	get := func(path, cookie string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, path, nil)
		if cookie != "" {
			r.AddCookie(&http.Cookie{Name: session.CookieName, Value: cookie})
		}
		w := httptest.NewRecorder()
		srv.HostPageServer().HandleHostRedirect(w, r)
		if strings.HasPrefix(path, "/fest") {
			w = httptest.NewRecorder()
			srv.HandleFestRouter(w, r)
		}
		return w
	}
	for path, want := range map[string]string{
		"/host":                        "/",
		"/host/fest/one-address/teams": "/fest/one-address/teams",
		"/host/fest/one-address?x=1":   "/fest/one-address?x=1",
	} {
		w := get(path, "")
		if w.Code != http.StatusPermanentRedirect || w.Header().Get("Location") != want {
			t.Errorf("%s: %d → %q, want 308 → %q", path, w.Code, w.Header().Get("Location"), want)
		}
	}
	// An old host-only tab of a game page lands on that tab of the one page,
	// signed in or not: the page shows the tab only to whoever may see it.
	for _, cookie := range []string{token, ""} {
		w := get("/host/fest/one-address/game/g/entrants", cookie)
		if w.Code != http.StatusPermanentRedirect || w.Header().Get("Location") != "/fest/one-address/game/g/entrants" {
			t.Fatalf("/host/…/entrants: %d → %q", w.Code, w.Header().Get("Location"))
		}
		for _, tab := range []string{"entrants", "seed-import"} {
			w = get("/fest/one-address/game/g/"+tab, cookie)
			if w.Code != http.StatusFound || w.Header().Get("Location") != "/fest/one-address/game/g/#entrants" {
				t.Errorf("/fest/…/game/g/%s: %d → %q, want 302 → the game's #entrants", tab, w.Code, w.Header().Get("Location"))
			}
		}
	}
	dash := get(fmt.Sprintf("/fest/%d", festID), token).Body.String()
	if !strings.Contains(dash, `action="/fest/one-address"`) || !strings.Contains(dash, `href="/fest/one-address?viewer=1"`) {
		t.Fatalf("an organizer's fest page is not the dashboard with the switch: %s", dash)
	}
	preview := get(fmt.Sprintf("/fest/%d?viewer=1", festID), token).Body.String()
	if strings.Contains(preview, `action="/fest/one-address"`) || !strings.Contains(preview, `class="action-icon view-switch" href="/fest/one-address"`) {
		t.Fatalf("the preview is not the public page with the way back: %s", preview)
	}
	viewer := get(fmt.Sprintf("/fest/%d", festID), "").Body.String()
	if strings.Contains(viewer, `action="/fest/one-address"`) || strings.Contains(viewer, "view-switch") {
		t.Fatalf("a viewer sees host controls: %s", viewer)
	}
}
