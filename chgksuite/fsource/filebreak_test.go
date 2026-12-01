package fsource

import (
	"encoding/json"
	"math/rand"
	"testing"
)

// The cases of chgksuite's test_filebreak.py that are about the structure.

const (
	fbHeader = "### Пакет\n#EDITOR Иван\n#PREAMBLE Общая преамбула.\n\n"
	fbQ1     = "№ 20\n? Первый\n! Ответ один\n\n"
	fbQ2     = "№ 50\n? Второй\n! Ответ два\n\n"
)

func js(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func questionsOf(d Doc, field string) []any {
	var out []any
	for _, el := range d {
		if q, ok := el.Content.(*Question); ok && el.Type == "Question" {
			out = append(out, q.Get(field))
		}
	}
	return out
}

func TestFileBreakBoundariesAndRoundTrip(t *testing.T) {
	doc := Parse("(FILEBREAK)\n"+fbHeader+fbQ1+"(FILEBREAK)\n(FILEBREAK)\n"+fbQ2+"(FILEBREAK)", "si")
	parts := SplitFiles(doc)
	if len(parts) != 2 {
		t.Fatalf("%d parts, want 2", len(parts))
	}
	for i, p := range parts {
		if got, want := js(t, p[:3]), js(t, doc[1:4]); got != want {
			t.Errorf("part %d opens %s, want %s", i, got, want)
		}
	}
	if got := js(t, append(questionsOf(parts[0], "number"), questionsOf(parts[1], "number")...)); got != `["20","50"]` {
		t.Errorf("numbers %s", got)
	}
	if got, want := js(t, Parse(ComposeGame(doc, NumbersAll, "si"), "si")), js(t, doc); got != want {
		t.Errorf("round trip:\n%s\nwant\n%s", got, want)
	}
}

func TestFileBreakChangingHeaders(t *testing.T) {
	text := fbHeader + fbQ1 + "#EDITOR Пётр\n#PREAMBLE Новая преамбула.\n\n(FILEBREAK)\n" +
		fbQ2 + "### Будущий пакет\n\n(FILEBREAK)\n" + fbQ1
	parts := SplitFiles(Parse(text, "si"))
	if got, want := js(t, parts[1][:3]), `[["heading","Пакет"],["editor","Пётр"],["preamble","Новая преамбула."]]`; got != want {
		t.Errorf("part 2 opens %s, want %s", got, want)
	}
	if got, want := js(t, parts[2][:3]), `[["editor","Пётр"],["preamble","Новая преамбула."],["heading","Будущий пакет"]]`; got != want {
		t.Errorf("part 3 opens %s, want %s", got, want)
	}
}

func TestFileBreakDropsIncompleteQuestion(t *testing.T) {
	parts := SplitFiles(Parse(fbQ1+"? Incomplete\n(FILEBREAK)\n"+fbQ2, "si"))
	if got := js(t, questionsOf(parts[1], "question")); got != `["Второй"]` {
		t.Errorf("part 2 questions %s", got)
	}
}

func TestFileBreakTrailingRecordsStayInLastPart(t *testing.T) {
	got := js(t, SplitFiles(Parse(fbHeader+fbQ1+"(FILEBREAK)\n# Credits\n(FILEBREAK)\n", "si")))
	want := js(t, []Doc{Parse(fbHeader+fbQ1+"# Credits\n", "si")})
	if got != want {
		t.Errorf("got %s\nwant %s", got, want)
	}
}

func TestFileBreakWithTextIsAContinuation(t *testing.T) {
	parts := SplitFiles(Parse("? First\n(FILEBREAK) belongs here\n! Answer", "si"))
	if len(parts) != 1 {
		t.Fatalf("%d parts", len(parts))
	}
	if got := js(t, questionsOf(parts[0], "question")); got != `["First\n(FILEBREAK) belongs here"]` {
		t.Errorf("question %s", got)
	}
}

func TestRandomizedQuestionsKeepTheirPart(t *testing.T) {
	doc := Parse(fbHeader+"? First\n! Answer\n\n? Second\n! Answer\n(FILEBREAK)\n? Third\n! Answer", "si")
	Randomize(doc, rand.New(rand.NewSource(1)))
	parts := SplitFiles(doc)
	if got := js(t, []any{parts[0][0].Type, parts[0][1].Type, parts[0][2].Type}); got != `["heading","editor","preamble"]` {
		t.Errorf("part 1 opens %s", got)
	}
	if got := js(t, questionsOf(parts[1], "question")); got != `["Third"]` {
		t.Errorf("part 2 %s", got)
	}
	if got := js(t, questionsOf(parts[1], "number")); got != `[3]` {
		t.Errorf("part 2 numbered %s", got)
	}
}

// "&" opens the form only in SI and troika; elsewhere it stays text, and
// compose escapes a line of a field that would read as the form.
func TestFormMarker(t *testing.T) {
	si := Parse("? Вопрос\n& !!Подсказка~ведущему одно слово\n! Ответ\n/ Комментарий\n\\& не форма", "si")
	q := si[0].Content.(*Question)
	if q.Get("form") != "одно слово" || q.Get("comment") != "Комментарий\n& не форма" || q.Get("overrides").(map[string]string)["form"] != "Подсказка ведущему" {
		t.Errorf("si: %s", js(t, si))
	}
	src := ComposeGame(si, NumbersNone, "si")
	if want := "? Вопрос\n& !!Подсказка~ведущему одно слово\n! Ответ\n/ Комментарий\n\\& не форма\n\n"; src != want {
		t.Errorf("compose %q, want %q", src, want)
	}
	chgk := Parse("? Вопрос\n& не форма\n! Ответ", "chgk")
	if got := chgk[0].Content.(*Question).Get("question"); got != "Вопрос\n& не форма" {
		t.Errorf("chgk question %q", got)
	}
}
