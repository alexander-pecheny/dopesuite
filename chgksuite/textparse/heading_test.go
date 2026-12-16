package textparse

import (
	"fmt"
	"reflect"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

func writtenIn(text string) []string {
	var out []string
	for _, p := range Parse(text, Options{}) {
		if q, ok := p.Content.(*fsource.Question); ok {
			out = append(out, fmt.Sprint(q.Get("number")))
		}
	}
	return out
}

// Question 33's answer is given in 34 («Правильный ответ узнаете в следующем
// вопросе»): 34 is still a question of its own.
func TestANumberedHeadingEndsAQuestionWithNoAnswer(t *testing.T) {
	got := writtenIn("Вопрос 33.\nОтвет узнаете дальше.\nАвтор: А\n\nВопрос 34.\nТекст.\nОтвет: о\n\nВопрос 35.\nТекст.\nОтвет: о\n")
	if want := []string{"33", "34", "35"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("numbers %v, want %v", got, want)
	}
}

// A handout under its heading stays in the question.
func TestAHandoutDoesNotEndItsQuestion(t *testing.T) {
	got := writtenIn("Вопрос 1.\nРаздаточный материал:\n[\nкартинка\n]\nТекст.\nОтвет: о\n\nВопрос 2.\nТекст.\nОтвет: о\n")
	if want := []string{"1", "2"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("numbers %v, want %v", got, want)
	}
}

// Word's typography puts a hair space after «№».
func TestAHairSpaceInAHeadingIsASpace(t *testing.T) {
	got := writtenIn("Вопрос №\u200a1.\nТекст.\nОтвет: о\n\nВопрос №\u200a2.\nТекст.\nОтвет: о\n")
	if len(got) != 2 || got[0] == "<nil>" || got[1] == "<nil>" {
		t.Fatalf("numbers %q, want 1 and 2", got)
	}
}
