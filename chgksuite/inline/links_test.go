package inline

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

// The cases are shared with the browser's copy (xy/jstest/namedlinks.test.js).
func TestNamedLinks(t *testing.T) {
	raw, err := os.ReadFile("testdata/named_links.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		In    string      `json:"in"`
		Links [][2]string `json:"links"`
		Plain string      `json:"plain"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		var got, runs [][2]string
		for _, l := range NamedLinks(c.In) {
			got = append(got, [2]string{l.Text, l.URL})
		}
		for _, r := range Parse(c.In, true) {
			if r.Href != "" {
				runs = append(runs, [2]string{r.Text, r.Href})
			}
		}
		if !slices.Equal(got, c.Links) || !slices.Equal(runs, c.Links) {
			t.Errorf("%q: found %q, parsed %q, want %q", c.In, got, runs, c.Links)
		}
		if plain := UnwrapLinks(c.In); plain != c.Plain {
			t.Errorf("%q: unwrapped to %q", c.In, plain)
		}
		if !slices.Equal(Parse(c.In, false), Parse4sElem(c.In)) {
			t.Errorf("%q: a question must not read named links", c.In)
		}
	}
}

func TestNamedLinkInsideEmphasis(t *testing.T) {
	want := []Run{{}, {Kind: "italic", Text: "см. "}, {Kind: "hyperlink", Text: "тут", Href: "https://a.ru/b_c"}, {Kind: "italic", Text: " да"}, {}}
	if got := Parse("_см. (url тут|https://a.ru/b_c) да_", true); !slices.Equal(got, want) {
		t.Errorf("got %+v", got)
	}
}
