package credits

import (
	"fmt"
	"strconv"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
)

// fromWritten is fromDoc over the text parser's structure, by the numbers the
// packet writes. ok is false when they can't be trusted: they don't rise
// through the file (each tour from 1) or don't end at want, the tournament's
// question count. A question the parser lost leaves its number unused instead
// of moving the ones after it.
func fromWritten(written fsource.Doc, want int) (file, bool) {
	numbers, ok := writtenNumbers(written, want)
	if !ok {
		return file{}, false
	}
	f := file{}
	seen, tour := 0, -1
	var pending []int
	for _, p := range written {
		switch p.Type {
		case "tour", "tourrev":
			pending = f.openTour(text(p.Content), tour, pending)
			tour = len(f.tours) - 1
		case "meta", "editor":
			if s := text(asIn4s(p).Content); s != "" {
				f.paragraphs = append(f.paragraphs, Paragraph{Text: s, Tour: tour, Editor: p.Type == "editor"})
				pending = append(pending, len(f.paragraphs)-1)
			}
		case "Question":
			seen++
			if n := numbers[seen-1]; n > 0 {
				f.addQuestion(asIn4s(p), n, tour, pending)
				pending = nil
			}
		}
	}
	return f, true
}

// writtenNumbers is each question's number, 0 for one outside the count: a
// warm-up, or one with no number where the next number leaves it no place. Any
// other question with no number takes the one after the question before it.
func writtenNumbers(written fsource.Doc, want int) ([]int, bool) {
	numbers := readNumbers(written)
	last, highest := 0, 0
	for i, n := range numbers {
		switch {
		case n > 0 && n <= last:
			return nil, false
		case n > 0:
			last, highest = n, n
		case n == warmupNumber || last+1 == nextNumber(numbers[i+1:]) || want > 0 && last >= want:
			numbers[i] = 0
		default:
			last++
			numbers[i] = last
		}
	}
	if highest == 0 || want > 0 && last != want {
		return nil, false
	}
	return numbers, true
}

const warmupNumber = -1

// readNumbers is the number written for each question, 0 for none and
// warmupNumber for a warm-up: number 0, or one under a warm-up heading.
func readNumbers(written fsource.Doc) []int {
	var numbers []int
	warmup := false
	for _, p := range written {
		if p.Type == "tour" || p.Type == "tourrev" {
			warmup = reWarmup.MatchString(text(p.Content))
		}
		q, ok := p.Content.(*fsource.Question)
		if !ok || p.Type != "Question" {
			continue
		}
		n, err := strconv.Atoi(strings.TrimSpace(fmt.Sprint(q.Get("number"))))
		switch {
		case warmup || err == nil && n == 0:
			n = warmupNumber
		case err != nil:
			n = 0
		}
		numbers = append(numbers, n)
	}
	return numbers
}

// nextNumber is the first number written in numbers, 0 when there is none.
func nextNumber(numbers []int) int {
	for _, n := range numbers {
		if n > 0 {
			return n
		}
	}
	return 0
}

// asIn4s is the element as its 4s reads back: a line's leading dash is a list
// mark and not text, and an author label of the packet's own is out
// of the field.
func asIn4s(p fsource.Pair) fsource.Pair {
	if doc := fsource.Parse(fsource.Compose(fsource.Doc{p}, fsource.NumbersNone), "chgk"); len(doc) == 1 && doc[0].Type == p.Type {
		return doc[0]
	}
	return p
}
