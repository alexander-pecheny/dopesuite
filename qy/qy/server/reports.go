package qyserver

import (
	"cmp"
	"context"
	"database/sql"
	"net/http"
	"slices"
	"strconv"

	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"

	"qy/qy/domain/contest"
	"qy/qy/domain/tally"
	"qy/qy/storage/store"
	"qy/qy/web/route"
	"qy/qy/web/ui"
)

// What only the admins see: the first-stage counts with the shortlist they
// make, and the final count. Each page also holds the step that makes its
// result public.

func whyName(p tally.Pick) string {
	switch {
	case p.Why == tally.ByExpert && p.Tiebreak:
		return str.Admin.Stage1.ByExpertTiebreak()
	case p.Why == tally.ByPeople && p.Tiebreak:
		return str.Admin.Stage1.ByPeopleTiebreak()
	case p.Why == tally.ByExpert:
		return str.Admin.Stage1.ByExpert()
	case p.Why == tally.ByPeople:
		return str.Admin.Stage1.ByPeople()
	case p.Why == tally.ByPin:
		return str.Admin.Stage1.ByPin()
	}
	return ""
}

func (s *server) handleStage1Report(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	cands, o, err := shortlistNow(ctx, s.db, c)
	if err != nil {
		return err
	}
	experts, err := expertUserIDs(ctx, s.db, c.Year)
	if err != nil {
		return err
	}
	peopleJury, err := jurorUserIDs(ctx, s.db, c.Year, store.People)
	if err != nil {
		return err
	}
	juries := map[string]int{tally.ByExpert: len(experts), tally.ByPeople: len(peopleJury)}
	people, err := s.people(ctx)
	if err != nil {
		return err
	}
	noms, err := nominators(ctx, s.db, c.Year, people)
	if err != nil {
		return err
	}
	why, group := map[int64]string{}, map[int64]int{}
	for _, t := range o.Ties {
		for _, id := range t.IDs {
			why[id], group[id] = str.Admin.Stage1.TiedExpert(), groupExpertTie
			if t.Why == tally.ByPeople {
				why[id], group[id] = str.Admin.Stage1.TiedPeople(), groupPeopleTie
			}
			if t.Undefined {
				why[id] = str.Admin.Stage1.Undefined()
			}
		}
	}
	for _, p := range o.Picks {
		why[p.ID], group[p.ID] = whyName(p), pickGroup[p.Why]
	}
	sortBy := r.URL.Query().Get("sort")
	sortStage1(cands, sortBy, group)
	rows := []ui.Item{ui.Scroll(), ui.Trow(ui.Hcell(text(str.Admin.Questions.Number())), ui.Hcell(text(str.Admin.Questions.Answer())),
		sortHead(str.Admin.Stage1.Expert(), sortExpert, sortBy), sortHead(str.Admin.Stage1.People(), sortPeople, sortBy),
		sortHead(str.Admin.Stage1.Total(), sortTotal, sortBy),
		ui.Hcell(text(str.Admin.Stage1.Shortlist())), ui.Hcell(text(str.Admin.Stage1.Author())), ui.Hcell(text(str.Admin.Stage1.NominatedBy())))}
	for _, cd := range cands {
		note := why[cd.ID]
		if cd.AuthorDeclined {
			note = str.Admin.Question.AuthorDeclined()
		} else if cd.Pin == "remove" {
			note = str.Admin.Question.PinRemove()
		}
		// Only a question that may make the shortlist needs its author asked,
		// and each one asks the rating site about its tournament.
		var nominatedBy ui.Item = ui.Cell()
		if why[cd.ID] != "" {
			nominatedBy = s.nominatorCell(ctx, cd.Question, noms[cd.ID])
		}
		rows = append(rows, ui.Trow(
			ui.Cell(ui.Button(ui.Href(questionHref(cd.ID)), ui.Ghost, ui.Small(), text(qyLabel(cd.QY)))),
			ui.Cell(text(clip(cd.Orig.Answer, answerPreview))),
			likesCell(cd, store.Expert, cd.expert), likesCell(cd, store.People, cd.people), ui.Cell(text(cd.total().String())),
			ui.Cell(text(note)), authorCell(cd.Question, people), nominatedBy))
	}
	base := contestHref(c.Year)
	factcheck := []ui.Item{subhead(str.Admin.Stage1.FactcheckTitle())}
	switch {
	case c.FactcheckPublishedAt == "" && !o.Settled():
		factcheck = append(factcheck, hint(str.Admin.Stage1.FactcheckHint()), hint(str.Admin.Stage1.FactcheckUnsettled()))
	case c.FactcheckPublishedAt == "":
		factcheck = append(factcheck, hint(str.Admin.Stage1.FactcheckHint()),
			ui.Form(ui.Method("post"), ui.Action(base+"/factcheck/publish"), ui.Data("confirm", str.Admin.Stage1.FactcheckConfirm()),
				ui.Button(ui.Submit(), ui.Primary, text(str.Admin.Stage1.FactcheckPublish()))))
	default:
		factcheck = append(factcheck, hint(str.Admin.Stage1.FactcheckPublished(sinceStamp(c.FactcheckPublishedAt))),
			ui.Form(ui.Method("post"), ui.Action(base+"/factcheck/unpublish"), ui.Data("confirm", str.Admin.Stage1.FactcheckUnpublishConfirm()),
				ui.Button(ui.Submit(), ui.Ghost, text(str.Admin.Stage1.FactcheckUnpublish()))))
	}
	step := []ui.Item{subhead(str.Admin.Stage1.FreezeTitle())}
	switch {
	case c.ShortlistFrozenAt == "" && !o.Settled():
		step = append(step, hint(str.Admin.Stage1.Unsettled()))
	case c.ShortlistFrozenAt == "":
		step = append(step, hint(str.Admin.Stage1.FreezeHint(len(o.Picks))),
			ui.Form(ui.Method("post"), ui.Action(base+"/freeze"), ui.Data("confirm", str.Admin.Stage1.FreezeConfirm()),
				ui.Button(ui.Submit(), ui.Primary, ui.IconLock, text(str.Admin.Stage1.Freeze()))))
	default:
		step = append(step, hint(str.Admin.Stage1.Frozen(sinceStamp(c.ShortlistFrozenAt))),
			ui.Form(ui.Method("post"), ui.Action(base+"/unfreeze"), ui.Data("confirm", str.Admin.Stage1.UnfreezeConfirm()),
				ui.Button(ui.Submit(), ui.Ghost, text(str.Admin.Stage1.Unfreeze()))))
	}
	y := strconv.Itoa(c.Year)
	body := []ui.Item{ui.Section(hint(str.Admin.Stage1.Lead(tally.FavouritePoints, c.ExpertCutoff, c.PeopleCutoff)))}
	if c.ShortlistFrozenAt == "" {
		for _, t := range o.Ties {
			body = append(body, tieSection(c, o, t, cands, juries[t.Why]))
		}
	}
	return s.ok(w, r, view{
		title: str.Admin.Contest.Stage1(),
		trail: adminTrail(crumb{base, str.Admin.Contests.Row(y)}, crumb{"", str.Admin.Contest.Stage1()}),
		body:  append(body, ui.Section(factcheck...), ui.Section(step...), ui.Section(ui.Data("wide", ""), ui.Table(rows...))),
	})
}

