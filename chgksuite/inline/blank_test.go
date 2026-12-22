package inline

import (
	"strings"
	"testing"
)

// A blank to fill in is written as underscores, and it is text, not emphasis.
func TestUnderscoreBlanksStayText(t *testing.T) {
	for _, s := range []string{"например ___ed, da--ed", "_", "__", "впишите ___"} {
		var b strings.Builder
		for _, r := range Parse4sElem(s) {
			b.WriteString(r.Text)
		}
		if b.String() != s {
			t.Errorf("%q came out as %q", s, b.String())
		}
	}
}
