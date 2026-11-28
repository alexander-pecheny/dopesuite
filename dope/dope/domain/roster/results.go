package roster

import (
	"context"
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
	switch Results(value) {
	case ResultsNumbers, ResultsTeams:
		return Results(value)
	}
	return ResultsAsk
}

type resultsKey struct{}

type resultsChoice struct {
	mode  Results
	games []string
}

// WithResults makes the writes under ctx follow the host's answer, or ask
// for one (ResultsAsk). check, called before the write commits, refuses it
// when a renumbering needed an answer it did not have. A write without it
// moves results with their teams, as a renumbering always did.
func WithResults(ctx context.Context, mode Results) (context.Context, func() error) {
	choice := &resultsChoice{mode: mode}
	return context.WithValue(ctx, resultsKey{}, choice), func() error {
		if len(choice.games) == 0 {
			return nil
		}
		return &ResultsNeeded{Games: choice.games}
	}
}

// resultsMode is the answer for a Game the write renumbers where it holds
// results: ResultsAsk notes the Game and the write must not fold it.
func resultsMode(ctx context.Context, title string) Results {
	choice, ok := ctx.Value(resultsKey{}).(*resultsChoice)
	if !ok {
		return ResultsTeams
	}
	if choice.mode == ResultsAsk {
		choice.games = append(choice.games, title)
	}
	return choice.mode
}

// ResultsNeeded refuses a renumbering of Games that hold results for numbers
// it changes, until the host says where those results go.
type ResultsNeeded struct {
	Games []string `json:"games"`
}

func (e *ResultsNeeded) Error() string {
	return "results need a choice: " + strings.Join(e.Games, ", ")
}

// JSON is the refusal as the page reads it.
func (e *ResultsNeeded) JSON() string {
	raw, _ := json.Marshal(map[string]any{"resultsChoice": e.Games})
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
	var title string
	if err := q.QueryRowContext(ctx, `select title from games where id = ?`, gameID).Scan(&title); err != nil {
		return ResultsAsk, err
	}
	return resultsMode(ctx, title), nil
}
