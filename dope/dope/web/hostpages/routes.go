package hostpages

import (
	"net/http"
	"net/url"
	"strings"

	"dope/dope/domain/multifest"
	"dope/dope/platform/roles"
	"dope/dope/storage/festaccess"
	"dope/dope/web/pages"
	"dope/dope/web/route"
	dopeui "dope/dope/web/ui"
	dopestrings "dope/i18nstrings"
)

// HandleHostRedirect answers /host and /host/… with the same page without the
// prefix, for good (ADR-0040): a host's page and a viewer's are one address,
// and the session decides what it shows. 308 keeps a form's POST a POST.
func (s *Server) HandleHostRedirect(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimPrefix(r.URL.Path, "/host")
	if target == "" {
		target = "/"
	}
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	http.Redirect(w, r, target, http.StatusPermanentRedirect)
}

// HostRoute is the host pages' table, when the request names one of its
// pages: the server's /fest/ router asks here first and serves the viewer's
// pages otherwise. The table serves the request itself (ServeMux.ServeHTTP),
// which is what sets the path's {fest} and {game} values.
func (s *Server) HostRoute(r *http.Request) (http.Handler, bool) {
	_, pattern := s.routes().Mux.Handler(r)
	return s.routes().Mux, pattern != ""
}

// routes is the host pages' table. Their denial policy: no session sends the
// visitor to log in and back; no role on the fest is a 404, as for a page that
// is not there; the wrong role is a 403.
func (s *Server) routes() *route.Table {
	s.once.Do(func() { s.table = s.buildRoutes() })
	return s.table
}

func (s *Server) denyHost(w http.ResponseWriter, r *http.Request, d route.Denial) {
	switch d {
	case route.NoSession:
		http.Redirect(w, r, "/login?next="+url.QueryEscape(r.URL.RequestURI()), http.StatusSeeOther)
	case route.NoRole:
		http.NotFound(w, r)
	case route.Forbidden:
		s.renderForbidden(w, r, dopestrings.Default.Host.Forbidden.Note())
	default:
		route.DenyAPI(w, r, d)
	}
}

// isSynch says whether the request's fest is a synch fest, whose teams and
// numbers live on its venues' pages and which has no use for the regular
// fest's teams, numbers, players and troikas pages.
func (s *Server) isSynch(r *http.Request, sc route.Scope) (bool, error) {
	kind, err := multifest.FestKind(r.Context(), s.h.Engine().DB, sc.FestID)
	return kind == multifest.Synch, err
}

// toVenues sends a synch fest's visitor to the dashboard's venues.
func (s *Server) toVenues(w http.ResponseWriter, r *http.Request, err error) error {
	if err != nil {
		return err
	}
	http.Redirect(w, r, "/fest/"+r.PathValue("fest")+"#venues", http.StatusSeeOther)
	return nil
}

// notSynch serves a regular fest's page, and sends a synch fest's visitor to
// its venues.
func (s *Server) notSynch(f func(http.ResponseWriter, *http.Request, route.Scope)) route.Handler {
	return func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
		if synch, err := s.isSynch(r, sc); err != nil || synch {
			return s.toVenues(w, r, err)
		}
		f(w, r, sc)
		return nil
	}
}

// renderForbidden is a 403 a person can read, with the way back to the fest.
func (s *Server) renderForbidden(w http.ResponseWriter, r *http.Request, note string) {
	str := dopestrings.Default
	pages.RenderDocStatus(w, s.h.Engine().AssetETags, &dopeui.Doc{Nodes: []dopeui.Node{dopeui.Page(
		dopeui.Title(str.Host.Forbidden.Title()), dopeui.PagePublic,
		dopeui.Publictopbar(pages.Trail([]dopeui.Item{pages.HomeCrumb()}, str.Host.Forbidden.Title())),
		dopeui.Section(dopeui.Subhead(dopeui.Text(str.Host.Forbidden.Heading())), dopeui.Hint(dopeui.Text(note)),
			dopeui.Row(dopeui.Button(dopeui.Href("/fest/"+r.PathValue("fest")), dopeui.Text(str.Host.Forbidden.OpenFest())))),
	)}}, http.StatusForbidden)
}