// likesCell is a jury's points for a question, with a button that shows which
// juror gave how many.
func likesCell(cd candidate, kind string, l likes) ui.Item {
	if len(l) == 0 {
		return ui.Cell(text(l.String()))
	}
	who := []ui.Item{ui.SpaceSM}
	for _, k := range l {
		name := k.juror
		if k.anonymous {
			name = str.Admin.Stage1.AnonymousJuror(name)
		}
		who = append(who, ui.Row(ui.SpaceMD, ui.JustifyBetween, ui.Paragraph(text(name)), ui.Strong(text(strconv.Itoa(k.points)))))
	}
	return ui.Cell(ui.Row(ui.SpaceXS, ui.AlignCenter, ui.Paragraph(text(l.String())),
		ui.Reveal(ui.ID("likes-"+kind+"-"+idstr.Format(cd.ID)), ui.Label(str.Admin.Stage1.WhoLiked()), ui.Col(who...))))
}

// The report's default order: the expert jury's sure picks, its tie, the
// people's sure picks, their tie, the questions pinned by hand, then the rest.
const (
	groupExpert = iota
	groupExpertTie
	groupPeople
	groupPeopleTie
	groupPin
	groupRest
)

var pickGroup = map[string]int{tally.ByExpert: groupExpert, tally.ByPeople: groupPeople, tally.ByPin: groupPin}

