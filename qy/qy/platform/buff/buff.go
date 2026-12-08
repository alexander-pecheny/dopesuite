// Package buff reads players' names from buff's mirror of rating.chgk.info,
// the SQLite file dope reads too. It is opened read-only and fails soft: a
// missing file or a broken query gives no names, never an error page.
package buff

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"time"

	"qy/qy/platform/rating"

	_ "modernc.org/sqlite"
)

// reconnectAfter is how long a connection reads the file it opened.
const reconnectAfter = 5 * time.Minute

// Names maps a rating ID to the player's name as the rating site has it, and
// a tournament to its editors and organisers.
type Names interface {
	Players(ctx context.Context, ids []int64) map[int64]string
	Tournament(ctx context.Context, id int64) (rating.Tournament, error)
}

var ErrUnknown = errors.New("buff: no such tournament")

// None knows no names.
type None struct{}

func (None) Players(context.Context, []int64) map[int64]string { return nil }

func (None) Tournament(context.Context, int64) (rating.Tournament, error) {
	return rating.Tournament{}, ErrUnknown
}

type DB struct{ db *sql.DB }

// Open opens the mirror at path, or answers None when there is no file there.
func Open(path string) (Names, error) {
	if _, err := os.Stat(path); err != nil {
		return None{}, nil
	}
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(2000)")
	if err != nil {
		return None{}, err
	}
	db.SetMaxOpenConns(2)
	// buff-sync replaces the file by a rename; a connection older than that
	// still reads the old one, so none lives past a few minutes.
	db.SetConnMaxLifetime(reconnectAfter)
	return &DB{db: db}, nil
}

// Players is the name, given name first ("Ivan Petrov"), of each ID the
// mirror knows.
func (d *DB) Players(ctx context.Context, ids []int64) map[int64]string {
	out := map[int64]string{}
	for _, id := range ids {
		var name, surname sql.NullString
		if err := d.db.QueryRowContext(ctx, `select name, surname from players where id = ?`, id).Scan(&name, &surname); err != nil {
			continue
		}
		if full := strings.TrimSpace(name.String + " " + surname.String); full != "" {
			out[id] = full
		}
	}
	return out
}

// Tournament is the tournament's editors and organisers, named. The mirror
// has neither its dates in the site's time zone nor who edited which tour.
func (d *DB) Tournament(ctx context.Context, id int64) (rating.Tournament, error) {
	var editors, orgs sql.NullString
	err := d.db.QueryRowContext(ctx, `select editors, orgcommittee from tournaments where id = ?`, id).Scan(&editors, &orgs)
	if errors.Is(err, sql.ErrNoRows) {
		return rating.Tournament{}, ErrUnknown
	}
	if err != nil {
		return rating.Tournament{}, err
	}
	var t rating.Tournament
	if t.Editors, err = d.people(ctx, editors.String); err != nil {
		return rating.Tournament{}, err
	}
	if t.Orgcommittee, err = d.people(ctx, orgs.String); err != nil {
		return rating.Tournament{}, err
	}
	return t, nil
}

// people names the players of a JSON list of IDs.
func (d *DB) people(ctx context.Context, list string) ([]rating.Person, error) {
	var ids []int64
	if list != "" {
		if err := json.Unmarshal([]byte(list), &ids); err != nil {
			return nil, err
		}
	}
	names := d.Players(ctx, ids)
	out := make([]rating.Person, len(ids))
	for i, id := range ids {
		out[i] = rating.Person{ID: id, Name: names[id]}
	}
	return out, nil
}
