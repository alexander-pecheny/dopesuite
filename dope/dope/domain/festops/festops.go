// Package festops holds the host's writes to a fest's Games: create, settings,
// clear and delete, and the delete of the fest itself. Each is the body of
// one transaction and says what it did (core.FestWrite). The host form and its
// JSON twin (ADR-0021) both run it through core.Engine.CommitFestWrite, so they
// share the rules and the write discipline: the connection before the lock,
// one revision, the engine's pointers settled after the commit.
package festops

import (
	"cmp"
	"context"
	"database/sql"
	"dope/dope/domain/contested"
	"errors"
	"slices"
	"strconv"
	"strings"

	"dope/dope/domain/core"
	"dope/dope/domain/entrants"
	"dope/dope/domain/flatgame"
	"dope/dope/domain/gamebuild"
	"dope/dope/domain/games"
	"dope/dope/domain/roster"
	"dope/dope/domain/schemedsl"
	"dope/dope/platform/util"
	"dope/dope/storage/festwrite"
	"dope/dope/storage/journal"
	"dope/dope/storage/store"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// CreateGameTx creates a Game from its spec and anchors its journal: the
// genesis checkpoint is what a later per-game revert replays from.
func CreateGameTx(ctx context.Context, tx *sql.Tx, spec gamebuild.Spec) (int64, core.FestWrite, error) {
	return CreateGameWithSettingsTx(ctx, tx, spec, nil)
}

// CreateGameWithSettingsTx is CreateGameTx that also gives the new Game the
// Settings the creation form took: its title (empty: the format's), slug,
// Divisions and switches. They are written before the genesis checkpoint, so
// a revert to the Game's start keeps them.
func CreateGameWithSettingsTx(ctx context.Context, tx *sql.Tx, spec gamebuild.Spec, settings *Settings) (int64, core.FestWrite, error) {
	if err := festExistsTx(ctx, tx, spec.FestID); err != nil {
		return 0, core.FestWrite{}, err
	}
	gameID, err := gamebuild.Create(ctx, tx, spec)
	if err != nil {
		return 0, core.FestWrite{}, compileErrorForHost(err)
	}
	if settings != nil {
		g := *settings
		g.Title = cmp.Or(strings.TrimSpace(g.Title), spec.Label)
		if _, err := UpdateSettingsTx(ctx, tx, spec.FestID, gameID, g); err != nil {
			return 0, core.FestWrite{}, err
		}
	}
	revision, err := bumpTx(ctx, tx, spec.FestID, "game:create", map[string]any{"gameID": gameID, "gameType": spec.Type})
	if err != nil {
		return 0, core.FestWrite{}, err
	}
	// The checkpoint is taken after the revision, so it sits at or before any
	// later edit of the Game.
	if err := journal.WriteGameCheckpoint(ctx, tx, gameID, core.JournalIDForSeqTx(ctx, tx)); err != nil {
		return 0, core.FestWrite{}, err
	}
	return gameID, core.FestWrite{Revision: revision}, nil
}

// compileErrorForHost turns a scheme that does not compile into a message the
// host may read. The form showed the compiler's text; the JSON twin only
// shows a User Error, and answered a typo in the scheme with a bare 500.
func compileErrorForHost(err error) error {
	var compile *schemedsl.Error
	if errors.As(err, &compile) {
		return corei18n.User(compile.Error())
	}
	return err
}

// Settings is what a Game's settings page edits: its title, its slug, its
// scheme, the Divisions it hides and the ones it ranks out of competition,
// its grid's width, its contested switch, its tours and its shape. One save
// writes them all in one transaction. An empty SchemeDSL leaves the scheme as
// it is.
type Settings struct {
	Title     string `json:"title"`
	Slug      string `json:"slug"`
	SchemeDSL string `json:"scheme_dsl"`
	// HiddenDivisions are the Flags whose Divisions the Game does not show,
	// written as given; nil leaves them as they are.
	HiddenDivisions *[]string `json:"hidden_divisions"`
	// ShownDivisions are the Divisions the Game offers that it shows, as the
	// settings page ticks them: every other one it offers is hidden, and one
	// hidden before that it no longer offers stays hidden. When it is set,
	// HiddenDivisions is not read.
	ShownDivisions *[]string `json:"shown_divisions"`
	// OutsideDivisions are the Flags whose teams the Game ranks out of competition:
	// below everyone else in the whole field, with no place there. nil leaves them as
	// they are.
	OutsideDivisions *[]string `json:"outside_divisions"`
	// GridWidth is the width of a column of the Game's grid in pixels, 0
	// for the default; nil leaves it as it is.
	GridWidth *int `json:"grid_width"`
	// Contested says whether the Game takes contested answers (a Game whose
	// format takes none ignores it); nil leaves it as it is.
	Contested *bool `json:"contested"`
	// Tours is how many questions each tour has, for a format whose tours
	// change after creation (games.Retourer); nil leaves them as they are.
	Tours *[]int `json:"tours"`
	// Shape is a Multi game's minigames and sorting (games.Reshaper); nil
	// leaves them as they are. The JSON twin writes it through its own
	// route, so it is not read from JSON.
	Shape *Shape `json:"-"`
}

// MaxTours and MaxTourQuestions bound the tours a host gives a Game.
const (
	MaxTours         = 20
	MaxTourQuestions = 100
)

// ToursFit reports whether a Game takes the tours: at least one, at most
// MaxTours, each of 1 to MaxTourQuestions questions.
func ToursFit(tours []int) bool {
	return len(tours) > 0 && len(tours) <= MaxTours &&
		!slices.ContainsFunc(tours, func(n int) bool { return n < 1 || n > MaxTourQuestions })
}

// MinGridWidth and MaxGridWidth bound a Game's grid column width, in pixels.
const (
	MinGridWidth = 160
	MaxGridWidth = 600
)

// storedSettings is what UpdateSettingsTx checks Settings against.
type storedSettings struct {
	gameType  string
	schemeDSL string
	hidden    []string
}

// UpdateSettingsTx saves a Game's settings. A changed scheme recompiles the
// Game in the same transaction, so a refused recompile leaves nothing
// half-applied, and a Troika game that now takes a division, or another one,
// seats its troikas (entrants.RecompileTx); the write names the Troika Games
// for the broadcast. Only a format whose scheme its settings page edits
// (games.DSLEditable) takes a changed scheme; a flat Game is shaped by its own
// fields, even one created from a DSL. A Game with no DSL — a bracket pasted
// as JSON before every Game needed a scheme — takes none either.
func UpdateSettingsTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, g Settings) (core.FestWrite, error) {
	s := dopestrings.Default
	title := strings.TrimSpace(g.Title)
	if title == "" {
		return core.FestWrite{}, corei18n.User(s.Host.Games.ErrorTitleRequired())
	}
	stored, err := loadStoredSettingsTx(ctx, tx, festID, gameID)
	if err != nil {
		return core.FestWrite{}, err
	}
	schemeChanged := strings.TrimSpace(g.SchemeDSL) != "" && strings.TrimSpace(g.SchemeDSL) != strings.TrimSpace(stored.schemeDSL)
	if schemeChanged && games.Get(stored.gameType).DSL != games.DSLEditable {
		return core.FestWrite{}, corei18n.User(s.Host.Games.ErrorSchemeNotEditable(games.Label(stored.gameType)))
	}
	if schemeChanged && strings.TrimSpace(stored.schemeDSL) == "" {
		return core.FestWrite{}, corei18n.User(s.Gamebuild.Recompile.Pasted())
	}
	slug, err := freeSlugTx(ctx, tx, festID, gameID, g.Slug)
	if err != nil {
		return core.FestWrite{}, err
	}
	if _, err := tx.ExecContext(ctx, `
update games set title = ?, slug = ?, updated_at = ? where id = ? and fest_id = ?`,
		title, slug, util.UtcNow(), gameID, festID); err != nil {
		return core.FestWrite{}, err
	}
	if err := writeViewSettingsTx(ctx, tx, festID, gameID, g, stored); err != nil {
		return core.FestWrite{}, err
	}
	written := core.FestWrite{Event: "game:settings", Payload: map[string]any{"gameID": gameID}}
	if written.Broadcast.States, err = writeDocumentSettingsTx(ctx, tx, festID, gameID, g); err != nil {
		return core.FestWrite{}, err
	}
	if !schemeChanged {
		return written, nil
	}
	if written.Broadcast.Views, err = entrants.RecompileTx(ctx, tx, festID, gameID, g.SchemeDSL); err != nil {
		return core.FestWrite{}, compileErrorForHost(err)
	}
	return written, nil
}

