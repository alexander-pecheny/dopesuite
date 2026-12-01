package dopeserver

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"time"

	"dope/dope/domain/games"
	"dope/dope/domain/multifest"
	"dope/dope/domain/view"
	"dope/dope/platform/markdown"
	"dope/dope/platform/util"
	"dope/dope/web/hostpages"
	"dope/dope/web/pages"
	"dope/dope/web/route"
	dopestrings "dope/i18nstrings"
)

func (s *server) handlePublicIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.RenderIndex(w, r, "")
}

// RenderIndex renders the home page: the visitor's own fests when signed in,
// then the public ones. errMsg is a refused fest creation.
func (s *server) RenderIndex(w http.ResponseWriter, r *http.Request, errMsg string) {
	summaries, err := s.loadPublicFestSummaries(r.Context())
	if err != nil {
		log.Printf("internal error: %v", err)
		http.Error(w, dopestrings.Default.Server.Error.Internal(), http.StatusInternalServerError)
		return
	}
	mine, err := s.hostPageServer().LoadMyFests(r, errMsg)
	if err != nil {
		route.WriteError(w, r, err)
		return
	}
	groups := hostpages.GroupFests(summaries, time.Now().Format("2006-01-02"))
	// The page differs by who is signed in: no shared cache keeps one.
	w.Header().Set("Cache-Control", "private, no-cache")
	pages.RenderDoc(w, s.eng.AssetETags, hostpages.IndexDoc(groups, mine))
}

// renderPublicFestPage is a fest's page as its viewers see it. member says
// the visitor has a role on the fest.
func (s *server) renderPublicFestPage(w http.ResponseWriter, r *http.Request, id int64, member bool) {
	detail, public, err := s.loadPublicFestDetail(r.Context(), id)
	// A private fest's page is its people's alone, as its game pages are.
	if err == nil && !public && !member {
		err = sql.ErrNoRows
	}
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		log.Printf("internal error: %v", err)
		http.Error(w, dopestrings.Default.Server.Error.Internal(), http.StatusInternalServerError)
		return
	}
	detail.Preview = route.ViewerPreview(r) && member
	pages.RenderDoc(w, s.eng.AssetETags, hostpages.PublicFestDoc(detail))
}

// loadPublicFestSummaries lists the public fests for the home page.
func (s *server) loadPublicFestSummaries(ctx context.Context) ([]view.HostFest, error) {
	if s.eng.DB == nil {
		return nil, nil
	}
	rows, err := s.eng.DB.QueryContext(ctx, `
select id, coalesce(slug, ''), title, coalesce(start_date, ''), coalesce(end_date, '')
from fests
where is_public = 1
order by case when start_date is null or start_date = '' then 1 else 0 end,
         start_date,
         id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []view.HostFest
	for rows.Next() {
		s := view.HostFest{IsPublic: true}
		if err := rows.Scan(&s.ID, &s.Slug, &s.Title, &s.StartDate, &s.EndDate); err != nil {
			return nil, err
		}
		s.Dates = util.HumanizeFestDates(s.StartDate, s.EndDate, time.Now().Year())
		out = append(out, s)
	}
	return out, rows.Err()
}

// loadPublicFestDetail is a fest's public page, and whether the fest is
// public.
func (s *server) loadPublicFestDetail(ctx context.Context, id int64) (hostpages.PublicFestDetail, bool, error) {
	if s.eng.DB == nil {
		return hostpages.PublicFestDetail{}, false, sql.ErrNoRows
	}
	var (
		slug        string
		title       string
		description string
		startDate   sql.NullString
		endDate     sql.NullString
		isPublic    int
	)
	if err := s.eng.DB.QueryRowContext(ctx, `
select coalesce(slug, ''), title, description, start_date, end_date, is_public
from fests where id = ?`, id).Scan(&slug, &title, &description, &startDate, &endDate, &isPublic); err != nil {
		return hostpages.PublicFestDetail{}, false, err
	}
	gameRows, err := hostpages.LoadFestGames(ctx, s.eng.DB, id)
	if err != nil {
		return hostpages.PublicFestDetail{}, false, err
	}
	festRef := view.Ref(slug, id)
	venues, err := multifest.List(ctx, s.eng.DB, id)
	if err != nil {
		return hostpages.PublicFestDetail{}, false, err
	}
	publicGames := make([]hostpages.PublicFestGame, len(gameRows))
	for i, g := range gameRows {
		// A game keeps a sheet per venue, and so is merged (svodnaya), only in a fest
		// that has venues: in any other it is played at the one venue.
		_, sheets := games.As[games.VenueSheets](g.Type)
		sheets = sheets && len(venues) > 0
		publicGames[i] = hostpages.PublicFestGame{
			ID:               g.ID,
			Slug:             g.Slug,
			Code:             g.Code,
			Title:            g.Title,
			Type:             games.Label(g.Type),
			URL:              fmt.Sprintf("/fest/%s/game/%s/", festRef, g.Ref()),
			MultiFestVenueID: g.MultiFestVenueID,
			VenueSheets:      sheets,
		}
	}
	festGames, venueGames := hostpages.SplitByVenue(publicGames, venues)
	detail := hostpages.PublicFestDetail{
		Ref:         festRef,
		Title:       title,
		Dates:       util.FormatFestDates(startDate.String, endDate.String),
		Description: markdown.Render(description),
		Games:       festGames,
		Venues:      venueGames,
	}
	if err := s.eng.DB.QueryRowContext(ctx, `select exists(select 1 from rooms where fest_id = ?)`, id).Scan(&detail.BoutVenues); err != nil {
		return hostpages.PublicFestDetail{}, false, err
	}
	return detail, isPublic == 1, nil
}
