package store

import (
	"context"
	"database/sql"
	"errors"
	"strconv"

	"qy/qy/domain/contest"
)

// Querier is what both *sql.DB and *sql.Tx offer, so a read can run inside a
// write transaction or outside one.
type Querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

const contestColumns = `year, questions_from, questions_to, nomination_start, nomination_end,
  prelim_start, prelim_end, factcheck_start, factcheck_end, final_start, final_end, results_date,
  main_slots, reserve_slots, portion_size, portion_days, expert_cutoff, people_cutoff,
  coalesce(numbered_at, ''), coalesce(expert_round_closed_at, ''), coalesce(factcheck_published_at, ''), coalesce(shortlist_frozen_at, ''), coalesce(results_published_at, '')`

func scanContest(row interface{ Scan(...any) error }) (contest.Contest, error) {
	var c contest.Contest
	d := &c.Dates
	err := row.Scan(&c.Year, &d.QuestionsFrom, &d.QuestionsTo, &d.NominationStart, &d.NominationEnd,
		&d.PrelimStart, &d.PrelimEnd, &d.FactcheckStart, &d.FactcheckEnd, &d.FinalStart, &d.FinalEnd, &d.ResultsDate,
		&c.MainSlots, &c.ReserveSlots, &c.PortionSize, &c.PortionDays, &c.ExpertCutoff, &c.PeopleCutoff,
		&c.NumberedAt, &c.ExpertRoundClosedAt, &c.FactcheckPublishedAt, &c.ShortlistFrozenAt, &c.ResultsPublishedAt)
	return c, err
}

// ErrNoContest is the answer when no contest has been set up.
var ErrNoContest = errors.New("no such contest")

func Contest(ctx context.Context, q Querier, year int) (contest.Contest, error) {
	c, err := scanContest(q.QueryRowContext(ctx, `select `+contestColumns+` from contests where year = ?`, year))
	if errors.Is(err, sql.ErrNoRows) {
		return c, ErrNoContest
	}
	return c, err
}

// Current is the latest contest, the one the site's forms are about.
func Current(ctx context.Context, q Querier) (contest.Contest, error) {
	c, err := scanContest(q.QueryRowContext(ctx, `select `+contestColumns+` from contests order by year desc limit 1`))
	if errors.Is(err, sql.ErrNoRows) {
		return c, ErrNoContest
	}
	return c, err
}

func Contests(ctx context.Context, q Querier) ([]contest.Contest, error) {
	return Collect(ctx, q, func(r *sql.Rows) (contest.Contest, error) { return scanContest(r) },
		`select `+contestColumns+` from contests order by year desc`)
}

// SaveContest writes the settings an admin edits. The three moments are
// steps of their own and are not touched here.
func SaveContest(ctx context.Context, q Querier, c contest.Contest) error {
	d := c.Dates
	_, err := q.ExecContext(ctx, `
insert into contests(year, questions_from, questions_to, nomination_start, nomination_end,
  prelim_start, prelim_end, factcheck_start, factcheck_end, final_start, final_end, results_date,
  main_slots, reserve_slots, portion_size, portion_days, expert_cutoff, people_cutoff)
values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
on conflict(year) do update set questions_from = excluded.questions_from, questions_to = excluded.questions_to,
  nomination_start = excluded.nomination_start, nomination_end = excluded.nomination_end,
  prelim_start = excluded.prelim_start, prelim_end = excluded.prelim_end,
  factcheck_start = excluded.factcheck_start, factcheck_end = excluded.factcheck_end,
  final_start = excluded.final_start, final_end = excluded.final_end, results_date = excluded.results_date,
  main_slots = excluded.main_slots, reserve_slots = excluded.reserve_slots,
  portion_size = excluded.portion_size, portion_days = excluded.portion_days,
  expert_cutoff = excluded.expert_cutoff, people_cutoff = excluded.people_cutoff`,
		c.Year, d.QuestionsFrom, d.QuestionsTo, d.NominationStart, d.NominationEnd,
		d.PrelimStart, d.PrelimEnd, d.FactcheckStart, d.FactcheckEnd, d.FinalStart, d.FinalEnd, d.ResultsDate,
		c.MainSlots, c.ReserveSlots, c.PortionSize, c.PortionDays, c.ExpertCutoff, c.PeopleCutoff)
	return err
}

// Juror kinds.
const (
	Expert = "expert"
	People = "people"
)

// JurorIsUser joins jurors j to users u, and AdminIsUser admins a to users u:
// by the telegram id once it is known, by the handle until then.
const (
	JurorIsUser = `(j.telegram_user_id = u.telegram_user_id or (j.telegram_user_id is null and j.telegram_username = u.telegram_username))`
	AdminIsUser = `(a.telegram_user_id = u.telegram_user_id or (a.telegram_user_id is null and a.telegram_username = u.telegram_username))`
)

// Execer is a connection or a transaction to write through.
type Execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// BindTelegram writes a telegram id onto the jurors and admins entered under
// its handle, at a login under that handle.
func BindTelegram(ctx context.Context, x Execer, telegramUserID int64, handle string) error {
	if telegramUserID == 0 || handle == "" {
		return nil
	}
	for _, table := range []string{"jurors", "admins"} {
		if _, err := x.ExecContext(ctx, `update `+table+` set telegram_user_id = ?
where telegram_user_id is null and telegram_username = ?`, telegramUserID, handle); err != nil {
			return err
		}
	}
	return nil
}

// TelegramIDOf is the telegram id behind what an admin typed for a juror or
// an admin: the number itself, or the id of whoever last logged in under the
// handle. It is nil when nobody has yet.
func TelegramIDOf(ctx context.Context, q Querier, handle string) (any, error) {
	if id, err := strconv.ParseInt(handle, 10, 64); err == nil {
		return id, nil
	}
	var id int64
	err := q.QueryRowContext(ctx, `select telegram_user_id from users
where telegram_username = ? collate nocase and telegram_user_id is not null order by updated_at desc limit 1`, handle).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return id, err
}

// JurorKind is what jury, if any, the user sits on in year.
func JurorKind(ctx context.Context, q Querier, year int, userID int64) (string, error) {
	var kind string
	err := q.QueryRowContext(ctx, `select j.kind from jurors j join users u on `+JurorIsUser+`
where j.year = ? and u.id = ?`, year, userID).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return kind, err
}

type Juror struct {
	Telegram, Kind, Name string // Telegram is a handle or a numeric telegram id
	RatingID             int64  // 0 when not entered
	Anonymous            bool
}

func Jurors(ctx context.Context, q Querier, year int) ([]Juror, error) {
	return Collect(ctx, q, func(r *sql.Rows) (Juror, error) {
		var j Juror
		err := r.Scan(&j.Telegram, &j.Kind, &j.Name, &j.RatingID, &j.Anonymous)
		return j, err
	}, `select telegram_username, kind, name, coalesce(rating_id, 0), anonymous from jurors where year = ? order by kind, name`, year)
}
