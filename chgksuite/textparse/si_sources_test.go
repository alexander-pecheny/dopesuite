package textparse

import (
	"os"
	"reflect"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/docxread"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

// These are chgksuite's tests/test_si_sources.py and test_question_form.py
// cases that need no document built on the fly.

func firstQuestion(t *testing.T, doc fsource.Doc) *fsource.Question {
	t.Helper()
	for _, p := range doc {
		if q, ok := p.Content.(*fsource.Question); ok && p.Type == "Question" {
			return q
		}
	}
	t.Fatal("no question")
	return nil
}

func TestSISourcesFromLinkedLabels(t *testing.T) {
	raw, err := os.ReadFile("testdata/si_links_in_fields.docx")
	if err != nil {
		t.Fatal(err)
	}
	text, _, err := docxread.ToText(raw, docxread.Options{HeadingMarkers: true, PreserveListStart: true})
	if err != nil {
		t.Fatal(err)
	}
	doc := ParseSI(text, SIOptions{})
	var answers []string
	var sources []any
	var qs []*fsource.Question
	for _, p := range doc {
		if q, ok := p.Content.(*fsource.Question); ok && p.Type == "Question" {
			qs = append(qs, q)
			answers = append(answers, q.Get("answer").(string))
			sources = append(sources, q.Get("source"))
		}
	}
	wantAnswers := []string{"Времена года", "Бесконечное лето", "Весна священная", "Зима близко", "Что случилось осенью"}
	if !reflect.DeepEqual(answers, wantAnswers) {
		t.Errorf("answers = %q", answers)
	}
	wantSources := []any{
		"https://w.wiki/FqGv",
		"https://w.wiki/FqJH",
		[]any{"https://w.wiki/FxT8", "https://ru.wikipedia.org/wiki/Пример"},
		"https://w.wiki/FqHD",
		"https://seance.ru/articles/fransois-ozon-2025",
	}
	if !reflect.DeepEqual(sources, wantSources) {
		t.Errorf("sources = %#v", sources)
	}
	if got := qs[2].Get("zachet"); got != "Священная весна" {
		t.Errorf("zachet = %q", got)
	}
	composed := fsource.ComposeGame(doc, fsource.NumbersAll, "si")
	if again := fsource.ComposeGame(fsource.Parse(composed, "si"), fsource.NumbersAll, "si"); again != composed {
		t.Errorf("4s does not round-trip:\n%s\n---\n%s", composed, again)
	}
}

func TestSIInlineSourcesKeepExplicitSources(t *testing.T) {
	q := firstQuestion(t, ParseSI("Тема: Пример\n10. Вопрос https://example.org/question?\n"+
		"Ответ: Ответ (https://example.org/a_(b)).\n"+
		"Зачёт: Вариант (https://example.org/a_(b)).\n"+
		"Комментарий: Текст (https://example.org/c), продолжение.\n"+
		"Ещё https://example.org/d\n"+
		"Источники:\n1. Книга.\n2. https://example.org/c", SIOptions{}))
	for field, want := range map[string]any{
		"question": "Вопрос https://example.org/question?",
		"answer":   "Ответ.",
		"zachet":   "Вариант.",
		"comment":  "Текст, продолжение.\nЕщё",
		"source":   []any{"Книга.", "https://example.org/c", "https://example.org/a_(b)", "https://example.org/d"},
	} {
		if got := q.Get(field); !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %#v, want %#v", field, got, want)
		}
	}
}

func TestSILinkedHeadingLabel(t *testing.T) {
	doc := ParseSI("Тема 1. Пример\n"+
		"Комментарий к теме: Текст (https://example.org/theme)\n"+
		"10. Вопрос?\n$$H3$$ Ответ (https://example.org/a): Ответ.\n"+
		"20. Второй вопрос?\nОтвет: Другой ответ.", SIOptions{})
	var qs []*fsource.Question
	themeComment := false
	for _, p := range doc {
		if q, ok := p.Content.(*fsource.Question); ok && p.Type == "Question" {
			qs = append(qs, q)
		}
		if p.Type == "comment" && p.Content == "Текст (https://example.org/theme)" {
			themeComment = true
		}
	}
	if !themeComment {
		t.Error("the theme's comment lost its link")
	}
	if qs[0].Get("answer") != "Ответ." || qs[0].Get("source") != "https://example.org/a" {
		t.Errorf("first question: %v / %v", qs[0].Get("answer"), qs[0].Get("source"))
	}
	if qs[1].Has("source") {
		t.Error("second question got a source")
	}
}

func TestSIAnswerURLs(t *testing.T) {
	for answer, want := range map[string]string{
		"https://example.org/answer_path":                      "https://example.org/answer_path",
		"https://example.org/answer_path (или название сайта)": "https://example.org/answer_path (или название сайта)",
		"https://example.org/a, https://example.org/b":         "https://example.org/a, https://example.org/b",
		"Текст\nhttps://example.org/b":                         "Текст",
	} {
		q := firstQuestion(t, ParseSI("10. Вопрос?\nОтвет: "+answer, SIOptions{}))
		if got := q.Get("answer"); got != want {
			t.Errorf("answer %q → %q, want %q", answer, got, want)
		}
	}
}

func TestSICommentSourceExtraction(t *testing.T) {
	for _, c := range []struct {
		comment, want string
		source        any
	}{
		{"(img https://example.org/pic.png)", "(img https://example.org/pic.png)", nil},
		{"Текст «https://example.org/path» и ещё.", "Текст «https://example.org/path» и ещё.", "https://example.org/path"},
		{"Текст [https://example.org/path] и ещё.", "Текст [https://example.org/path] и ещё.", "https://example.org/path"},
		{"Текст https://example.org/path!", "Текст!", "https://example.org/path"},
	} {
		q := firstQuestion(t, ParseSI("10. Вопрос?\nОтвет: Ответ.\nКомментарий: "+c.comment, SIOptions{}))
		if got := q.Get("comment"); got != c.want {
			t.Errorf("comment %q → %q, want %q", c.comment, got, c.want)
		}
		if got := q.Get("source"); !reflect.DeepEqual(got, c.source) {
			t.Errorf("comment %q: source %#v, want %#v", c.comment, got, c.source)
		}
	}
}

func TestSIForm(t *testing.T) {
	q := firstQuestion(t, ParseSI("Тема 1. Пример\n20. Столицей Франции является ЭТОТ ГОРОД.\nФОРМА: в ответе одно слово\nОтвет: Париж.", SIOptions{}))
	if got := q.Get("form"); got != "в ответе одно слово" {
		t.Errorf("form = %#v", got)
	}
	if keys := q.Keys(); !reflect.DeepEqual(keys, []string{"number", "question", "form", "answer"}) {
		t.Errorf("keys = %q", keys)
	}
}
