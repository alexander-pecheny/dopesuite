package qyserver

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strconv"

	"qy/qy/domain/contest"
	"qy/qy/domain/tally"
	"qy/qy/storage/store"
)

// The shortlist is computed from the likes whenever it is asked for, until an
// admin freezes it; from then on the shortlist table is what it is.

// like is one juror's like and its points: one, or more for their favourite.
type like struct {
	juror     string
	anonymous bool
	points    int
}

// likes are what a question got from a jury, the most points first.
type likes []like

func (l likes) points() int {
	n := 0
	for _, k := range l {
		n += k.points
	}
	return n
}

// String is the points, with the jurors in brackets when a favourite makes the
// two differ.
func (l likes) String() string {
	if l.points() == len(l) {
		return strconv.Itoa(len(l))
	}
	return fmt.Sprintf("%d (%d)", l.points(), len(l))
}

// likesByKind is each jury's likes, question by question.
func likesByKind(ctx context.Context, q store.Querier, year int) (map[string]map[int64]likes, error) {
	out := map[string]map[int64]likes{store.Expert: {}, store.People: {}}
	err := scanRows(ctx, q, `
select l.question_id, j.kind, j.name, j.anonymous, case when l.favourite = 1 then ? else 1 end as points from likes l
join users u on u.id = l.user_id
join jurors j on j.year = ? and `+store.JurorIsUser+`
join questions qq on qq.id = l.question_id and qq.year = ?
order by points desc, j.name collate nocase`, []any{tally.FavouritePoints, year, year}, func(rows *sql.Rows) error {
		var id int64
		var kind string
		var k like
		if err := rows.Scan(&id, &kind, &k.juror, &k.anonymous, &k.points); err != nil {
			return err
		}
		out[kind][id] = append(out[kind][id], k)
		return nil
	})
	return out, err
}

// candidate is a numbered, approved question with its likes.
type candidate struct {
	store.Question
	expert, people likes
}

func (c candidate) total() likes {
	return slices.Concat(c.expert, c.people)
}

func candidates(ctx context.Context, q store.Querier, c contest.Contest) ([]candidate, error) {
	qs, err := store.Questions(ctx, q, c.Year, "qy is not null and status = 'approved'")
	if err != nil {
		return nil, err
	}
	liked, err := likesByKind(ctx, q, c.Year)
	if err != nil {
		return nil, err
	}
	out := make([]candidate, len(qs))
	for i, qq := range qs {
		out[i] = candidate{qq, liked[store.Expert][qq.ID], liked[store.People][qq.ID]}
	}
	return out, nil
}

// checked is a question of the factcheck set, with its ranks from the closed
// tie-break round.
type checked struct{ expert, people int }

func computeShortlist(c contest.Contest, cands []candidate, marks tally.Marks, set map[int64]checked) tally.Outcome {
	closed := c.FactcheckPublishedAt != ""
	in := make([]tally.Candidate, len(cands))
	for i, cd := range cands {
		r, ok := set[cd.ID]
		in[i] = tally.Candidate{
			ID: cd.ID, QY: cd.QY, Expert: cd.expert.points(), People: cd.people.points(),
			Excluded:   cd.AuthorDeclined || cd.Pin == "remove" || closed && !ok,
			Pinned:     cd.Pin == "add",
			ExpertRank: r.expert, PeopleRank: r.people,
		}
	}
	return tally.Shortlist(in, c.ExpertCutoff, c.PeopleCutoff, marks, closed)
}

func factcheckSet(ctx context.Context, q store.Querier, year int) (map[int64]checked, error) {
	out := map[int64]checked{}
	err := scanRows(ctx, q, `select question_id, expert_rank, people_rank from factcheck_set where year = ?`, []any{year}, func(rows *sql.Rows) error {
		var id int64
		var r checked
		if err := rows.Scan(&id, &r.expert, &r.people); err != nil {
			return err
		}
		out[id] = r
		return nil
	})
	return out, err
}

