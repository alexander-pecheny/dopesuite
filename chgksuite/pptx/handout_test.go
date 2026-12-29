package pptx

import "testing"

func TestHandoutBracketOnItsOwnLine(t *testing.T) {
	e := &exporter{cfg: &Config{}}
	const in = "[\nРаздаточный материал:\nсхема\n]\nЧто это?"
	if got := e.processText(in, true, true, false, false); got != "Что это?" {
		t.Errorf("beside a picture: %q", got)
	}
}
