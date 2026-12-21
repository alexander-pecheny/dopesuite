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

func computeShortlist(c contest.Contest, cands []candidate, marks []tally.Ballot) tally.Outcome {
	in := make([]tally.Candidate, len(cands))
	for i, cd := range cands {
		in[i] = tally.Candidate{
			ID: cd.ID, QY: cd.QY, Expert: cd.expert.points(), People: cd.people.points(),
			Excluded: cd.AuthorDeclined || cd.Pin == "remove",
			Pinned:   cd.Pin == "add",
		}
	}
	return tally.Shortlist(in, c.ExpertCutoff, c.PeopleCutoff, marks)
}

// expertUserIDs are the users on the year's expert jury.
func expertUserIDs(ctx context.Context, q store.Querier, year int) ([]int64, error) {
	return store.Collect(ctx, q, store.Scalar[int64], `
select u.id from jurors j join users u on `+store.JurorIsUser+`
where j.year = ? and j.kind = ?`, year, store.Expert)
}

// tiebreakBallots are the expert jurors' marks in the year's tie-break round,
// one ballot per juror, however few questions it marks.
func tiebreakBallots(ctx context.Context, q store.Querier, year int) ([]tally.Ballot, error) {
	experts, err := expertUserIDs(ctx, q, year)
	if err != nil {
		return nil, err
	}
	var out []tally.Ballot
	for _, id := range experts {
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
	return cands, computeShortlist(c, cands, marks), nil
}

// shortlistIDs is the shortlist as it stands: the frozen one when there is
// one. Before that it is the preliminary shortlist, with every question still
// in a tie-break round.
func shortlistIDs(ctx context.Context, q store.Querier, c contest.Contest) ([]int64, error) {
	if c.ShortlistFrozenAt != "" {
		return store.Collect(ctx, q, store.Scalar[int64], `select question_id from shortlist where year = ?`, c.Year)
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
