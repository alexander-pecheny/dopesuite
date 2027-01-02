package qyserver

import (
	"cmp"
	"context"
	"database/sql"
	"html"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"qy/qy/domain/contest"
	"qy/qy/domain/tally"
	"qy/qy/storage/store"
	"qy/qy/web/route"
	"qy/qy/web/ui"
)

// The admins' factcheck page: every question with a draft or a factcheck, the
// worst verdict first and then the nearest to the shortlist, each with the
// model's draft and a form for the factcheck the jury will read.

// verdicts in the order the page puts them, the worst first.
var verdicts = []string{store.VerdictSerious, store.VerdictMinor, store.VerdictOK, ""}

// standing is where a question is on the way to the shortlist.
type standing struct {
	group    int // standShortlist, standTie, standWaiting, standOut
	position int // in the waiting line, the nearer of the two juries' places
	label    string
}

const (
	standShortlist = iota
	standTie
	standWaiting
	standOut
)

func (s *server) handleFactcheckReport(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	qs, err := store.Questions(ctx, s.db, c.Year, "(factcheck_draft != '' or factcheck != '') and merged_into is null")
	if err != nil {
		return err
	}
	stand, err := standings(ctx, s.db, c)
	if err != nil {
		return err
	}
	slices.SortStableFunc(qs, func(a, b store.Question) int {
		sa, sb := standOf(stand, a.ID), standOf(stand, b.ID)
		return cmp.Or(cmp.Compare(slices.Index(verdicts, a.FactcheckVerdict), slices.Index(verdicts, b.FactcheckVerdict)),
			cmp.Compare(sa.group, sb.group), cmp.Compare(sa.position, sb.position))
	})
	filter := r.URL.Query().Get("verdict")
	if !slices.Contains(verdicts, filter) {
		filter = ""
	}
	body := []ui.Item{hint(str.Admin.Factchecks.Lead()), verdictTabs(c, qs, filter, r.URL.Query().Has("verdict"))}
	shown := 0
	for _, q := range qs {
		if r.URL.Query().Has("verdict") && q.FactcheckVerdict != filter {
			continue
		}
		shown++
		body = append(body, factcheckCard(q, standOf(stand, q.ID), r.URL.Query()))
	}
	if shown == 0 {
		body = append(body, ui.Empty(text(str.Admin.Factchecks.Empty())))
	}
	base, y := contestHref(c.Year), strconv.Itoa(c.Year)
	return s.ok(w, r, view{
		title: str.Admin.Factchecks.Title(),
		trail: adminTrail(crumb{base, str.Admin.Contests.Row(y)}, crumb{"", str.Admin.Factchecks.Title()}),
		body:  []ui.Item{ui.Section(append(body, answersToggle())...)},
	})
}

func standOf(stand map[int64]standing, id int64) standing {
	if st, ok := stand[id]; ok {
		return st
	}
	return standing{group: standOut, label: str.Admin.Factchecks.Out()}
}

// verdictTabs pick every verdict or one, each with its count.
func verdictTabs(c contest.Contest, qs []store.Question, current string, picked bool) ui.Item {
	href := contestHref(c.Year) + "/factcheck"
	items := []ui.Item{ui.SpaceXS, ui.Wrap(), ui.Aria("label", str.Admin.Factchecks.Filter())}
	look := func(on bool) ui.Item {
		if on {
			return ui.Primary
		}
		return ui.Ghost
	}
	items = append(items, ui.Button(ui.Href(href), ui.Small(), look(!picked), text(str.Admin.Factchecks.All(strconv.Itoa(len(qs))))))
	for _, v := range verdicts {
		n := 0
		for _, q := range qs {
			if q.FactcheckVerdict == v {
				n++
			}
		}
		if n > 0 {
			items = append(items, ui.Button(ui.Href(href+"?verdict="+v), ui.Small(), look(picked && v == current),
				text(verdictName(v)+" · "+strconv.Itoa(n))))
		}
	}
	return ui.Row(items...)
}

func verdictName(v string) string {
	switch v {
	case store.VerdictSerious:
		return str.Admin.Factchecks.Serious()
	case store.VerdictMinor:
		return str.Admin.Factchecks.Minor()
	case store.VerdictOK:
		return str.Admin.Factchecks.Fine()
	}
	return str.Admin.Factchecks.NoVerdict()
}

func verdictBadge(v string) ui.Item {
	look := map[string]ui.Item{store.VerdictSerious: ui.BadgeNegative, store.VerdictMinor: ui.BadgeEmphasis, store.VerdictOK: ui.BadgePositive}[v]
	if look == nil {
		look = ui.BadgeNeutral
	}
	return ui.Badge(look, text(verdictName(v)))
}

