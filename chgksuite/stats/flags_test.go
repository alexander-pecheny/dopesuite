package stats

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

// chgksuite's test_export_tournament_stats: two tournaments, a question range,
// the teams named under one taker, and --rating_flags with a repeat, a blank
// and a flag no team has.
func TestFlags(t *testing.T) {
	type flag struct {
		ShortName string `json:"shortName"`
	}
	type row struct {
		Mask    *string `json:"mask"`
		Current struct {
			Name string `json:"name"`
		} `json:"current"`
		Flags []flag `json:"flags"`
	}
	mk := func(name string, mask *string, flags ...string) row {
		r := row{Mask: mask}
		r.Current.Name = name
		for _, f := range flags {
			r.Flags = append(r.Flags, flag{f})
		}
		return r
	}
	s := func(v string) *string { return &v }
	tournaments := map[string][]row{
		"11": {mk("Alpha", s("010"), "М", "ШС"), mk("Beta", s("011"), "М"), mk("Hidden", nil, "ШС", "Н")},
		"12": {mk("Gamma", s("000"), "ШС"), mk("Delta", s("010"), "Д")},
	}
	for _, c := range []struct {
		flags    []string
		want     [2]string
		warnings int
	}{
		{[]string{"М", "ШС", "Ю"}, [2]string{
			"Взятия М: 2/2 (100%)\nВзятия ШС: 1/2 (50%) (Alpha)\nВзятия: 3/4 (75%)",
			"Взятия М: 1/2 (50%) (Beta)\nВзятия ШС: 0/2 (0%)\nВзятия: 1/4 (25%)",
		}, 1},
		{[]string{"Н", "Ю"}, [2]string{"Взятия: 3/4 (75%)", "Взятия: 1/4 (25%)"}, 2},
		{nil, [2]string{"Взятия: 3/4 (75%)", "Взятия: 1/4 (25%) (Beta)"}, 0},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if got := r.URL.Query().Get("includeTeamFlags"); (got == "1") != (c.flags != nil) {
				t.Errorf("includeTeamFlags=%q with flags %v", got, c.flags)
			}
			id := strings.Split(r.URL.Path, "/")[2]
			_ = json.NewEncoder(w).Encode(tournaments[id])
		}))
		results, err := fetchFrom(context.Background(), srv.URL, "11,12", c.flags != nil)
		srv.Close()
		if err != nil {
			t.Fatal(err)
		}
		doc := fsource.Parse("? Первый\n! Ответ\n/ Исходный текст\n\n? Второй\n! Ответ\n", "chgk")
		o := DefaultOptions()
		o.QuestionRange, o.TeamNamingThreshold, o.Flags = "2-3", 1, c.flags
		warnings, err := Add(doc, results, o)
		if err != nil {
			t.Fatal(err)
		}
		got := fsource.Compose(doc, fsource.NumbersNone)
		want := "? Первый\n! Ответ\n/ Исходный текст\n" + c.want[0] + "\n\n? Второй\n! Ответ\n/ " + c.want[1] + "\n\n"
		if got != want {
			t.Errorf("flags %v:\n%s\nwant\n%s", c.flags, got, want)
		}
		if len(warnings) != c.warnings {
			t.Errorf("flags %v: warnings %v", c.flags, warnings)
		}
	}
}
