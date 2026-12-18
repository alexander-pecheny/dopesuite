package textparse

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

// questionsPerStage is how many questions each stage of the championship has.
const questionsPerStage = 36

// russianLabelsList names the packages that need Options.RussianLabels.
const russianLabelsList = "testdata/translations/russian_labels.list"

// TestTranslations reads the Open synchronous championship's packages as
// translated into other languages (testdata/translations, the text docxread
// extracts from each .docx, named season_stage.language.txt). Each must come
// out as its .canon and hold every question of its stage. The packages in
// russianLabelsList are read with the Russian labels, and must come out
// differently without them.
func TestTranslations(t *testing.T) {
	files, _ := filepath.Glob("testdata/translations/*.txt")
	if len(files) == 0 {
		t.Fatal("no translations")
	}
	russian := russianLabelled(t)
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".txt")
		lang := name[strings.LastIndex(name, ".")+1:]
		t.Run(name, func(t *testing.T) {
			text, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			opts := Options{Language: lang, RussianLabels: russian[name]}
			got := fsource.Compose(Parse(string(text), opts), fsource.NumbersDefault)
			if opts.RussianLabels {
				opts.RussianLabels = false
				if fsource.Compose(Parse(string(text), opts), fsource.NumbersDefault) == got {
					t.Errorf("listed in %s, but reads the same without the Russian labels", russianLabelsList)
				}
			}
			if n := strings.Count("\n"+got, "\n? "); n != questionsPerStage {
				t.Errorf("%d questions, want %d", n, questionsPerStage)
			}
			canon := strings.TrimSuffix(f, ".txt") + ".canon"
			if *update {
				if err := os.WriteFile(canon, []byte(got), 0o644); err != nil {
					t.Fatal(err)
				}
				return
			}
			want, err := os.ReadFile(canon)
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("mismatch:\n%s", firstDiff(string(want), got))
			}
		})
	}
}

// russianLabelled reads russianLabelsList: one package name a line, # for a comment.
func russianLabelled(t *testing.T) map[string]bool {
	data, err := os.ReadFile(russianLabelsList)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
			names[line] = true
		}
	}
	return names
}
