package tg

import (
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
)

func TestHandoutImgBracketForms(t *testing.T) {
	re := handoutImgRe(i18n.LabelsForOrDefault("ru", ""))
	const want = "\x00img:a.jpg\x00"
	for _, s := range []string{"[Раздаточный материал: \x00img:a.jpg\x00]", "[\nРаздаточный материал: \x00img:a.jpg\x00]", "[раздаточный материал: \x00img:a.jpg\x00]"} {
		if got := re.ReplaceAllString(s, "$1"); got != want {
			t.Errorf("%q: %q, want %q", s, got, want)
		}
	}
}