// closeRound writes the factcheck set: the preliminary shortlist as it stands,
// each tied question with its place in the round.
func closeRound(ctx context.Context, tx *sql.Tx, c contest.Contest) error {
	_, o, err := shortlistNow(ctx, tx, c)
	if err != nil {
		return err
	}
	if !o.Settled() {
		return userError(str.Admin.Stage1.FactcheckUnsettled())
	}
	set := map[int64]checked{}
	for _, id := range o.Contenders() {
		set[id] = checked{}
	}
	for _, t := range o.Ties {
		for _, row := range t.Rows {
			r := set[row.ID]
			if t.Why == tally.ByPeople {
				r.people = row.Place.From
			} else {
				r.expert = row.Place.From
			}
			set[row.ID] = r
		}
	}
	for id, r := range set {
		if _, err := tx.ExecContext(ctx, `insert into factcheck_set(year, question_id, expert_rank, people_rank) values(?, ?, ?, ?)`,
			c.Year, id, r.expert, r.people); err != nil {
			return err
		}
	}
	return nil
}

// expertUserIDs are the users on the year's expert jury.
func expertUserIDs(ctx context.Context, q store.Querier, year int) ([]int64, error) {
	return jurorUserIDs(ctx, q, year, store.Expert)
}

func jurorUserIDs(ctx context.Context, q store.Querier, year int, kind string) ([]int64, error) {
	return store.Collect(ctx, q, store.Scalar[int64], `
select u.id from jurors j join users u on `+store.JurorIsUser+`
where j.year = ? and j.kind = ?`, year, kind)
}

// tiebreakBallots are each jury's marks in the year's tie-break round.
func tiebreakBallots(ctx context.Context, q store.Querier, year int) (tally.Marks, error) {
	expert, err := juryBallots(ctx, q, year, store.Expert)
	if err != nil {
		return tally.Marks{}, err
	}
	people, err := juryBallots(ctx, q, year, store.People)
	return tally.Marks{Expert: expert, People: people}, err
}

// juryBallots are one jury's marks in the round, one ballot per juror, however
// few questions it marks.
func juryBallots(ctx context.Context, q store.Querier, year int, kind string) ([]tally.Ballot, error) {
	jurors, err := jurorUserIDs(ctx, q, year, kind)
	if err != nil {
		return nil, err
	}
	var out []tally.Ballot
	for _, id := range jurors {
		marks, err := store.Counts(ctx, q, `
select t.question_id, t.score from `+tiebreakMarks+` t
join questions qq on qq.id = t.question_id and qq.year = ?
where t.user_id = ?`, year, id)
		if err != nil {
			return nil, err
		}
		out = append(out, tally.Ballot(marks))
	}
	return out, nil
}

// shortlistNow is the shortlist as the likes and the tie-break marks make it
// now, with the candidates it was made from.
func shortlistNow(ctx context.Context, q store.Querier, c contest.Contest) ([]candidate, tally.Outcome, error) {
	cands, err := candidates(ctx, q, c)
	if err != nil {
		return nil, tally.Outcome{}, err
	}
	marks, err := tiebreakBallots(ctx, q, c.Year)
	if err != nil {
		return nil, tally.Outcome{}, err
	}
	set, err := factcheckSet(ctx, q, c.Year)
	if err != nil {
		return nil, tally.Outcome{}, err
	}
	return cands, computeShortlist(c, cands, marks, set), nil
}

// shortlistIDs is the shortlist as it stands: the frozen one when there is
// one. Before that it is the preliminary shortlist, with every question still
// in a tie-break round, and once the factcheck is published, the factcheck set.
func shortlistIDs(ctx context.Context, q store.Querier, c contest.Contest) ([]int64, error) {
	if c.ShortlistFrozenAt != "" {
		return store.Collect(ctx, q, store.Scalar[int64], `select question_id from shortlist where year = ?`, c.Year)
	}
	if c.FactcheckPublishedAt != "" {
		return store.Collect(ctx, q, store.Scalar[int64], `select question_id from factcheck_set where year = ?`, c.Year)
	}
	_, o, err := shortlistNow(ctx, q, c)
	return o.Contenders(), err
}

// shortlistQuestions loads the shortlist's questions in QY order.
func shortlistQuestions(ctx context.Context, q store.Querier, c contest.Contest) ([]store.Question, error) {
	ids, err := shortlistIDs(ctx, q, c)
	if err != nil {
		return nil, err
	}
	in := map[int64]bool{}
	for _, id := range ids {
		in[id] = true
	}
	all, err := store.Questions(ctx, q, c.Year, "qy is not null")
	if err != nil {
		return nil, err
	}
	var out []store.Question
	for _, qq := range all {
		if in[qq.ID] {
			out = append(out, qq)
		}
	}
	return out, nil
}
