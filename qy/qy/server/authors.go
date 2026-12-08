package qyserver

import (
	"cmp"
	"context"
	"database/sql"
	"html"
	"strconv"

	"qy/qy/domain/eligibility"
	"qy/qy/domain/question"
	"qy/qy/storage/store"
	"qy/qy/web/ui"
)

// Who wrote a question and who nominated it, for the first-stage report. The
// rules ask the author of a shortlisted question whether they agree to be on
// it, unless the author, an editor or an organiser of the tournament
// nominated it themselves.

// person is a user as the report names them: the names they go by in Telegram
// and on the rating site, and their handle.
type person struct {
	id     int64
	names  []string
	handle string
	rating int64
}

func (p person) name() string {
	for _, n := range p.names {
		if n != "" {
			return n
		}
	}
	return ""
}

// people are every user, each with the name the rating site has for them.
func (s *server) people(ctx context.Context) ([]person, error) {
	rows, err := s.db.QueryContext(ctx, `
select id, coalesce(telegram_name, ''), coalesce(telegram_username, ''), coalesce(rating_id, 0) from users`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []person
	var ids []int64
	for rows.Next() {
		var p person
		var name string
		if err := rows.Scan(&p.id, &name, &p.handle, &p.rating); err != nil {
			return nil, err
		}
		p.names = []string{name}
		if p.rating != 0 {
			ids = append(ids, p.rating)
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	names := s.buff.Players(ctx, ids)
	for i := range out {
		if n := names[out[i].rating]; n != "" {
			out[i].names = append(out[i].names, n)
		}
	}
	return out, nil
}

// nominators are who nominated each of the year's questions, a merged
// question's nominators under the question it went into.
func nominators(ctx context.Context, q store.Querier, year int, people []person) (map[int64][]person, error) {
	byID := make(map[int64]person, len(people))
	for _, p := range people {
		byID[p.id] = p
	}
	type pair struct{ question, user int64 }
	pairs, err := store.Collect(ctx, q, func(r *sql.Rows) (pair, error) {
		var p pair
		return p, r.Scan(&p.question, &p.user)
	}, `
select coalesce(qq.merged_into, n.question_id) canonical, n.user_id from nominations n
join questions qq on qq.id = n.question_id
where n.year = ?
group by canonical, n.user_id order by min(n.created_at)`, year)
	out := map[int64][]person{}
	for _, p := range pairs {
		out[p.question] = append(out[p.question], byID[p.user])
	}
	return out, err
}

// authorCell is the question's author line, with the Telegram handle of
// every user whose name it credits.
func authorCell(q store.Question, people []person) ui.Item {
	line := html.EscapeString(q.Orig.Author)
	for _, p := range people {
		if p.handle != "" && p.credited(q.Orig.Author) {
			line += " " + handleLink(p.handle)
		}
	}
	return ui.Cell(ui.Richtext(ui.Raw("<p>" + line + "</p>")))
}

func (p person) credited(authors string) bool {
	for _, n := range p.names {
		if eligibility.IsAuthor(n, authors) {
			return true
		}
	}
	return false
}

func handleLink(handle string) string {
	h := html.EscapeString(handle)
	return `<a href="https://t.me/` + h + `">@` + h + `</a>`
}

// nominatorCell is who nominated the question and how they stand to it:
// author, editor, organiser, or somebody whose nomination leaves the author
// to be asked. One nominator is enough to say which: the first who agreed
// for the author, or else the first, with how many others there are.
func (s *server) nominatorCell(ctx context.Context, q store.Question, noms []person) ui.Item {
	n := question.Number(q.SourceText)
	if n == 0 {
		n = question.FindLinks(q.Link).Number
	}
	t, checked := s.tournamentPeople(ctx, s.buff, q.TournamentID, q.GQID, n)
	items := []ui.Item{ui.SpaceXS}
	switch {
	case q.TournamentID == 0:
		items = append(items, dangerHint(str.Admin.Stage1.NoTournament()))
	case !checked:
		items = append(items, dangerHint(str.Admin.Stage1.TournamentMissing(strconv.FormatInt(q.TournamentID, 10))))
	}
	if len(noms) == 0 {
		return ui.Cell(ui.Col(items...))
	}
	shown := noms[0]
	role := eligibility.RoleOf(eligibility.Nominator{Names: shown.names, RatingID: shown.rating}, q.Orig.Author, t, checked)
	for _, p := range noms {
		if r := eligibility.RoleOf(eligibility.Nominator{Names: p.names, RatingID: p.rating}, q.Orig.Author, t, checked); r.Agrees() {
			shown, role = p, r
			break
		}
	}
	line := "<strong>" + html.EscapeString(cmp.Or(shown.name(), "@"+shown.handle)) + "</strong>"
	if shown.handle != "" {
		line += " " + handleLink(shown.handle)
	}
	items = append(items, ui.Richtext(ui.Raw("<p>"+line+"</p>")))
	if role == eligibility.RoleOther {
		items = append(items, dangerHint(roleName(role)))
	} else {
		items = append(items, hint(roleName(role)))
	}
	if len(noms) > 1 {
		items = append(items, hint(str.Admin.Stage1.MoreNominators(strconv.Itoa(len(noms)-1))))
	}
	return ui.Cell(ui.Col(items...))
}

func roleName(r eligibility.Role) string {
	switch r {
	case eligibility.RoleAuthor:
		return str.Admin.Stage1.RoleAuthor()
	case eligibility.RoleEditor:
		return str.Admin.Stage1.RoleEditor()
	case eligibility.RoleOrganiser:
		return str.Admin.Stage1.RoleOrganiser()
	case eligibility.RoleUnchecked:
		return str.Admin.Stage1.RoleUnchecked()
	}
	return str.Admin.Stage1.RoleOther()
}
