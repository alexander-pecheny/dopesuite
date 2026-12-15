package textparse

import (
	"reflect"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
)

// multipartHeadings are, per language, headings of duplets and blitzes.
var multipartHeadings = map[string][]string{
	"ru":     {"Дуплет.", "Блиц."},
	"ua":     {"Дуплет.", "Бліц.", "Блиц."},
	"by":     {"Дуплет.", "Бліц."},
	"by_tar": {"Дуплет.", "Бліц."},
	"kz_cyr": {"Дуплет.", "Блиц."},
	"uz_cyr": {"Дуплет.", "Блиц."},
	"uz":     {"Duplet.", "Blits."},
	"en":     {"Duplet.", "Blitz."},
	"az":     {"Duplet.", "Blits."},
	"sr":     {"Dublet.", "Blic."},
	"ro":     {"Duplet.", "Blitz.", "Bliț."},
}

// parseQuestion is the text of the only question in a package that has the
// given question text and an answer.
func parseQuestion(t *testing.T, lang, question string) any {
	t.Helper()
	labels, err := i18n.LabelsFor(lang, "")
	if err != nil {
		t.Fatal(err)
	}
	text := question + "\n\n" + labels.Field("answer") + ": 42\n"
	return firstQuestion(t, Parse(text, Options{Language: lang})).Get("question")
}

// TestMultipartQuestionsBecomeLists: in every language, the numbered parts of
// a duplet or a blitz become a list, with a blank line between them or not.
func TestMultipartQuestionsBecomeLists(t *testing.T) {
	for _, lang := range i18n.Languages() {
		t.Run(lang, func(t *testing.T) {
			if len(multipartHeadings[lang]) == 0 {
				t.Fatalf("no headings for %s", lang)
			}
			for _, heading := range multipartHeadings[lang] {
				got := parseQuestion(t, lang, heading+"\n1) Alpha.\n\n2) Beta.\n3) Gamma.")
				want := []any{heading, []any{"Alpha.", "Beta.", "Gamma."}}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("%s: got %#v, want %#v", heading, got, want)
				}
			}
		})
	}
}

// TestOrdinaryQuestionKeepsItsNumbers: "publicista" holds the Serbian "blic".
func TestOrdinaryQuestionKeepsItsNumbers(t *testing.T) {
	const question = "Publicista: 1) Alpha. 2) Beta."
	if got := parseQuestion(t, "sr", question); got != question {
		t.Errorf("got %#v, want %q", got, question)
	}
}