// writeViewSettingsTx saves the Settings that change how the Game's pages
// show it: the divisions it hides and ranks outside, and its grid's width.
func writeViewSettingsTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, g Settings, stored storedSettings) error {
	if err := writeHiddenDivisionsTx(ctx, tx, festID, gameID, g, stored); err != nil {
		return err
	}
	if g.OutsideDivisions != nil {
		if _, err := tx.ExecContext(ctx, `update games set outside_divisions = ? where id = ? and fest_id = ?`,
			store.HiddenDivisionsValue(roster.CleanDivisions(*g.OutsideDivisions)), gameID, festID); err != nil {
			return err
		}
	}
	if g.GridWidth == nil {
		return nil
	}
	width := max(*g.GridWidth, 0)
	if width != 0 && (width < MinGridWidth || width > MaxGridWidth) {
		return corei18n.User(dopestrings.Default.Host.Games.ErrorGridWidth(strconv.Itoa(MinGridWidth), strconv.Itoa(MaxGridWidth)))
	}
	_, err := tx.ExecContext(ctx, `update games set grid_width = ? where id = ? and fest_id = ?`, width, gameID, festID)
	return err
}

// writeDocumentSettingsTx saves the Settings that rewrite the Game's
// document, the tours, the shape and the switches, in that order, and answers
// the last document written to send.
func writeDocumentSettingsTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, g Settings) ([]core.GameState, error) {
	var last []byte
	for _, write := range []func() ([]byte, error){
		func() ([]byte, error) { return retourTx(ctx, tx, festID, gameID, g.Tours) },
		func() ([]byte, error) { return reshapeTx(ctx, tx, festID, gameID, g.Shape) },
		func() ([]byte, error) { return writeSwitchesTx(ctx, tx, festID, gameID, g) },
	} {
		state, err := write()
		if err != nil {
			return nil, err
		}
		if state != nil {
			last = state
		}
	}
	if last == nil {
		return nil, nil
	}
	return []core.GameState{{GameID: gameID, StateJSON: last}}, nil
}

