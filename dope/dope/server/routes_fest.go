package dopeserver

import (
	"net/http"
	"strings"

	"dope/dope/domain/games"
	"dope/dope/domain/view"
	"dope/dope/export/gameexport"
	"dope/dope/platform/roles"
	"dope/dope/storage/festaccess"
	"dope/dope/web/hostpages"
	"dope/dope/web/pages"
	"dope/dope/web/route"

	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// handleFestRouter serves /fest/…. A fest has one address for everyone: the
// organizers' pages (hostpages' table: settings, rosters, the export…) where
// the path names one, else the table below — the fest page and the game
// pages, which show a host the host's page and anyone else the viewer's.
func (s *server) handleFestRouter(w http.ResponseWriter, r *http.Request) {
	if h, ok := s.hostPageServer().HostRoute(r); ok {
		h.ServeHTTP(w, r)
		return
	}
	s.fest().Mux.ServeHTTP(w, r)
}

func (s *server) fest() *route.Table {
	s.festOnce.Do(func() {
		t := route.New(&s.eng, route.DenyAPI)
		t.Handle("GET /fest/{fest}", route.Public, func(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
			// The visitor's role on the fest decides the page, once: an
			// organizer sees the dashboard, and ?viewer=1 shows them the page
			// everyone else sees. A role that does not resolve is none.
			if sc.User, sc.HasUser = s.eng.LookupSession(r); sc.HasUser {
				sc.Role, _ = festaccess.FestUserRoleFromQuery(r.Context(), s.eng.DB, sc.FestID, sc.User.UserID)
			}
			if !route.ViewerPreview(r) {
				if served, err := s.hostPageServer().ServeFestDashboard(w, r, sc); served || err != nil {
					return err
				}
			}
			mayView := sc.Role != ""
			if !mayView {
				var err error
				if mayView, err = route.HoldsViewLink(w, r, s.eng.DB, sc.FestID); err != nil {
					return err
				}
			}
			s.renderPublicFestPage(w, r, sc.FestID, mayView, roles.IsOrganizer(sc.Role))
			return nil
		})
		t.Handle("GET /fest/{fest}/game/{rest...}", route.Public, s.viewerGamePage)
		t.Handle("GET /fest/{fest}/venues", route.Read, s.festVenuesPage)
		s.festTable = t
	})
	return s.festTable
}

// viewerGamePage is /fest/{fest}/game/{game}[/view…][/static] and the XLSX
// download /fest/{fest}/game/{game}.xlsx. A trailing /static segment forces
// the static snapshot (the always-on, edge-cacheable handle) whatever the load
// mode. The download is read-gated so hosts of a private fest can fetch it;
// the pages need the fest to be public.
func (s *server) viewerGamePage(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	parts := append([]string{"game"}, strings.Split(strings.TrimSuffix(r.PathValue("rest"), "/"), "/")...)
	forceStatic := false
	if len(parts) > 2 && parts[len(parts)-1] == "static" {
		forceStatic = true
		parts = parts[:len(parts)-1]
	}
	if len(parts) == 2 && strings.HasSuffix(parts[1], ".xlsx") {
		gameID, err := resolveGameID(r.Context(), s.eng.DB, sc.FestID, strings.TrimSuffix(parts[1], ".xlsx"))
		if err != nil || gameID <= 0 {
			return route.NotFound
		}
		if _, ok := s.api().Admit(w, r, route.Read, sc.FestID, gameID); !ok {
			return nil
		}
		gameexport.HandleScopedGameExport(s, w, r, sc.FestID, gameID)
		return nil
	}
	if !route.GamePagePath(parts) {
		return route.NotFound
	}
	if route.RedirectToGamePage(w, r, "/fest/"+r.PathValue("fest"), parts, forceStatic) {
		return nil
	}
	// A public fest's pages are anyone's; a private fest's, its organizers' —
	// a host an admin limited to other Games watches the rest from here.
	if _, ok := s.fest().Admit(w, r, route.Read, sc.FestID, 0); !ok {
		return nil
	}
	gameID, err := resolveGameID(r.Context(), s.eng.DB, sc.FestID, parts[1])
	if err != nil || gameID <= 0 {
		s.serveAppHTML(w, r, games.Get("").Page)
		return nil
	}
	var gameType string
	if err := s.eng.DB.QueryRowContext(r.Context(), `select game_type from games where id = ? and fest_id = ?`, gameID, sc.FestID).Scan(&gameType); err != nil {
		s.serveAppHTML(w, r, games.Get("").Page)
		return nil
	}
	scope := festScope{FestID: sc.FestID, GameID: gameID}
	def := games.Get(gameType)
	initRoute := staticRoute{FestID: sc.FestID, GameID: gameID}
	// A static snapshot is served Cache-Control: public — an edge may keep it
	// for anyone. A private fest's page reaches only its organizers, so it is
	// always the live one (no-cache), never a snapshot.
	var isPublic int
	if err := s.eng.DB.QueryRowContext(r.Context(), `select is_public from fests where id = ?`, sc.FestID).Scan(&isPublic); err != nil {
		return err
	}
	if isPublic == 0 {
		if forceStatic {
			return route.NotFound
		}
		s.serveGameHTMLWithInit(w, r, def.Page, scope)
		return nil
	}
	serveStatic, release := lockdownServes(forceStatic, s.eng.StaticMode.Load(), session.HasCookie(r), &s.eng.LiveFallthrough)
	defer release()
	if serveStatic {
		s.serveStaticSnapshot(w, r, initRoute)
		return nil
	}
	s.serveGameHTMLWithInit(w, r, def.Page, scope)
	return nil
}

// festVenuesPage is /fest/{fest}/venues: the fest's venues and what each
// plays, for anyone who may see the fest.
func (s *server) festVenuesPage(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	var title, slug string
	if err := s.eng.DB.QueryRowContext(r.Context(), `select title, coalesce(slug, '') from fests where id = ?`, sc.FestID).Scan(&title, &slug); err != nil {
		return err
	}
	pages.RenderDoc(w, s.eng.AssetETags, hostpages.FestVenuesDoc(view.Ref(slug, sc.FestID), title))
	return nil
}
