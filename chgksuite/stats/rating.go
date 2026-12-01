package stats

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"
	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// RatingAPI is the endpoint StatsAdder.get_tournament_results calls.
const RatingAPI = "https://api.rating.chgk.info"

// Fetch reads the results of every tournament in a comma-separated list of
// rating.chgk.info ids — two of them when a synchronous package also ran async.
func Fetch(ctx context.Context, ids string) ([]Result, error) {
	return FetchFrom(ctx, RatingAPI, ids)
}

// FetchFrom is Fetch from another copy of the site's API, which is how a test
// stands one in.
func FetchFrom(ctx context.Context, base, ids string) ([]Result, error) {
	return fetchFrom(ctx, base, ids, false)
}

// FetchWithFlags is Fetch with each team's tournament flags (students,
// schoolchildren…) in Result.Flags, for Options.Flags.
func FetchWithFlags(ctx context.Context, ids string) ([]Result, error) {
	return fetchFrom(ctx, RatingAPI, ids, true)
}

func fetchFrom(ctx context.Context, base, ids string, flags bool) ([]Result, error) {
	var out []Result
	for _, id := range strings.Split(ids, ",") {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		results, err := fetchTournament(ctx, base, id, flags)
		if err != nil {
			return nil, err
		}
		out = append(out, results...)
	}
	return out, nil
}

func fetchTournament(ctx context.Context, base, id string, flags bool) ([]Result, error) {
	url := fmt.Sprintf("%s/tournaments/%s/results.json?includeMasksAndControversials=1", base, id)
	if flags {
		url += "&includeTeamFlags=1"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := (&http.Client{Timeout: time.Minute}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, corei18n.User(chgkstrings.Default.Stats.Rating.Status(id, resp.Status))
	}
	return decodeResults(resp.Body, id)
}

// ratingResult is one team's row in a tournament's results.json.
type ratingResult struct {
	Mask    string `json:"mask"`
	Current struct {
		Name string `json:"name"`
	} `json:"current"`
	Team struct {
		ID int `json:"id"`
	} `json:"team"`
	Flags []struct {
		ShortName string `json:"shortName"`
	} `json:"flags"`
}

func decodeResults(r io.Reader, id string) ([]Result, error) {
	var body []ratingResult
	if err := json.NewDecoder(r).Decode(&body); err != nil {
		return nil, corei18n.User(chgkstrings.Default.Stats.Rating.Decode(id, err.Error()))
	}
	out := make([]Result, 0, len(body))
	for _, r := range body {
		res := Result{TeamID: r.Team.ID, Name: r.Current.Name, Mask: r.Mask}
		for _, f := range r.Flags {
			res.Flags = append(res.Flags, f.ShortName)
		}
		out = append(out, res)
	}
	return out, nil
}
