package qyserver

import (
	"context"
	"database/sql"
	"html"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"qy/qy/domain/contest"
	"qy/qy/storage/store"
	"qy/qy/web/route"
	"qy/qy/web/ui"
)

// ---- how each juror voted ----

// The admins' page of every juror's votes, the expert jury and the people's
// alike: in the first stage the questions they liked and their favourite,
// in the final the marks they gave. A juror who has not logged in yet is
// there with nothing.

// jurorVotes is one juror and what they gave.
type jurorVotes struct {
	name, kind string
	liked      []store.Question // in QY order
	favourite  store.Question   // the zero question for none
	scores     []jurorScore     // in QY order
	passed     map[int]bool     // the portions read with nothing liked
}

type jurorScore struct {
	q     store.Question
	score int
}

func (s *server) handleVotesReport(w http.ResponseWriter, r *http.Request, _ route.Scope) error {
	c, err := s.pathContest(r)
	if err != nil {
		return err
	}
	jurors, err := s.jurorVotes(r.Context(), c)
	if err != nil {
		return err
	}
	total, err := portionCount(r.Context(), s.db, c)
	if err != nil {
		return err
	}
	// ?portion=K narrows the first stage to that portion; none is all of them.
	k, err := strconv.Atoi(r.URL.Query().Get("portion"))
	if err != nil || k < 1 || k > total {
		k = 0
	}
	base := contestHref(c.Year)
	y := strconv.Itoa(c.Year)
	body := []ui.Item{ui.Section(hint(str.Admin.Votes.Lead()))}
	if len(jurors) == 0 {
		body = append(body, ui.Section(hint(str.Admin.Votes.NoJurors())))
	} else {
		open, err := s.portionsOpen(r.Context(), s.db, c, total)
		if err != nil {
			return err
		}
		if open > 0 {
			body = append(body, ui.Section(subhead(str.Admin.Votes.Progress()), hint(str.Admin.Votes.ProgressLead()),
				ui.Table(progressRows(c, jurors, open)...)))
		}
		stage1 := []ui.Item{subhead(str.Admin.Votes.Stage1())}
		if total > 1 {
			stage1 = append(stage1, votesPortionTabs(c, total, k))
		}
		stage1 = append(stage1, ui.Table(likesRows(c, inPortion(c, jurors, k))...))
		body = append(body, ui.Section(stage1...))
		if scored := scoreRows(c, jurors); scored != nil {
			body = append(body, ui.Section(subhead(str.Admin.Votes.Final()), ui.Table(scored...)))
		}
	}
	return s.ok(w, r, view{
		title: str.Admin.Votes.Title(),
		trail: adminTrail(crumb{base, str.Admin.Contests.Row(y)}, crumb{"", str.Admin.Votes.Title()}),
		body:  body,
	})
}

// votesPortionTabs pick all the portions or one.
func votesPortionTabs(c contest.Contest, total, current int) ui.Item {
	tab := func(k int, label string) ui.Item {
		look, href := ui.Ghost, contestHref(c.Year)+"/votes"
		if k == current {
			look = ui.Primary
		}
		if k > 0 {
			href += "?portion=" + strconv.Itoa(k)
		}
		return ui.Button(ui.Href(href), ui.Small(), look, text(label))
	}
	items := []ui.Item{ui.SpaceXS, ui.Wrap(), ui.Aria("label", str.Vote.Portion.Tabs()), tab(0, str.Admin.Votes.AllPortions())}
	for i := 1; i <= total; i++ {
		items = append(items, tab(i, strconv.Itoa(i)))
	}
	return ui.Row(items...)
}

// inPortion is the jurors with only what they liked in portion k; 0 keeps
// everything. The favourite stays, wherever it is.
func inPortion(c contest.Contest, jurors []jurorVotes, k int) []jurorVotes {
	if k == 0 {
		return jurors
	}
	out := make([]jurorVotes, len(jurors))
	for i, j := range jurors {
		var liked []store.Question
		for _, q := range j.liked {
			if c.Portion(q.QY) == k {
				liked = append(liked, q)
			}
		}
		j.liked = liked
		out[i] = j
	}
	return out
}

