package handout

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestTypParity generates the .typ for each testdata/*.hndt and compares it,
// byte-for-byte, to chgksuite's own output (testdata/*.typ). Since the layout is
// done by the shared Typst template, identical .typ ⇒ identical PDF.
// Regenerate oracles with: chgksuite handouts hndt2pdf <file> (writes <bn>_ru.typ).
func TestTypParity(t *testing.T) {
	files, err := filepath.Glob("testdata/*.hndt")
	if err != nil || len(files) == 0 {
		t.Fatalf("no testdata: %v", err)
	}
	for _, f := range files {
		name := strings.TrimSuffix(filepath.Base(f), ".hndt")
		t.Run(name, func(t *testing.T) {
			src, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			oracle, err := os.ReadFile(filepath.Join("testdata", name+".typ"))
			if err != nil {
				t.Skipf("no oracle for %s", name)
			}
			got := ourDeviations.Replace(GenerateTyp(string(src), DefaultArgs()))
			// chgksuite writes the file without a trailing newline; tolerate one.
			if strings.TrimRight(got, "\n") != strings.TrimRight(string(oracle), "\n") {
				t.Errorf(".typ mismatch for %s\n--- chgksuite ---\n%s\n--- go ---\n%s",
					name, tailLines(string(oracle)), tailLines(got))
			}
		})
	}
}

// ourDeviations undoes, for the comparison, the changes this template makes
// to chgksuite's on purpose: the cut lines are grey, not black, so that the
// only black on a sheet is the handout itself.
var ourDeviations = strings.NewReplacer(
	"// The cut lines are grey, the colour of the question label, so that the only\n"+
		"// black on the sheet is the handout itself.\n", "",
	"#let _solid = 0.8pt + gray", "#let _solid = 0.8pt + black",
	`#let _dashed = (paint: gray,`, `#let _dashed = (paint: black,`,
)

// tailLines returns the last few lines (the per-question content; the header is
// identical) to keep failure output readable.
func tailLines(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > 6 {
		lines = lines[len(lines)-6:]
	}
	return strings.Join(lines, "\n")
}

// TestQuestionLabelInside pins the rule the byte-parity oracle only shows in one
// direction: `question_label: inside` moves the number into every cell and drops
// the grey caption above the block.
func TestQuestionLabelInside(t *testing.T) {
	got := GenerateTyp("for_question: 110\ncolumns: 3\nquestion_label: inside\n\nтекст", DefaultArgs())
	if strings.Contains(got, "#qlabel[") {
		t.Error("the caption above the block should be gone")
	}
	if !strings.Contains(got, "text(size: 14pt)[текст], label: [Вопрос 110])") {
		t.Errorf("no in-cell label:\n%s", got)
	}
	if !strings.Contains(got, "#qgap()") {
		t.Error("a block with no caption still needs the caption's air above it")
	}
	// Pinned to the cell's corner, not carried by its content, so the number sits
	// at the same height whatever the content does.
	if !strings.Contains(got, "place(top + left, dx: 0.5mm - pad, dy: 0.3mm - pad, lbl)") {
		t.Error("the in-cell label must be placed at the cell's corner")
	}
}

// TestCutNote: `cut_note:` follows the number in the caption above the block,
// and with the number inside the cells it is a caption of its own above them.
func TestCutNote(t *testing.T) {
	above := GenerateTyp("for_question: 7\ncolumns: 3\ncut_note: по одной на команду #1\n\nтекст", DefaultArgs())
	if !strings.Contains(above, "#qlabel[Раздаточный материал к вопросу 7 — по одной на команду \\#1]") {
		t.Errorf("no note after the number:\n%s", above)
	}
	inside := GenerateTyp("for_question: 7\ncolumns: 3\nquestion_label: inside\ncut_note: склеить\n\nтекст", DefaultArgs())
	if !strings.Contains(inside, "#qlabel[склеить]") || strings.Contains(inside, "#qgap()") {
		t.Errorf("the note should stand above the block in the caption's place:\n%s", inside)
	}
	if !strings.Contains(inside, "label: [Вопрос 7])") {
		t.Errorf("the number stays inside the cells:\n%s", inside)
	}
	plain := GenerateTyp("for_question: 7\ncolumns: 3\n\nтекст", DefaultArgs())
	if strings.Contains(plain, " — ") {
		t.Errorf("no note, no dash:\n%s", plain)
	}
}
