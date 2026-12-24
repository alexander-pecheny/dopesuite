package tg

import "testing"

func TestNamedLink(t *testing.T) {
	f := &formatter{links: true}
	got, err := f.format("(url Имя_1|https://a.ru/x_y)")
	if want := `<a href="https://a.ru/x_y">Имя&#95;1</a>`; err != nil || got != want {
		t.Errorf("got %q, %v; want %q", got, err, want)
	}
}