func factcheckCard(q store.Question, st standing, query url.Values) ui.Item {
	head := []ui.Item{ui.SpaceSM, ui.Wrap(), verdictBadge(q.FactcheckVerdict), ui.Badge(ui.BadgeNeutral, text(st.label))}
	items := []ui.Item{ui.DirCol, ui.SpaceSM, ui.Row(head...)}
	if q.FactcheckVerdictWhy != "" {
		items = append(items, ui.Richtext(ui.Raw("<p><strong>"+html.EscapeString(verdictName(q.FactcheckVerdict))+".</strong> "+plain(q.FactcheckVerdictWhy)+"</p>")))
	}
	items = append(items, ui.Richtext(ui.Raw(questionHTML(juryCard(q).withoutFactcheck()))))
	if q.FactcheckDraft != "" {
		draft := []ui.Item{ui.Summary(text(str.Admin.Factchecks.Draft())), ui.Richtext(ui.Raw(rich(q.FactcheckDraft)))}
		if q.FactcheckVerdict != store.VerdictOK {
			draft = append(draft, ui.Open())
		}
		items = append(items, ui.Details(draft...))
	}
	form := ui.Form(ui.Method("post"), ui.Action(questionHref(q.ID)+"/factcheck"), ui.DirCol, ui.SpaceSM,
		ui.Hiddenfield(ui.Name("back"), ui.Value(query.Encode())),
		ui.Field(ui.Label(str.Admin.Question.Factcheck()), ui.Editor(ui.Name("factcheck"), ui.Rows("4"), ui.Text(q.Factcheck))),
		ui.Row(ui.SpaceSM, ui.Wrap(),
			ui.Button(ui.Submit(), ui.Primary, ui.Small(), text(str.Admin.Factchecks.Save())),
			ui.Button(ui.Href(questionHref(q.ID)), ui.Ghost, ui.Small(), ui.IconPencil, text(str.Admin.Factchecks.Edit()))))
	return ui.Card(append(items, form)...)
}

// handleSaveFactcheck saves the jury's factcheck from the factcheck page and
// goes back to the question there.
func (s *server) handleSaveFactcheck(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	if err := parseForm(w, r); err != nil {
		return err
	}
	q, _, err := s.pathQuestion(r)
	if err != nil {
		return err
	}
	text := strings.TrimSpace(strings.ReplaceAll(r.FormValue("factcheck"), "\r\n", "\n"))
	if err := s.withWriteTx(r.Context(), "save-factcheck", func(ctx context.Context, tx *sql.Tx) error {
		return store.SetFactcheck(ctx, tx, q.ID, text, s.stamp())
	}); err != nil {
		return err
	}
	back := contestHref(int(q.Year)) + "/factcheck"
	if v, err := url.ParseQuery(r.FormValue("back")); err == nil && v.Has("verdict") {
		back += "?" + url.Values{"verdict": {v.Get("verdict")}}.Encode()
	}
	return seeOther(w, r, back+"#"+qyLabel(q.QY))
}

// standings places each candidate: on the shortlist as it stands, in a
// tie-break round, or in each jury's waiting line by its points.
func standings(ctx context.Context, q store.Querier, c contest.Contest) (map[int64]standing, error) {
	cands, o, err := shortlistNow(ctx, q, c)
	if err != nil {
		return nil, err
	}
	out := map[int64]standing{}
	for _, p := range o.Picks {
		out[p.ID] = standing{group: standShortlist, label: str.Admin.Factchecks.Shortlist()}
	}
	for _, t := range o.Ties {
		label := str.Admin.Factchecks.TieExpert()
		if t.Why == tally.ByPeople {
			label = str.Admin.Factchecks.TiePeople()
		}
		for _, id := range t.IDs {
			if _, ok := out[id]; !ok {
				out[id] = standing{group: standTie, label: label}
			}
		}
	}
	var waiting []candidate
	for _, cd := range cands {
		if _, ok := out[cd.ID]; !ok && !cd.AuthorDeclined && cd.Pin != "remove" {
			waiting = append(waiting, cd)
		}
	}
	place := func(cd candidate, points func(candidate) int) int {
		n := 1
		for _, o := range waiting {
			if points(o) > points(cd) {
				n++
			}
		}
		return n
	}
	expert := func(cd candidate) int { return cd.expert.points() }
	people := func(cd candidate) int { return cd.people.points() }
	for _, cd := range waiting {
		e, p := place(cd, expert), place(cd, people)
		out[cd.ID] = standing{group: standWaiting, position: min(e, p), label: str.Admin.Factchecks.Waiting(strconv.Itoa(e), strconv.Itoa(p))}
	}
	return out, nil
}