// The columns the report sorts by, each from the most points down.
const (
	sortExpert = "expert"
	sortPeople = "people"
	sortTotal  = "total"
)

var sortKeys = map[string]func(candidate) int{
	sortExpert: func(c candidate) int { return c.expert.points() },
	sortPeople: func(c candidate) int { return c.people.points() },
	sortTotal:  func(c candidate) int { return c.total().points() },
}

// sortStage1 orders the report by the column sortBy names, or else in its
// groups: each group by the jury that decides it, the rest by the total.
func sortStage1(cands []candidate, sortBy string, group map[int64]int) {
	by, ok := sortKeys[sortBy]
	gr := func(c candidate) int {
		if g, in := group[c.ID]; in {
			return g
		}
		return groupRest
	}
	slices.SortStableFunc(cands, func(a, b candidate) int {
		if ok {
			return cmp.Or(cmp.Compare(by(b), by(a)), cmp.Compare(b.total().points(), a.total().points()), cmp.Compare(a.QY, b.QY))
		}
		ga, gb := gr(a), gr(b)
		key := sortKeys[sortTotal]
		switch {
		case ga <= groupExpertTie:
			key = sortKeys[sortExpert]
		case ga <= groupPeopleTie:
			key = sortKeys[sortPeople]
		}
		return cmp.Or(cmp.Compare(ga, gb), cmp.Compare(key(b), key(a)), cmp.Compare(b.total().points(), a.total().points()), cmp.Compare(a.QY, b.QY))
	})
}

// sortHead is a column's head that sorts the report by it; clicked again, it
// puts the report back in its groups.
func sortHead(label, key, sortBy string) ui.Item {
	href := "?sort=" + key
	if key == sortBy {
		href, label = "?", label+" ↓"
	}
	return ui.Hcell(ui.Button(ui.Href(href), ui.Ghost, ui.Small(), text(label)))
}

// tieSection is one tie of the shortlist on the admins' report: what is tied,
// how many of its jury's ballots the round has, its count so far, and for the
// expert jury's tie the switch that closes its round.
func tieSection(c contest.Contest, o tally.Outcome, t tally.Tie, cands []candidate, jurors int) ui.Item {
	lead := str.Admin.Stage1.TieExpert(t.Places, len(t.IDs), t.Points)
	ballots := str.Admin.Final.Ballots(strconv.Itoa(t.Ballots), jurors)
	if t.Why == tally.ByPeople {
		lead = str.Admin.Stage1.TiePeople(t.Places, len(t.IDs), t.Points)
		ballots = str.Admin.Stage1.PeopleBallots(strconv.Itoa(t.Ballots), jurors)
	}
	status := str.Admin.Stage1.TieOpen()
	switch {
	case t.Settled && t.Why == tally.ByExpert && c.ExpertRoundClosedAt != "":
		status = str.Admin.Stage1.TieDecided()
	case t.Settled:
		status = str.Admin.Stage1.TieSettled()
	}
	items := []ui.Item{subhead(str.Vote.Tiebreak.Title()), hint(lead), hint(ballots), hint(status)}
	switch {
	case t.Why == tally.ByPeople && expertRoundOpen(c, o):
		items = []ui.Item{subhead(str.Vote.Tiebreak.Title()), hint(lead), hint(str.Admin.Stage1.PeopleWaiting())}
	case t.Why == tally.ByExpert && c.FactcheckPublishedAt == "":
		items = append(items, expertRoundSwitch(c, t))
	}
	if t.Undefined {
		items = []ui.Item{subhead(str.Admin.Stage1.UndefinedTitle()), hint(lead), hint(str.Admin.Stage1.UndefinedHint())}
		if len(t.IDs) == 0 {
			items[1] = hint(str.Admin.Stage1.UndefinedShort(t.Places))
		}
	}
	if len(t.IDs) == 0 {
		return ui.Section(items...)
	}
	byID := map[int64]candidate{}
	for _, cd := range cands {
		byID[cd.ID] = cd
	}
	question := func(id int64) []ui.Item {
		cd := byID[id]
		return []ui.Item{ui.Cell(ui.Button(ui.Href(questionHref(cd.ID)), ui.Ghost, ui.Small(), text(qyLabel(cd.QY)))),
			ui.Cell(text(clip(cd.Orig.Answer, answerPreview)))}
	}
	// Before the first full ballot there is no count, only the tied questions.
	rows := []ui.Item{ui.Scroll(), headRow(str.Admin.Questions.Number(), str.Admin.Questions.Answer())}
	for _, id := range t.IDs {
		rows = append(rows, ui.Trow(question(id)...))
	}
	if len(t.Rows) > 0 {
		rows = []ui.Item{ui.Scroll(), headRow(str.Admin.Questions.Number(), str.Admin.Questions.Answer(),
			str.Admin.Final.JuryPlace(), str.Admin.Final.RankSum(), str.Admin.Final.Points())}
	}
	for _, row := range t.Rows {
		rows = append(rows, ui.Trow(append(question(row.ID),
			ui.Cell(text(placesText(row.Place))), ui.Cell(text(rankSumText(row.RankSum))), ui.Cell(text(strconv.Itoa(row.Points))))...))
	}
	return ui.Section(append(append([]ui.Item{ui.Data("wide", "")}, items...), ui.Table(rows...))...)
}