func jurorCell(j jurorVotes) ui.Item {
	kind := str.Admin.Votes.Expert()
	if j.kind == store.People {
		kind = str.Admin.Votes.People()
	}
	return ui.Cell(ui.Col(ui.SpaceXS, ui.Strong(text(j.name)), hint(kind)))
}

// jurorLine is a juror in one line: the name and the jury's letter.
func jurorLine(j jurorVotes) ui.Item {
	jury := str.Admin.Votes.ExpertLetter()
	if j.kind == store.People {
		jury = str.Admin.Votes.PeopleLetter()
	}
	return ui.Cell(text(j.name + " " + jury))
}

// qyLink is a question as an inline link: its number and its answer.
func qyLink(q store.Question, label string) string {
	return `<a href="` + html.EscapeString(questionHref(q.ID)) + `">` + html.EscapeString(label) + `</a>`
}

// qyName is a question's number with its answer, the first line of it.
func qyName(q store.Question) string {
	answer, _, _ := strings.Cut(strings.TrimSpace(q.Clean.Answer), "\n")
	return str.Admin.Votes.Question(qyLabel(q.QY), strings.TrimRight(answer, ". "))
}

// byPortion is the links, a line per portion in order, each line headed
// by its portion.
func byPortion[T any](c contest.Contest, items []T, qy func(T) int, link func(T) string) ui.Item {
	var lines []string
	last := 0
	for _, it := range items {
		if k := c.Portion(qy(it)); k != last {
			last = k
			lines = append(lines, "<strong>"+html.EscapeString(str.Admin.Votes.Portion(strconv.Itoa(k)))+"</strong> "+link(it))
			continue
		}
		lines[len(lines)-1] += ", " + link(it)
	}
	if len(lines) == 0 {
		return ui.Cell(text(""))
	}
	return ui.Cell(ui.Richtext(ui.Raw("<p>" + strings.Join(lines, "</p><p>") + "</p>")))
}

func likesRows(c contest.Contest, jurors []jurorVotes) []ui.Item {
	rows := []ui.Item{ui.Scroll(), headRow(str.Admin.Votes.Juror(), str.Admin.Votes.Likes(), str.Admin.Votes.Favourite(), str.Admin.Votes.Liked())}
	for _, j := range jurors {
		fav := ui.Cell(text(""))
		if q := j.favourite; q.ID != 0 {
			fav = ui.Cell(ui.Richtext(ui.Raw(qyLink(q, qyName(q)))))
		}
		liked := byPortion(c, j.liked, func(q store.Question) int { return q.QY }, func(q store.Question) string { return qyLink(q, qyName(q)) })
		rows = append(rows, ui.Trow(jurorCell(j), ui.Cell(text(strconv.Itoa(len(j.liked)))), fav, liked))
	}
	return rows
}

// progressRows are how many questions each juror liked in each open portion,
// or that they read it and liked nothing, and whether they picked a
// favourite, so the admins see whom to remind.
func progressRows(c contest.Contest, jurors []jurorVotes, open int) []ui.Item {
	head := []string{str.Admin.Votes.Juror()}
	for k := 1; k <= open; k++ {
		head = append(head, strconv.Itoa(k))
	}
	head = append(head, str.Admin.Votes.Favourite())
	rows := []ui.Item{ui.Scroll(), ui.Compact(), headRow(head...)}
	for _, j := range jurors {
		liked := make([]int, open+1)
		for _, q := range j.liked {
			if k := c.Portion(q.QY); k <= open {
				liked[k]++
			}
		}
		cells := []ui.Item{jurorLine(j)}
		for k := 1; k <= open; k++ {
			mark := str.Admin.Votes.NotVoted()
			switch {
			case liked[k] > 0:
				mark = strconv.Itoa(liked[k])
			case j.passed[k]:
				mark = str.Admin.Votes.NoneLiked()
			}
			cells = append(cells, ui.Cell(text(mark)))
		}
		fav := str.Admin.Votes.NotVoted()
		if j.favourite.ID != 0 {
			fav = favouriteStar
		}
		cells = append(cells, ui.Cell(text(fav)))
		rows = append(rows, ui.Trow(cells...))
	}
	return rows
}

