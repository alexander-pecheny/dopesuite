package textparse

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
)

// TestLikelyLanguageKeepsTheRightOne: no translated package and no Russian one
// in the corpus is taken for another language.
func TestLikelyLanguageKeepsTheRightOne(t *testing.T) {
	translations, _ := filepath.Glob("testdata/translations/*.txt")
	russian, _ := filepath.Glob("../corpus/testdata/docxread/*.dtxt")
	for _, f := range append(translations, russian...) {
		lang := i18n.DefaultLanguage
		if name := strings.TrimSuffix(filepath.Base(f), ".txt"); strings.HasSuffix(f, ".txt") {
			lang = name[strings.LastIndex(name, ".")+1:]
		}
		text, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if got := LikelyLanguage(string(text), lang); got != "" {
			t.Errorf("%s in %s: looks like %s", filepath.Base(f), lang, got)
		}
	}
}

// TestLikelyLanguageNamesTheRightOne: a package parsed in the wrong language
// is recognised, for every pair of languages whose labels differ. A language
// that reads the package as fully as its own will do: by reads by_tar's labels.
func TestLikelyLanguageNamesTheRightOne(t *testing.T) {
	const questions = 5
	for _, written := range i18n.Languages() {
		labels, err := i18n.LabelsFor(written, "")
		if err != nil {
			t.Fatal(err)
		}
		var b strings.Builder
		for range questions {
			b.WriteString(questionLine(written, labels.Field("question")) + "\nText.\n" + labels.Field("answer") + ": 42.\n\n")
		}
		lines := splitLines(b.String())
		full := labelLines(lines, written)
		for _, chosen := range i18n.Languages() {
			got := LikelyLanguage(b.String(), chosen)
			switch {
			case chosen == written && got != "":
				t.Errorf("%s package in %s: looks like %s", written, chosen, got)
			case labelLines(lines, chosen) == 0 && (got == "" || labelLines(lines, got) != full):
				t.Errorf("%s package in %s: got %q", written, chosen, got)
			}
		}
	}
}