func (s *server) setFactcheckPublished(w http.ResponseWriter, r *http.Request, on bool) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	var at any
	if on {
		at = s.stamp()
	}
	err = s.withWriteTx(r.Context(), "factcheck", func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `delete from factcheck_set where year = ?`, c.Year); err != nil {
			return err
		}
		if on {
			if err := closeRound(ctx, tx, c); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, `update contests set factcheck_published_at = ? where year = ?`, at, c.Year)
		return err
	})
	if err != nil {
		return err
	}
	return seeOther(w, r, contestHref(c.Year)+"/stage1")
}

// expertRoundSwitch closes the expert jury's round once its tie is settled,
// and opens it again.
func expertRoundSwitch(c contest.Contest, t tally.Tie) ui.Item {
	base := contestHref(c.Year) + "/expert-round"
	switch {
	case c.ExpertRoundClosedAt != "":
		return ui.Col(ui.SpaceSM, hint(str.Admin.Stage1.ExpertRoundClosed(sinceStamp(c.ExpertRoundClosedAt))),
			ui.Form(ui.Method("post"), ui.Action(base+"/reopen"), ui.Data("confirm", str.Admin.Stage1.ExpertRoundReopenConfirm()),
				ui.Button(ui.Submit(), ui.Ghost, text(str.Admin.Stage1.ExpertRoundReopen()))))
	case t.Settled:
		return ui.Form(ui.Method("post"), ui.Action(base+"/close"), ui.Data("confirm", str.Admin.Stage1.ExpertRoundCloseConfirm()),
			ui.Button(ui.Submit(), ui.Primary, text(str.Admin.Stage1.ExpertRoundClose())))
	}
	return hint(str.Admin.Stage1.ExpertRoundUnsettled())
}

func (s *server) setExpertRoundClosed(w http.ResponseWriter, r *http.Request, on bool) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	var at any
	if on {
		at = s.stamp()
	}
	err = s.withWriteTx(r.Context(), "expert-round", func(ctx context.Context, tx *sql.Tx) error {
		if c.FactcheckPublishedAt != "" {
			return userError(str.Vote.Tiebreak.Closed())
		}
		_, o, err := shortlistNow(ctx, tx, c)
		if err != nil {
			return err
		}
		if t := tieAt(o, tally.ByExpert); on && (t == nil || !t.Settled) {
			return userError(str.Admin.Stage1.ExpertRoundUnsettled())
		}
		_, err = tx.ExecContext(ctx, `update contests set expert_round_closed_at = ? where year = ?`, at, c.Year)
		return err
	})
	if err != nil {
		return err
	}
	return seeOther(w, r, contestHref(c.Year)+"/stage1")
}

