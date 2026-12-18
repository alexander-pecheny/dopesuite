package inline

import "testing"

// A link is one thing, whether or not it spells out its protocol. The
// underscores in a wiki path are part of the address, not italic markers, and
// an imported source is full of links somebody pasted without the https://
// (issue #82).

func TestProtocollessURLIsOneLink(t *testing.T) {
	runs := Parse4sElem("Источник: en.wikipedia.org/wiki/Dawes_Road_Cemetery.")
	want := []Run{{Kind: "", Text: "Источник: "}, {Kind: "hyperlink", Text: "en.wikipedia.org/wiki/Dawes_Road_Cemetery"}, {Kind: "", Text: "."}}
	if len(runs) != len(want) {
		t.Fatalf("got %#v", runs)
	}
	for i := range want {
		if runs[i].Kind != want[i].Kind || runs[i].Text != want[i].Text {
			t.Errorf("run %d: got %#v, want %#v", i, runs[i], want[i])
		}
	}
	if got := LinkTarget(runs[1].Text); got != "https://en.wikipedia.org/wiki/Dawes_Road_Cemetery" {
		t.Errorf("target %q", got)
	}
}

func TestTextThatOnlyLooksLikeALinkStaysText(t *testing.T) {
	for _, src := range []string{"т.е. так", "mail me@example.com/x", "1.5/2", "example.com без пути"} {
		for _, r := range Parse4sElem(src) {
			if r.Kind == "hyperlink" {
				t.Errorf("%q: %#v", src, r)
			}
		}
	}
}

func TestProtocollessURLIsNotGlued(t *testing.T) {
	const src = "www.example.com/a-b_c и что-то ещё"
	want := "www.example.com/a-b_c и\u00a0что\u2011то ещё"
	if got := ReplaceNoBreak(src, NoBreak{}); got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// The italic markers themselves still work next to a link.
func TestItalicStillParsesBesideAURL(t *testing.T) {
	runs := Parse4sElem("_курсив_ рядом с en.wikipedia.org/wiki/A_B")
	var italic bool
	for _, r := range runs {
		if r.Kind == "italic" && r.Text == "курсив" {
			italic = true
		}
	}
	if !italic {
		t.Errorf("no italic run in %#v", runs)
	}
}