// writeSwitchesTx saves the Game's contested switch the Settings name. A
// changed contested switch gives the Game its list again, so turned off, its
// accepted answers leave the standings; it answers the document written.
func writeSwitchesTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, g Settings) ([]byte, error) {
	if g.Contested == nil {
		return nil, nil
	}
	if _, err := tx.ExecContext(ctx, `update games set contested = ? where id = ? and fest_id = ?`, util.BoolToInt(*g.Contested), gameID, festID); err != nil {
		return nil, err
	}
	return contested.RefreshTx(ctx, tx, festID, gameID)
}

// SetToursTx gives the Game new tours, alone (retourTx).
func SetToursTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, tours []int) (core.FestWrite, error) {
	state, err := retourTx(ctx, tx, festID, gameID, &tours)
	if err != nil {
		return core.FestWrite{}, err
	}
	written := core.FestWrite{Event: "game:settings", Payload: map[string]any{"gameID": gameID}}
	if state != nil {
		written.Broadcast.States = []core.GameState{{GameID: gameID, StateJSON: state}}
	}
	return written, nil
}

// retourTx gives the Game the tours, when its format takes new ones and they
// differ from its own (games.Retourer), and answers the document it wrote.
func retourTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, tours *[]int) ([]byte, error) {
	if tours == nil {
		return nil, nil
	}
	s := dopestrings.Default
	if !ToursFit(*tours) {
		return nil, corei18n.User(s.Host.Games.ErrorTours(strconv.Itoa(MaxTours), strconv.Itoa(MaxTourQuestions)))
	}
	stateJSON, err := rewriteDocTx(ctx, tx, festID, gameID, func(doc store.GameDoc) ([]byte, []byte, error) {
		retourer, ok := games.As[games.Retourer](doc.GameType)
		if !ok || slices.Equal(games.ParseTourComp(doc.SchemeJSON), *tours) {
			return nil, nil, nil
		}
		return retourer.Retour(doc.SchemeJSON, doc.State, *tours)
	})
	if err != nil || stateJSON == nil {
		return nil, err
	}
	if refreshed, err := contested.RefreshTx(ctx, tx, festID, gameID); err != nil || refreshed != nil {
		return refreshed, err
	}
	return stateJSON, nil
}

