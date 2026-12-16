package credits

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// numbered is a question under «Вопрос n», by the author «Автор n».
func numbered(n int) string {
	return fmt.Sprintf("Вопрос %d.\nТекст вопроса.\nОтвет: ответ\nАвтор: Автор %d\n\n", n, n)
}

func numberedRange(from, to int) string {
	var b strings.Builder
	for n := from; n <= to; n++ {
		b.WriteString(numbered(n))
	}
	return b.String()
}

func readWanting(t *testing.T, txt string, want int) *Credits {
	t.Helper()
	got, err := Read("p.txt", []byte(txt), Options{Questions: want})
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func checkShape(t *testing.T, got *Credits, questions int, tours ...[2]int) {
	t.Helper()
	ranges := [][2]int{}
	for _, tour := range got.Tours {
		ranges = append(ranges, [2]int{tour.First, tour.Last})
	}
	if got.Questions != questions || !reflect.DeepEqual(ranges, append([][2]int{}, tours...)) {
		t.Fatalf("%d questions, tours %v; want %d, %v", got.Questions, ranges, questions, tours)
	}
}

// checkOwnAuthors wants every question credited to the author it was written with.
func checkOwnAuthors(t *testing.T, got *Credits, count int) {
	t.Helper()
	if len(got.Authors) != count {
		t.Fatalf("%d authors, want %d: %+v", len(got.Authors), count, got.Authors)
	}
	for _, a := range got.Authors {
		if a.Text != fmt.Sprintf("Автор %d", a.Question) {
			t.Errorf("question %d is credited to %q", a.Question, a.Text)
		}
	}
}

// Question 2 has a typo for its answer («Отвер:»), so the 4s loses it.
func TestAQuestionWithoutAnAnswerMovesNoOther(t *testing.T) {
	txt := "Тур 1\n\n" + numbered(1) + strings.Replace(numbered(2), "Ответ:", "Отвер:", 1) + numbered(3) +
		"Тур 2\n\n" + numberedRange(4, 6)
	got := readWanting(t, txt, 6)
	checkShape(t, got, 6, [2]int{1, 3}, [2]int{4, 6})
	checkOwnAuthors(t, got, 6)
}

// «5. В ответах…» among the host's instructions reads as a question.
func TestInstructionsBeforeQuestionOneAreNotCounted(t *testing.T) {
	txt := "Указания ведущему.\nОтветы: читайте не торопясь.\n\n" + numberedRange(1, 4)
	got := readWanting(t, txt, 4)
	checkShape(t, got, 4)
	checkOwnAuthors(t, got, 4)
}

// With no «Тур 1» its questions are not a warm-up before «Тур 2».
func TestQuestionsBeforeTheOnlyHeadingKeepTheirNumbers(t *testing.T) {
	txt := "Указания ведущему.\nОтветы: читайте не торопясь.\n\n" + numberedRange(1, 3) + "Тур 2\n\n" + numberedRange(4, 6)
	got := readWanting(t, txt, 6)
	checkShape(t, got, 6, [2]int{4, 6})
	checkOwnAuthors(t, got, 6)
}

func TestSpareQuestionsAfterTheLastAreNotCounted(t *testing.T) {
	txt := "Тур 1\n\n" + numberedRange(1, 3) + "Запасной вопрос.\n\nРаздаточный материал:\n[\nкартинка\n]\nТекст.\nОтвет: о\nАвтор: Запасной Автор\n"
	got := readWanting(t, txt, 3)
	checkShape(t, got, 3, [2]int{1, 3})
	checkOwnAuthors(t, got, 3)
}

// Numbers that start again in each tour, or stop short of the tournament's
// count, are not the packet's numbering: the questions are counted.
func TestNumbersThatDoNotAddUpAreCounted(t *testing.T) {
	again := readWanting(t, "Тур 1\n\n"+numberedRange(1, 3)+"Тур 2\n\n"+numberedRange(1, 3), 6)
	checkShape(t, again, 6, [2]int{1, 3}, [2]int{4, 6})
	short := readWanting(t, "Тур 1\n\n"+numberedRange(1, 2)+numbered(4), 3)
	checkShape(t, short, 3, [2]int{1, 3})
}

// A line's leading dash is a list mark, as in the 4s.
func TestADashBeforeCreditsIsNotText(t *testing.T) {
	got := readWanting(t, "- Редактор: Иван Иванов.\n\n"+numberedRange(1, 2), 2)
	if len(got.Paragraphs) != 1 || got.Paragraphs[0].Text != "Редактор: Иван Иванов." {
		t.Fatalf("paragraphs %+v", got.Paragraphs)
	}
}