func (s *server) handleExpertRoundClose(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setExpertRoundClosed(w, r, true)
}

func (s *server) handleExpertRoundReopen(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setExpertRoundClosed(w, r, false)
}

func (s *server) handleFactcheckPublish(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setFactcheckPublished(w, r, true)
}

func (s *server) handleFactcheckUnpublish(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setFactcheckPublished(w, r, false)
}

func (s *server) handleFreeze(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	err = s.withWriteTx(r.Context(), "freeze", func(ctx context.Context, tx *sql.Tx) error {
		_, o, err := shortlistNow(ctx, tx, c)
		if err != nil {
			return err
		}
		if !o.Settled() {
			return userError(str.Admin.Stage1.Unsettled())
		}
		if _, err := tx.ExecContext(ctx, `delete from shortlist where year = ?`, c.Year); err != nil {
			return err
		}
		for _, p := range o.Picks {
			if _, err := tx.ExecContext(ctx, `insert into shortlist(year, question_id) values(?, ?)`, c.Year, p.ID); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `update contests set shortlist_frozen_at = ? where year = ?`, s.stamp(), c.Year)
		return err
	})
	if err != nil {
		return err
	}
	return seeOther(w, r, contestHref(c.Year)+"/stage1")
}

func (s *server) handleUnfreeze(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	if c.ResultsPublishedAt != "" {
		return userError(str.Admin.Stage1.UnfreezePublished())
	}
	err = s.withWriteTx(r.Context(), "unfreeze", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `update contests set shortlist_frozen_at = null where year = ?`, c.Year)
		return err
	})
	if err != nil {
		return err
	}
	return seeOther(w, r, contestHref(c.Year)+"/stage1")
}

func (s *server) handleFinalReport(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	t, err := s.countFinal(r.Context(), c)
	if err != nil {
		return err
	}
	rows := []ui.Item{ui.Scroll(), headRow(str.Admin.Questions.Number(), str.Admin.Questions.Answer(),
		str.Admin.Final.JuryPlace(), str.Admin.Final.RankSum(), str.Admin.Final.Points(),
		str.Admin.Final.PopularPlace(), str.Admin.Final.PopularPoints())}
	for _, res := range t.results {
		q := t.byID[res.ID]
		rows = append(rows, ui.Trow(
			ui.Cell(ui.Button(ui.Href(questionHref(q.ID)), ui.Ghost, ui.Small(), text(qyLabel(q.QY)))),
			ui.Cell(text(clip(q.Orig.Answer, answerPreview))),
			ui.Cell(text(placesText(res.Jury.Place))), ui.Cell(text(rankSumText(res.Jury.RankSum))), ui.Cell(text(strconv.Itoa(res.Jury.Points))),
			ui.Cell(text(placesText(res.Popular.Place))), ui.Cell(text(strconv.Itoa(res.Popular.Points)))))
	}
	base := contestHref(c.Year)
	publish := []ui.Item{subhead(str.Admin.Final.PublishTitle())}
	if c.ResultsPublishedAt == "" {
		publish = append(publish, hint(str.Admin.Final.PublishHint(strconv.Itoa(c.Year))),
			ui.Form(ui.Method("post"), ui.Action(base+"/publish"), ui.Data("confirm", str.Admin.Final.PublishConfirm()),
				ui.Button(ui.Submit(), ui.Primary, text(str.Admin.Final.Publish()))))
	} else {
		publish = append(publish, hint(str.Admin.Final.Published(sinceStamp(c.ResultsPublishedAt))),
			ui.Form(ui.Method("post"), ui.Action(base+"/unpublish"),
				ui.Button(ui.Submit(), ui.Ghost, text(str.Admin.Final.Unpublish()))))
	}
	y := strconv.Itoa(c.Year)
	body := []ui.Item{ui.Section(hint(str.Admin.Final.Ballots(strconv.Itoa(t.complete), t.experts)), hint(str.Admin.Final.Voters(t.voters)))}
	if len(t.results) > 0 {
		body = append(body, ui.Section(ui.Table(rows...)))
	}
	return s.ok(w, r, view{
		title: str.Admin.Contest.Final(),
		trail: adminTrail(crumb{base, str.Admin.Contests.Row(y)}, crumb{"", str.Admin.Contest.Final()}),
		body:  append(body, ui.Section(publish...)),
	})
}