// SetShapeTx gives the Game a new shape (games.Reshaper): a Multi game's
// minigames and sorting, written as the creation form takes them. The
// document keeps every value entered, or the write is refused.
func SetShapeTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, shape Shape) (core.FestWrite, error) {
	state, err := reshapeTx(ctx, tx, festID, gameID, &shape)
	if err != nil {
		return core.FestWrite{}, err
	}
	written := core.FestWrite{Event: "game:settings", Payload: map[string]any{"gameID": gameID}}
	if state != nil {
		written.Broadcast.States = []core.GameState{{GameID: gameID, StateJSON: state}}
	}
	return written, nil
}

// Shape is a Multi game's shape as the host types it: its minigames' spec
// and its sorting.
type Shape struct {
	Spec    string `json:"spec"`
	Sorting string `json:"sorting"`
}

// NormalizedShape is a shape as two shapes compare: line ends and the space
// around them do not count.
func NormalizedShape(shape Shape) Shape {
	lines := strings.Split(strings.ReplaceAll(shape.Spec, "\r\n", "\n"), "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSpace(line)
	}
	return Shape{Spec: strings.TrimSpace(strings.Join(lines, "\n")), Sorting: strings.TrimSpace(shape.Sorting)}
}

// reshapeTx gives the Game the shape, when it differs from its own as typed
// (NormalizedShape), and answers the document it wrote. A format with no
// shape to write again refuses one.
func reshapeTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, shape *Shape) ([]byte, error) {
	if shape == nil {
		return nil, nil
	}
	return rewriteDocTx(ctx, tx, festID, gameID, func(doc store.GameDoc) ([]byte, []byte, error) {
		reshaper, ok := games.As[games.Reshaper](doc.GameType)
		if !ok {
			return nil, nil, corei18n.User(dopestrings.Default.Host.Games.ErrorShapeNotEditable(games.Label(doc.GameType)))
		}
		spec, sorting := reshaper.Shape(doc.SchemeJSON)
		if NormalizedShape(Shape{Spec: spec, Sorting: sorting}) == NormalizedShape(*shape) {
			return nil, nil, nil
		}
		if _, _, err := ParseShape(*shape); err != nil {
			return nil, nil, err
		}
		return reshaper.Reshape(doc.SchemeJSON, doc.State, shape.Spec, shape.Sorting)
	})
}

// ParseShape reads a Multi game's shape as the host typed it, on the
// creation form or the settings page: a refusal names the field it is for.
func ParseShape(shape Shape) ([]games.MultiGame, []string, error) {
	s := dopestrings.Default
	minigames, err := games.ParseMultiGames(shape.Spec)
	if err != nil {
		return nil, nil, corei18n.User(s.Host.Games.ErrorMinigames(err.Error()))
	}
	sorting, err := games.ParseMultiSorting(minigames, shape.Sorting)
	if err != nil {
		return nil, nil, corei18n.User(s.Host.Games.ErrorMultiSorting(err.Error()))
	}
	return minigames, sorting, nil
}

