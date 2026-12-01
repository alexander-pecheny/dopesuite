package hostpages

import (
	"html/template"
	"net/http"
	"sort"
	"time"

	"dope/dope/domain/multifest"
	"dope/dope/domain/view"
	"dope/dope/platform/util"

	"dope/dope/web/pages"
	ui "dope/dope/web/ui"
	dopestrings "dope/i18nstrings"
)

// The home page at / and a fest's public page at /fest/{ref}: builder pages
// whose header, fest buckets and game list come from the same primitives as
// every other page.

// FestGroup is one collapsible date bucket of fests on the home page.
type FestGroup struct {
	// Bucket is the util.Fest* date bucket the group holds.
	Bucket int
	Title  string
	Fests  []view.HostFest
}

// GroupFests partitions fests into the date buckets relative to today
// ("YYYY-MM-DD"), in util.FestBuckets order, sorts each bucket by start date
// descending (then title ascending), and drops empty buckets.
func GroupFests(fests []view.HostFest, today string) []FestGroup {
	s := dopestrings.Default
	byBucket := map[int][]view.HostFest{}
	for _, f := range fests {
		b := util.ClassifyFestDate(f.StartDate, f.EndDate, today)
		byBucket[b] = append(byBucket[b], f)
	}
	titles := map[int]string{
		util.FestCurrent: s.Host.Pages.GroupCurrent(), util.FestFuture: s.Host.Pages.GroupFuture(),
		util.FestPast: s.Host.Pages.GroupPast(), util.FestUndated: s.Host.Pages.GroupUndated(),
	}
	var groups []FestGroup
	for _, b := range util.FestBuckets {
		if len(byBucket[b]) > 0 {
			sortFests(byBucket[b])
			groups = append(groups, FestGroup{Bucket: b, Title: titles[b], Fests: byBucket[b]})
		}
	}
	return groups
}

func sortFests(fests []view.HostFest) {
	sort.SliceStable(fests, func(i, j int) bool {
		if fests[i].StartDate != fests[j].StartDate {
			return fests[i].StartDate > fests[j].StartDate // descending
		}
		return fests[i].Title < fests[j].Title
	})
}

// PublicFestDetail is one fest's own page.
type PublicFestDetail struct {
	Ref   string
	Title string
	Dates string
	// Description is markdown already rendered to HTML by the server, so it
	// goes through ui.Raw rather than being escaped as text.
	Description template.HTML
	Games       []PublicFestGame
	Venues      []PublicVenue
	// BoutVenues links the fest's venues page.
	BoutVenues bool
	// Preview says an organizer is looking at the page as a viewer
	// (?viewer=1): the bar takes them back to hosting.
	Preview bool
}

// MyFests is a signed-in visitor's own fests, which the home page lists
// first in each date bucket, each marked as theirs, with the form that makes
// a new one.
type MyFests struct {
	Groups []FestGroup
	// IDs are the fests listed, which the public list leaves out.
	IDs   map[int64]bool
	Error string
}

// LoadMyFests is the visitor's own fests, nil for a visitor without a
// session. errMsg is a refused fest creation, shown above the form.
func (s *Server) LoadMyFests(r *http.Request, errMsg string) (*MyFests, error) {
	user, ok := s.h.Engine().LookupSession(r)
	if !ok {
		return nil, nil
	}
	fests, err := s.loadHostFests(r.Context(), user)
	if err != nil {
		return nil, err
	}
	ids := make(map[int64]bool, len(fests))
	for _, f := range fests {
		ids[f.ID] = true
	}
	return &MyFests{Groups: GroupFests(fests, time.Now().Format("2006-01-02")), IDs: ids, Error: errMsg}, nil
}

// IndexDoc builds the home page at /: the fests in date buckets (future,
// current, past, undated), the signed-in visitor's own first in each, marked
// as theirs, then the public ones they do not run; and above them the form
// that makes a fest. It is home, so its 🏠 crumb is the page you are on
// rather than a link out.
func IndexDoc(groups []FestGroup, mine *MyFests) *ui.Doc {
	s := dopestrings.Default
	page := []ui.Item{ui.Title(s.Host.Pages.PublicIndexTitle()), ui.PagePublic, ui.Classicscripts("dist/pageforms.js")}
	page = append(page, ui.Publictopbar(ui.Crumbs(
		ui.Crumb(ui.Home(), ui.IconHouse, ui.Label(s.Pages.Crumbs.Home())),
		ui.Crumb(ui.Text(s.Host.Pages.PublicIndexCrumb())),
	)))
	titles := map[int]string{}
	rows := map[int][]ui.Item{}
	if mine != nil {
		page = append(page, createFestItems(mine)...)
		for _, g := range mine.Groups {
			titles[g.Bucket] = g.Title
			for _, f := range g.Fests {
				rows[g.Bucket] = append(rows[g.Bucket], myFestRow(f))
			}
		}
	}
	for _, g := range groups {
		titles[g.Bucket] = g.Title
		for _, f := range g.Fests {
			if mine != nil && mine.IDs[f.ID] {
				continue
			}
			row := []ui.Item{ui.Href("/fest/" + f.Ref()), ui.Listtitle(ui.Text(f.Title))}
			if f.Dates != "" {
				row = append(row, ui.Muted(ui.Text(f.Dates)))
			}
			rows[g.Bucket] = append(rows[g.Bucket], ui.Listrow(row...))
		}
	}
	shown := 0
	for _, b := range util.FestBuckets {
		if len(rows[b]) > 0 {
			page = append(page, ui.Festgroup(ui.Open(), ui.Title(titles[b]), ui.List(rows[b]...)))
			shown++
		}
	}
	if shown == 0 && mine == nil {
		page = append(page, ui.Empty(ui.Text(s.Host.Pages.PublicIndexEmpty())))
	}
	return &ui.Doc{Nodes: []ui.Node{ui.Page(page...)}}
}

