package inline

import "testing"

// The cases of chgksuite's test_pptx_export_removes_style_only_from_reader_notes
// and test_pptx_export_with_reader_notes_around_inline_image, at the level of
// the text the slide gets.
func TestRemoveSquareBracketsItalicNotes(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"Начало _[ремарка [уточнение]]_ дальше.", "Начало дальше."},
		{"Начало _[ремарка]_ дальше.", "Начало дальше."},
		{"Начало _[ремарка]_ дальше.", "Начало дальше."},
		{"Начало _[ремарка]_  дальше.", "Начало дальше."},
		{"_[ремарка]_", ""},
		{"Начало _слово [ремарка]_ дальше.", "Начало _слово_ дальше."},
		{"Text _[First note]_ (img inline=1 image_test.png) _[Second note]_", "Text (img inline=1 image_test.png)"},
		{"see https://x.org/a_b [note] _c_", "see https://x.org/a_b _c_"},
		{"[Раздаточный материал: _x_] text", "[Раздаточный материал: _x_] text"},
		{"[\nРаздаточный материал:\nx\n]\ntext", "[\nРаздаточный материал:\nx\n]\ntext"},
		{"[раздаточный материал: x] text", "[раздаточный материал: x] text"},
		{"[раздать до чтения] text", "text"},
	} {
		if got := RemoveSquareBrackets(c.in); got != c.want {
			t.Errorf("RemoveSquareBrackets(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