// rewriteDocTx writes the Game's scheme and document anew: rewrite answers
// both from the stored Game, or nil ones to leave the Game as it is. It
// answers the document written, nil when it wrote none.
func rewriteDocTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, rewrite func(doc store.GameDoc) (scheme, state []byte, err error)) ([]byte, error) {
	doc, err := store.LoadGameDoc(ctx, tx, festID, gameID)
	if err != nil {
		return nil, err
	}
	schemeJSON, stateJSON, err := rewrite(doc)
	if err != nil || schemeJSON == nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `update games set scheme_json = ?, updated_at = ? where id = ? and fest_id = ?`,
		string(schemeJSON), util.UtcNow(), gameID, festID); err != nil {
		return nil, err
	}
	if err := flatgame.SetStateTx(ctx, tx, festID, gameID, string(stateJSON)); err != nil {
		return nil, err
	}
	return stateJSON, nil
}

// loadStoredSettingsTx reads what a save compares with. A Game that is not in
// the fest is sql.ErrNoRows, which both the form and the JSON twin answer with
// a 404.
func loadStoredSettingsTx(ctx context.Context, tx *sql.Tx, festID, gameID int64) (storedSettings, error) {
	var stored storedSettings
	var hidden string
	if err := tx.QueryRowContext(ctx, `
select game_type, coalesce(scheme_dsl, ''), coalesce(hidden_divisions, '') from games where id = ? and fest_id = ?`,
		gameID, festID).Scan(&stored.gameType, &stored.schemeDSL, &hidden); err != nil {
		return storedSettings{}, err
	}
	stored.hidden = store.ParseHiddenDivisions(hidden)
	return stored, nil
}

// writeHiddenDivisionsTx saves the Divisions the Game hides, if the Settings
// say anything about them.
func writeHiddenDivisionsTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, g Settings, stored storedSettings) error {
	var hidden []string
	switch {
	case g.ShownDivisions != nil:
		offered, err := OfferedDivisions(ctx, tx, festID, gameID, stored.gameType)
		if err != nil {
			return err
		}
		hidden = HiddenAfterShown(offered, stored.hidden, *g.ShownDivisions)
	case g.HiddenDivisions != nil:
		hidden = *g.HiddenDivisions
	default:
		return nil
	}
	_, err := tx.ExecContext(ctx, `update games set hidden_divisions = ? where id = ? and fest_id = ?`,
		store.HiddenDivisionsValue(roster.CleanDivisions(hidden)), gameID, festID)
	return err
}

// HiddenAfterShown is the Divisions a Game hides once the host has ticked the
// shown ones: every offered one not ticked, and every one hidden before that is
// not offered now, so a Flag no team carries for a while stays hidden when it
// comes back.
func HiddenAfterShown(offered, hiddenBefore, shown []string) []string {
	ticked := roster.CleanDivisions(shown)
	var hidden []string
	for _, d := range offered {
		if !slices.Contains(ticked, d) {
			hidden = append(hidden, d)
		}
	}
	for _, d := range hiddenBefore {
		if !slices.Contains(offered, d) {
			hidden = append(hidden, d)
		}
	}
	return roster.CleanDivisions(hidden)
}

// OfferedDivisions is the Divisions a Game of this format offers to look at:
// those of the teams it plays (roster.GameDivisions) for a format whose
// results carry the chips (games.Definition.Divisions), and none for the rest.
func OfferedDivisions(ctx context.Context, q store.Queryer, festID, gameID int64, gameType string) ([]string, error) {
	if def, ok := games.Lookup(gameType); !ok || !def.Divisions {
		return nil, nil
	}
	return roster.GameDivisions(ctx, q, festID, gameID)
}

// freeSlugTx checks a slug the host typed: well formed, and no other Game of
// the fest using it. An empty one clears the slug (nil).
func freeSlugTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, raw string) (any, error) {
	s := dopestrings.Default
	slug := strings.TrimSpace(raw)
	if slug == "" {
		return nil, nil
	}
	if err := util.ValidateSlug(slug); err != nil {
		return nil, corei18n.User(s.Host.Games.ErrorSlugInvalid(err.Error()))
	}
	var count int
	if err := tx.QueryRowContext(ctx, `
select count(*) from games where fest_id = ? and slug = ? and id <> ?`, festID, slug, gameID).Scan(&count); err != nil {
		return nil, err
	}
	if count > 0 {
		return nil, corei18n.User(s.Host.Games.ErrorSlugTaken())
	}
	return slug, nil
}