// myFestRow is one of the visitor's own fests, marked as theirs.
func myFestRow(f view.HostFest) ui.Item {
	s := dopestrings.Default
	title := f.Title
	if !f.IsPublic {
		title = s.Host.Pages.FestRowUnlisted(f.Title)
	}
	row := []ui.Item{ui.Href("/fest/" + f.Ref()), ui.Listtitle(ui.Text(title)),
		ui.Rowmark(ui.IconSettings, ui.Label(s.Host.Pages.MineMark()))}
	if f.Dates != "" {
		row = append(row, ui.Muted(ui.Text(f.Dates)))
	}
	return ui.Listrow(row...)
}

// createFestItems is a refused creation's error and the form that makes a
// fest.
func createFestItems(mine *MyFests) []ui.Item {
	s := dopestrings.Default
	var out []ui.Item
	if mine.Error != "" {
		out = append(out, ui.Empty(ui.Text(mine.Error)))
	}
	out = append(out, ui.Section(ui.Details(
		ui.Summary(ui.Btn(), ui.Text(s.Host.Pages.CreateFestSummary())),
		ui.Form(ui.DirCol, ui.Method("post"), ui.Action("/fest"), ui.Autocomplete("off"),
			ui.Field(ui.Label(s.Host.Pages.TitleLabel()), ui.Textfield(ui.Name("title"), ui.Required())),
			ui.Field(ui.Label(s.Host.Pages.DescriptionLabel()), ui.Editor(ui.Name("description"), ui.Rows("4"))),
			ui.Field(ui.Label(s.Host.Pages.StartDateLabel()), ui.Textfield(ui.Name("start_date"), ui.Placeholder("2026-05-15"))),
			ui.Field(ui.Label(s.Host.Pages.EndDateLabel()), ui.Textfield(ui.Name("end_date"), ui.Placeholder("2026-05-17"))),
			ui.Field(ui.Label(s.Host.Pages.RatingIdLabel()), ui.Textfield(ui.Name("rating_id"), ui.Inputmode("numeric"))),
			kindField(multifest.Regular, nil),
			ui.Checkbox(ui.Name("is_public"), ui.Value("1"), ui.Text(s.Host.Pages.PublicLabel())),
			ui.Row(ui.Button(ui.Submit(), ui.Text(s.Host.Pages.CreateSubmit()))),
		),
	)))
	return out
}

// PublicFestDoc builds a fest's public page: its dates, its description and its
// games. The trail is 🏠 / {fest}.
func PublicFestDoc(d PublicFestDetail) *ui.Doc {
	s := dopestrings.Default
	page := []ui.Item{ui.Title(d.Title), ui.PagePublic}
	bar := []ui.Item{pages.Trail([]ui.Item{pages.HomeCrumb()}, d.Title)}
	if d.Preview {
		bar = append(bar, ui.Switchhref("/fest/"+d.Ref), ui.Switchlabel(s.Screen.ViewSwitch.Back()), ui.IconPencil)
	}
	page = append(page, ui.Publictopbar(bar...))

	if d.Dates != "" {
		page = append(page, ui.Note(ui.Text(d.Dates)))
	}
	if d.Description != "" {
		page = append(page, ui.Richtext(ui.Raw(string(d.Description))))
	}
	if len(d.Games) == 0 && len(d.Venues) == 0 {
		page = append(page, ui.Empty(ui.Text(s.Host.Pages.FestGamesEmpty())))
		return &ui.Doc{Nodes: []ui.Node{ui.Page(page...)}}
	}
	if len(d.Games) > 0 {
		rows := make([]ui.Item, 0, len(d.Games))
		for _, g := range d.Games {
			title := g.Title
			if g.VenueSheets {
				title = s.Host.Pages.MergedGame(g.Title)
			}
			row := []ui.Item{ui.Href(g.URL), ui.Listtitle(ui.Text(title))}
			if g.Slug != "" {
				row = append(row, ui.Muted(ui.Text(g.Slug)))
			}
			rows = append(rows, ui.Listrow(row...))
		}
		games := []ui.Item{ui.Subhead(ui.Text(s.Host.Pages.GamesSubhead())), ui.List(rows...)}
		if d.BoutVenues {
			games = append(games, FestVenuesLink(d.Ref))
		}
		page = append(page, ui.Section(games...))
	}
	if len(d.Venues) > 0 {
		page = append(page, publicVenuesSection(d.Venues))
	}
	return &ui.Doc{Nodes: []ui.Node{ui.Page(page...)}}
}

// publicVenuesSection is each venue's name with its games as buttons under it.
func publicVenuesSection(venues []PublicVenue) *ui.Element {
	sect := []ui.Item{ui.Subhead(ui.Text(dopestrings.Default.Host.Pages.VenuesSubhead()))}
	for _, v := range venues {
		buttons := []ui.Item{ui.SpaceSM, ui.Wrap()}
		for _, g := range v.Games {
			buttons = append(buttons, ui.Button(ui.Href(g.URL), ui.Text(venueGameLabel(g, v.Title))))
		}
		sect = append(sect, ui.Col(ui.SpaceXS, ui.Strong(ui.Text(v.Title)), ui.Row(buttons...)))
	}
	return ui.Section(sect...)
}

// venueGameLabel names a game on its venue's row: by its format, unless its
// title says more than the format and the venue.
func venueGameLabel(g PublicFestGame, venue string) string {
	if g.Title == "" || g.Title == venue {
		return g.Type
	}
	return g.Title
}
