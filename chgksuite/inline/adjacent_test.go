package inline

import (
	"slices"
	"testing"
)

// Differently styled runs may touch, and seven underscores are italic underline.
func TestAdjacentEmphasis(t *testing.T) {
	for s, want := range map[string][]string{
		"_а___б__":          {"italic:а", "bold:б"},
		"__а___б_":          {"bold:а", "italic:б"},
		"_а_(img x.png)":    {"italic:а", "img: x.png"},
		"_______а_______ б": {"italicunderline:а", ": б"},
		"________а________": {"italicboldunderline:а"},
	} {
		var got []string
		for _, r := range Parse4sElem(s) {
			if r.Text != "" {
				got = append(got, r.Kind+":"+r.Text)
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("%q: got %q, want %q", s, got, want)
		}
	}
}