// ClearGameTx resets a Game to its just-created state (gamebuild.Clear),
// keeping its id, code, slug and title so its URLs stay valid. If it is the
// active Game, the active bout moves to its first.
func ClearGameTx(ctx context.Context, tx *sql.Tx, festID, gameID int64) (core.FestWrite, error) {
	firstMatchCode, err := gamebuild.Clear(ctx, tx, festID, gameID)
	if err != nil {
		return core.FestWrite{}, err
	}
	revision, err := festRevisionTx(ctx, tx, festID)
	if err != nil {
		return core.FestWrite{}, err
	}
	return core.FestWrite{Revision: revision, Settled: func(e *core.Engine, _ int64) {
		if e.FestID == festID && e.ActiveGameID == gameID {
			e.ActiveMatchCode = firstMatchCode
		}
	}}, nil
}

// DeleteGameTx deletes one Game of the fest. If it is the active Game, the
// active pointer moves to the fest's first Game left, or to none.
func DeleteGameTx(ctx context.Context, tx *sql.Tx, festID, gameID int64) (core.FestWrite, error) {
	var title string
	if err := tx.QueryRowContext(ctx, `select title from games where id = ? and fest_id = ?`, gameID, festID).Scan(&title); err != nil {
		return core.FestWrite{}, err
	}
	if _, err := tx.ExecContext(ctx, `delete from games where id = ? and fest_id = ?`, gameID, festID); err != nil {
		return core.FestWrite{}, err
	}
	var nextGameID sql.NullInt64
	var nextMatchCode sql.NullString
	if err := tx.QueryRowContext(ctx, `
select g.id, coalesce((
  select m.code from matches m where m.game_id = g.id order by m.position, m.id limit 1
), '')
from games g
where g.fest_id = ?
order by g.position, g.id
limit 1`, festID).Scan(&nextGameID, &nextMatchCode); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return core.FestWrite{}, err
	}
	return core.FestWrite{
		Event:   "game:delete",
		Payload: map[string]any{"gameID": gameID, "title": title},
		Settled: func(e *core.Engine, _ int64) {
			if e.FestID != festID || e.ActiveGameID != gameID {
				return
			}
			e.ActiveGameID, e.ActiveMatchCode = nextGameID.Int64, nextMatchCode.String
		},
	}, nil
}

// DeleteFestTx deletes a fest its creator asks to delete. sql.ErrNoRows says
// there is no such fest of theirs.
func DeleteFestTx(ctx context.Context, tx *sql.Tx, festID, creatorID int64) (core.FestWrite, error) {
	result, err := tx.ExecContext(ctx, `delete from fests where id = ? and created_by = ?`, festID, creatorID)
	if err != nil {
		return core.FestWrite{}, err
	}
	if affected, _ := result.RowsAffected(); affected == 0 {
		return core.FestWrite{}, sql.ErrNoRows
	}
	return core.FestWrite{Settled: func(e *core.Engine, _ int64) {
		if e.FestID == festID {
			e.FestID, e.ActiveGameID, e.ActiveMatchCode = 0, 0, ""
		}
	}}, nil
}

// festExistsTx returns sql.ErrNoRows when there is no fest festID.
func festExistsTx(ctx context.Context, tx *sql.Tx, festID int64) error {
	var exists int
	if err := tx.QueryRowContext(ctx, `select count(*) from fests where id = ?`, festID).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 {
		return sql.ErrNoRows
	}
	return nil
}

func festRevisionTx(ctx context.Context, tx *sql.Tx, festID int64) (int64, error) {
	var revision int64
	err := tx.QueryRowContext(ctx, `select revision from fests where id = ?`, festID).Scan(&revision)
	return revision, err
}

func bumpTx(ctx context.Context, tx *sql.Tx, festID int64, event string, payload any) (int64, error) {
	return festwrite.BumpFestRevisionTx(ctx, tx, festID, event, util.MustJSON(payload))
}