func (s *Server) buildRoutes() *route.Table {
	t := route.New(s.h.Engine(), s.denyHost)
	const fest, game = "/fest/{fest}", "/fest/{fest}/game/{game}"
	page := func(f func(http.ResponseWriter, *http.Request, int64)) route.Handler {
		return func(w http.ResponseWriter, r *http.Request, sc route.Scope) error { f(w, r, sc.FestID); return nil }
	}
	pageScoped := func(f func(http.ResponseWriter, *http.Request, int64)) func(http.ResponseWriter, *http.Request, route.Scope) {
		return func(w http.ResponseWriter, r *http.Request, sc route.Scope) { f(w, r, sc.FestID) }
	}
	scoped := func(f func(http.ResponseWriter, *http.Request, route.Scope)) route.Handler {
		return func(w http.ResponseWriter, r *http.Request, sc route.Scope) error { f(w, r, sc); return nil }
	}
	gamePage := func(f func(http.ResponseWriter, *http.Request, int64, int64)) route.Handler {
		return func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
			f(w, r, sc.FestID, sc.GameID)
			return nil
		}
	}
	t.Handle("GET "+newFestPath, route.Session, func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
		pages.RenderDoc(w, s.h.Engine().AssetETags, NewFestDoc("", nil))
		return nil
	})
	t.Handle("POST /fest", route.Session, func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
		s.handleHostCreateFest(w, r, sc.User)
		return nil
	})
	t.Handle("POST "+fest, route.Manager, page(s.handleHostUpdateFest))
	t.Handle("GET "+fest+"/teams", route.Roster, scoped(s.renderHostFestTeams))
	t.Handle("POST "+fest+"/teams", route.Roster, scoped(s.handleHostSaveFestTeamFlags))
	t.Handle("GET "+fest+"/venue/{venue}", route.Roster, s.renderHostVenuePage)
	t.Handle("GET "+fest+"/players", route.Manager, s.notSynch(pageScoped(s.renderHostFestPlayers)))
	t.Handle("GET "+fest+"/troikas", route.Manager, s.notSynch(pageScoped(s.renderHostFestTroikas)))
	t.Handle("POST "+fest+"/troikas", route.Manager, page(s.handleHostSaveTroikas))
	t.Handle("POST "+fest+"/access", route.Manager, func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
		s.handleHostSaveAccess(w, r, sc.FestID, sc.User.UserID)
		return nil
	})
	t.Handle("POST "+fest+"/invites", route.Manager, s.handleHostCreateInvite)
	t.Handle("POST "+fest+"/view-link", route.Manager, s.handleHostViewLink)
	for _, kind := range inviteKinds {
		t.Handle("POST "+fest+"/"+kind.path+"/{id}/revoke", route.Manager, s.handleHostChangeInvite(kind, false))
		t.Handle("POST "+fest+"/"+kind.path+"/{id}/delete", route.Manager, s.handleHostChangeInvite(kind, true))
	}
	t.Handle("POST "+fest+"/delete", route.Creator, func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
		s.handleHostDeleteFest(w, r, sc.FestID, sc.User.UserID)
		return nil
	})
	t.Handle("GET "+fest+"/game/new", route.Manager, page(func(w http.ResponseWriter, r *http.Request, id int64) { s.renderHostCreateGamePage(w, r, id, "", "") }))
	t.Handle("POST "+fest+"/game/new", route.Manager, page(s.handleHostCreateGame))
	t.Handle("POST "+game+"/delete", route.Manager, gamePage(s.handleHostDeleteGame))
	t.Handle("POST "+game+"/clear", route.Manager, gamePage(s.handleHostClearGame))
	t.Handle("GET "+game+"/settings", route.Manager, gamePage(func(w http.ResponseWriter, r *http.Request, id, gid int64) {
		s.renderHostGameSettings(w, r, id, gid, "")
	}))
	t.Handle("POST "+game+"/settings", route.Manager, gamePage(s.handleHostUpdateGameSettings))
	// A Troika game's troikas (ADR-0038).
	t.Handle("GET "+game+"/troikas", route.Manager, gamePage(s.renderHostGameTroikas))
	t.Handle("POST "+game+"/troikas", route.Manager, gamePage(s.handleHostSaveGameTroikas))
	t.Handle("GET "+fest+"/rating/import", route.Manager, page(func(w http.ResponseWriter, r *http.Request, id int64) { s.renderHostRatingImportPage(w, r, id, "", "") }))
	t.Handle("POST "+fest+"/rating/import", route.Manager, page(s.handleHostImportRatingRoster))
	t.Handle("POST "+fest+"/rating/undo", route.Manager, page(s.handleHostUndoRatingImport))
	t.Handle("GET "+fest+"/rating/export", route.Manager, scoped(s.renderRatingExport))
	t.Handle("POST "+fest+"/rating/export", route.Manager, scoped(s.renderRatingExport))
	t.Handle("POST "+fest+"/rating/export/identify", route.Manager, scoped(s.renderRatingIdentify))
	t.Handle("GET "+fest+"/audit", route.Manager, page(func(w http.ResponseWriter, r *http.Request, id int64) {
		s.pages().RenderHostFestAudit(w, r, id, "", "")
	}))
	t.Handle("GET "+fest+"/audit/{game}", route.Manager, gamePage(func(w http.ResponseWriter, r *http.Request, id, gid int64) {
		s.pages().RenderGameJournal(w, r, id, gid, "", "")
	}))
	t.Handle("POST "+fest+"/audit/{game}/revert", route.Manager, gamePage(s.pages().HandleGameRevert))
	return t
}

// ServeFestDashboard is a fest's page as its organizers see it, when the
// visitor is one (sc.Role, resolved by the caller): the dashboard, or a host
// of one venue's venue page. served is false for anyone else, who sees the
// public page.
func (s *Server) ServeFestDashboard(w http.ResponseWriter, r *http.Request, sc route.Scope) (served bool, err error) {
	if sc.Role == "" {
		return false, nil
	}
	venues, all, err := festaccess.RosterVenues(r.Context(), s.h.Engine().DB, sc.FestID, sc.User.UserID, sc.Role)
	if err != nil {
		return false, err
	}
	if !all && len(venues) == 1 {
		http.Redirect(w, r, venuePageURL(r.PathValue("fest"), venues[0]), http.StatusSeeOther)
		return true, nil
	}
	if !roles.CanManageFest(sc.Role) {
		return false, nil
	}
	s.renderHostFestDashboard(w, r, sc.FestID, hostDashMessages{})
	return true, nil
}