func (s *server) setPublished(w http.ResponseWriter, r *http.Request, on bool) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	if on && c.ShortlistFrozenAt == "" {
		return userError(str.Final.NoShortlist())
	}
	var at any
	if on {
		at = s.stamp()
	}
	err = s.withWriteTx(r.Context(), "publish", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `update contests set results_published_at = ? where year = ?`, at, c.Year)
		return err
	})
	if err != nil {
		return err
	}
	return seeOther(w, r, contestHref(c.Year)+"/final")
}

func (s *server) handlePublish(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setPublished(w, r, true)
}

func (s *server) handleUnpublish(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	return s.setPublished(w, r, false)
}

// ---- the public pages of a year ----

// yearTrail is the trail of a page under /{year}/.
func yearTrail(year int, title string) []crumb {
	y := strconv.Itoa(year)
	return []crumb{{"/" + y + "/", str.Contest.Name(y)}, {"", title}}
}

// intro is a CMS page an admin writes to open a generated page, if there is
// one.
func (s *server) intro(ctx context.Context, path string, vars map[string]string) ([]ui.Item, error) {
	p, err := s.loadPage(ctx, path)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return []ui.Item{ui.Richtext(ui.Raw(renderPage(p, vars)))}, nil
}

// shortlistVisible reports whether a year's shortlist is public: frozen, and
// the final stage reached.
func (s *server) shortlistVisible(c contest.Contest) bool {
	st := c.StageAt(s.now())
	return c.ShortlistFrozenAt != "" && st >= contest.Final
}

func (s *server) serveShortlist(w http.ResponseWriter, r *http.Request, sc route.Scope, c contest.Contest) error {
	ctx := r.Context()
	qs, err := shortlistQuestions(ctx, s.db, c)
	if err != nil {
		return err
	}
	vars, err := s.rulesVars(ctx, c)
	if err != nil {
		return err
	}
	body, err := s.intro(ctx, strconv.Itoa(c.Year)+"/shortlist-intro", vars)
	if err != nil {
		return err
	}
	if c.StageAt(s.now()) == contest.Final {
		body = append(body, ui.Row(ui.SpaceSM, ui.Wrap(),
			ui.Button(ui.Href(yearPath(c.Year, popularPage)), ui.Primary, text(str.Final.Popular.Title())),
			ui.Button(ui.Href(yearPath(c.Year, finalPage)), ui.Ghost, text(str.Final.Jury.Title()))))
	}
	seed := strconv.Itoa(c.Year) + "/shortlist"
	if sc.HasUser {
		seed += "/" + idstr.Format(sc.User.UserID)
	}
	for _, q := range inReaderOrder(qs, seed) {
		body = append(body, ui.Card(ui.Richtext(ui.Raw(questionHTML(juryCard(q))))))
	}
	return s.ok(w, r, view{title: str.Results.Shortlist(), trail: yearTrail(c.Year, str.Results.Shortlist()),
		body: []ui.Item{ui.Section(body...)}})
}

func (s *server) serveResults(w http.ResponseWriter, r *http.Request, c contest.Contest) error {
	ctx := r.Context()
	t, err := s.countFinal(ctx, c)
	if err != nil {
		return err
	}
	vars, err := s.rulesVars(ctx, c)
	if err != nil {
		return err
	}
	body, err := s.intro(ctx, strconv.Itoa(c.Year)+"/results-intro", vars)
	if err != nil {
		return err
	}
	for _, res := range t.results {
		q := t.byID[res.ID]
		c := juryCard(q)
		c.tournament, c.places = q.TournamentTitle, placesLine(res)
		body = append(body, ui.Card(ui.Richtext(ui.Raw(questionHTML(c.withAuthor(q.Orig.Author))))))
	}
	return s.ok(w, r, view{title: str.Results.Title(), trail: yearTrail(c.Year, str.Results.Title()),
		body: []ui.Item{ui.Section(body...)}})
}

func (c card) withAuthor(author string) card {
	c.q.Author = author
	if c.tr != nil {
		tr := *c.tr
		tr.Author = author
		c.tr = &tr
	}
	return c
}
