package main

import (
	"regexp"
	"testing"
)

// chgksuite-app reads both languages out of this message (askLanguage in
// chgksuite-app/shell/classic.js), with this pattern.
func TestWrongLanguageNamesBoth(t *testing.T) {
	m := regexp.MustCompile(`the labels are in (\S+), not (\S+);`).FindStringSubmatch(wrongLanguageError{"ru", "ua"}.Error())
	if m == nil || m[1] != "ru" || m[2] != "ua" {
		t.Fatalf("got %v", m)
	}
}
