package qyserver

import (
	"net/http"
	"strconv"

	"qy/qy/storage/store"
	"qy/qy/web/route"
	"qy/qy/web/ui"
)

// handleFactcheckReport is every question's factcheck on one page, so the
// admins can read them all before they publish the factcheck to the jury.
func (s *server) handleFactcheckReport(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	qs, err := store.Questions(r.Context(), s.db, c.Year, "factcheck != '' and merged_into is null")
	if err != nil {
		return err
	}
	body := []ui.Item{hint(str.Admin.Factchecks.Lead())}
	if len(qs) == 0 {
		body = append(body, ui.Empty(text(str.Admin.Factchecks.Empty())))
	} else {
		body = append(body, answersToggle())
	}
	for _, q := range qs {
		body = append(body, ui.Card(ui.DirCol, ui.SpaceSM,
			ui.Richtext(ui.Raw(questionHTML(juryCard(q).withoutFactcheck()))),
			subhead(str.Question.Factcheck()),
			ui.Richtext(ui.Raw(rich(q.Factcheck))),
			ui.Row(ui.Button(ui.Href(questionHref(q.ID)), ui.Ghost, ui.Small(), ui.IconPencil, text(str.Admin.Factchecks.Edit())))))
	}
	base, y := contestHref(c.Year), strconv.Itoa(c.Year)
	return s.ok(w, r, view{
		title: str.Admin.Factchecks.Title(),
		trail: adminTrail(crumb{base, str.Admin.Contests.Row(y)}, crumb{"", str.Admin.Factchecks.Title()}),
		body:  []ui.Item{ui.Section(body...)},
	})
}
