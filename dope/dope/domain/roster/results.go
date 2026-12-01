package roster

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	"dope/dope/storage/store"
)

// What happens to the results a renumbering touches (ADR-0038). Hosts mostly
// type the number printed on a team's blank, so when the numbers were given
// to the wrong teams the results are right for their numbers and must stay
// there; when a team really took a new number, its results go with it. Only
// the host knows which, so a write that renumbers a Game holding results for
// a number it changes asks, unless it was told.

// Before that, a renumbering of a Game asks about the Games that follow it
// (that read their teams from it), whose numbers would change too: hosts mostly mean one
// Game. Followers says whether those keep their numbers, pinned as number
// overrides of their own, or change with it.

// Followers is the host's answer for the Games that follow a renumbered one.
type Followers string

const (
	// FollowersAsk refuses the write with the followers whose numbers change.
	FollowersAsk Followers = ""
	// FollowersKeep pins the followers' numbers as they are.
	FollowersKeep Followers = "keep"
	// FollowersFollow lets them change with the Game.
	FollowersFollow Followers = "follow"
)

// ParseFollowers reads the answer a request carries; anything else asks.
func ParseFollowers(value string) Followers {
	return parseAnswer(value, FollowersKeep, FollowersFollow)
}

// parseAnswer is value if it is one of the answers, else the empty one,
// which asks.
func parseAnswer[T ~string](value string, answers ...T) T {
	for _, answer := range answers {
		if string(answer) == value {
			return answer
		}
	}
	return ""
}

// Results is the host's answer: where the results of a renumbered team go.
type Results string

const (
	// ResultsAsk refuses the write with the Games that need an answer.
	ResultsAsk Results = ""
	// ResultsNumbers keeps every result with the number it was entered under.
	ResultsNumbers Results = "numbers"
	// ResultsTeams moves a team's results to its new number.
	ResultsTeams Results = "teams"
)

// ParseResults reads the answer a request carries; anything else asks.
func ParseResults(value string) Results {
	return parseAnswer(value, ResultsNumbers, ResultsTeams)
}

type resultsKey struct{}

type resultsChoice struct {
	mode      Results
	games     []ResultsGame
	follow    Followers
	followers []ResultsGame
}

// WithResults makes the writes under ctx follow the host's answers, or ask
// for them (FollowersAsk, ResultsAsk). check, called before the write
// commits, refuses it when a renumbering needed an answer it did not have,
// the followers' first. A write without it moves results with their teams
// and lets followers change, as a renumbering always did.
func WithResults(ctx context.Context, follow Followers, mode Results) (context.Context, func() error) {
	choice := &resultsChoice{mode: mode, follow: follow}
	return context.WithValue(ctx, resultsKey{}, choice), func() error {
		if len(choice.followers) > 0 {
			return &ResultsNeeded{Followers: choice.followers}
		}
		if len(choice.games) == 0 {
			return nil
		}
		return &ResultsNeeded{Games: choice.games}
	}
}

// AnsweredTx runs write under the host's answers (WithResults) and refuses
// it when a renumbering needed an answer it did not have. It answers the
// documents the write rewrote.
func AnsweredTx(ctx context.Context, tx *sql.Tx, follow Followers, mode Results, write func(ctx context.Context, tx *sql.Tx) ([]GameStateBroadcast, error)) ([]GameStateBroadcast, error) {
	ctx, check := WithResults(ctx, follow, mode)
	updates, err := write(ctx, tx)
	if err == nil {
		err = check()
	}
	if err != nil {
		return nil, err
	}
	return updates, nil
}

// followersMode is the answer for a Game that follows a renumbered one and
// would change its numbers: FollowersAsk notes the Game and the write must
// not fold it.
func followersMode(ctx context.Context, game ResultsGame) Followers {
	choice, ok := ctx.Value(resultsKey{}).(*resultsChoice)
	if !ok {
		return FollowersFollow
	}
	return noteAsked(choice.follow, &choice.followers, game)
}

// noteAsked is the answer given, noting the Game when there is none.
func noteAsked[T ~string](answer T, asked *[]ResultsGame, game ResultsGame) T {
	if answer == "" {
		*asked = append(*asked, game)
	}
	return answer
}

// resultsMode is the answer for a Game the write renumbers where it holds
// results: ResultsAsk notes the Game and the write must not fold it.
func resultsMode(ctx context.Context, game ResultsGame) Results {
	choice, ok := ctx.Value(resultsKey{}).(*resultsChoice)
	if !ok {
		return ResultsTeams
	}
	return noteAsked(choice.mode, &choice.games, game)
}

// ResultsNeeded refuses a renumbering of Games that hold results for numbers
// it changes, until the host says where those results go.
type ResultsNeeded struct {
	Games     []ResultsGame
	Followers []ResultsGame
}

// ResultsGame is a Game a renumbering touches the results of.
type ResultsGame struct {
	ID    int64
	Title string
}

func (e *ResultsNeeded) Error() string {
	return "results need a choice: " + strings.Join(e.Titles(0), ", ")
}

// Titles is the Games' titles but the one the host is on (0: none).
func (e *ResultsNeeded) Titles(except int64) []string {
	out := []string{}
	for _, game := range e.Games {
		if game.ID != except {
			out = append(out, game.Title)
		}
	}
	return out
}

// JSON is the refusal as a page reads it: the other Games it touches, which
// the question names, the Game the host is on left out.
func (e *ResultsNeeded) JSON(except int64) string {
	if len(e.Followers) > 0 {
		titles := make([]string, len(e.Followers))
		for i, game := range e.Followers {
			titles[i] = game.Title
		}
		raw, _ := json.Marshal(map[string]any{"followersChoice": titles})
		return string(raw)
	}
	raw, _ := json.Marshal(map[string]any{"resultsChoice": e.Titles(except)})
	return string(raw)
}

// touches says a renumbering changes a number the Game holds results for:
// the number a team leaves or the one it takes.
func touches(remap map[int]int, doc store.GameDoc) bool {
	if len(remap) == 0 {
		return false
	}
	entered := map[int]bool{}
	for _, seat := range enteredSeats(doc) {
		entered[int(seat.Number)] = true
	}
	for old, next := range remap {
		if entered[old] || entered[next] {
			return true
		}
	}
	return false
}

// askResults is the host's answer for a Game a write renumbers where it
// holds results, by the Game's title.
func askResults(ctx context.Context, q store.Queryer, gameID int64) (Results, error) {
	game, err := resultsGame(ctx, q, gameID)
	if err != nil {
		return ResultsAsk, err
	}
	return resultsMode(ctx, game), nil
}

func resultsGame(ctx context.Context, q store.Queryer, gameID int64) (ResultsGame, error) {
	title, err := gameTitle(ctx, q, gameID)
	return ResultsGame{ID: gameID, Title: title}, err
}

func gameTitle(ctx context.Context, q store.Queryer, gameID int64) (string, error) {
	var title string
	err := q.QueryRowContext(ctx, `select title from games where id = ?`, gameID).Scan(&title)
	return title, err
}