// scoreRows are the final's marks, juror by juror; nil while nobody has
// given one.
func scoreRows(c contest.Contest, jurors []jurorVotes) []ui.Item {
	rows := []ui.Item{ui.Scroll(), headRow(str.Admin.Votes.Juror(), str.Admin.Votes.Scored(), str.Admin.Votes.Scores())}
	marked := false
	for _, j := range jurors {
		if j.kind != store.Expert {
			continue
		}
		marked = marked || len(j.scores) > 0
		marks := byPortion(c, j.scores, func(sc jurorScore) int { return sc.q.QY }, func(sc jurorScore) string {
			return qyLink(sc.q, str.Admin.Votes.Score(qyName(sc.q), strconv.Itoa(sc.score)))
		})
		rows = append(rows, ui.Trow(jurorCell(j), ui.Cell(text(strconv.Itoa(len(j.scores)))), marks))
	}
	if !marked {
		return nil
	}
	return rows
}

// jurorVotes are the year's jurors, the experts first, each with what they
// liked and marked.
func (s *server) jurorVotes(ctx context.Context, c contest.Contest) ([]jurorVotes, error) {
	qs, err := store.Questions(ctx, s.db, c.Year, "qy is not null")
	if err != nil {
		return nil, err
	}
	byID := make(map[int64]store.Question, len(qs))
	for _, q := range qs {
		byID[q.ID] = q
	}
	rows, err := s.db.QueryContext(ctx, `
select j.telegram_username, j.name, j.kind, coalesce(u.id, 0)
from jurors j left join users u on `+store.JurorIsUser+`
where j.year = ?
order by j.kind = 'people', j.name collate nocase`, c.Year)
	if err != nil {
		return nil, err
	}
	var out []jurorVotes
	users := map[string][]int64{}
	index := map[string]int{}
	for rows.Next() {
		var key string
		var j jurorVotes
		var user int64
		if err := rows.Scan(&key, &j.name, &j.kind, &user); err != nil {
			rows.Close()
			return nil, err
		}
		if _, seen := index[key]; !seen {
			index[key] = len(out)
			out = append(out, j)
		}
		if user != 0 {
			users[key] = append(users[key], user)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for key, ids := range users {
		j := &out[index[key]]
		for _, id := range ids {
			if err := s.addVotes(ctx, j, c.Year, id, byID); err != nil {
				return nil, err
			}
		}
		slices.SortFunc(j.liked, func(a, b store.Question) int { return a.QY - b.QY })
		slices.SortFunc(j.scores, func(a, b jurorScore) int { return a.q.QY - b.q.QY })
	}
	return out, nil
}

// addVotes adds user's likes and marks on the year's numbered questions, and
// the portions they liked nothing in, to j.
func (s *server) addVotes(ctx context.Context, j *jurorVotes, year int, user int64, byID map[int64]store.Question) error {
	ks, err := store.Collect(ctx, s.db, store.Scalar[int64], `select portion from portion_passes where user_id = ? and year = ?`, user, year)
	if err != nil {
		return err
	}
	if j.passed == nil {
		j.passed = map[int]bool{}
	}
	for _, k := range ks {
		j.passed[int(k)] = true
	}
	err = scanRows(ctx, s.db, `select question_id, favourite from likes where user_id = ?`, []any{user}, func(rows *sql.Rows) error {
		var id int64
		var fav bool
		if err := rows.Scan(&id, &fav); err != nil {
			return err
		}
		if q, ok := byID[id]; ok {
			j.liked = append(j.liked, q)
			if fav {
				j.favourite = q
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	return scanRows(ctx, s.db, `select question_id, score from scores where user_id = ?`, []any{user}, func(rows *sql.Rows) error {
		var id int64
		var score int
		if err := rows.Scan(&id, &score); err != nil {
			return err
		}
		if q, ok := byID[id]; ok {
			j.scores = append(j.scores, jurorScore{q, score})
		}
		return nil
	})
}

// scanRows runs query and hands each row to each.
func scanRows(ctx context.Context, q store.Querier, query string, args []any, each func(*sql.Rows) error) error {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := each(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}
