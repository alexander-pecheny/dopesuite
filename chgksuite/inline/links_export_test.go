package inline_test

import (
	"archive/zip"
	"bytes"
	"io"
	"strings"
	"testing"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/dbtext"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/docx"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/lj"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/typstdoc"
)

const linkedPackage = `#EDITOR Редактор: (url Имя|https://a.ru/x_y)

? Вопрос (url слово|https://b.ru/z).
! Ответ
`

func docxXML(t *testing.T, file []byte) string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(file), int64(len(file)))
	if err != nil {
		t.Fatal(err)
	}
	f, err := zr.Open("word/document.xml")
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

// An editor's name is a link, and the question keeps its address in sight.
func TestExportsReadNamedLinksInMetadataOnly(t *testing.T) {
	doc := func() fsource.Doc { return fsource.Parse(linkedPackage, "chgk") }
	word, err := docx.Export(doc(), nil, docx.Options{})
	if err != nil {
		t.Fatal(err)
	}
	base, err := dbtext.Export(doc(), nil, nil, dbtext.Options{})
	if err != nil {
		t.Fatal(err)
	}
	tours, err := lj.Render(doc(), nil, nil, lj.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ name, got, editor string }{
		{"docx", docxXML(t, word), "<w:t>Имя</w:t></w:r></w:hyperlink>"},
		{"pdf", typstdoc.GenerateTyp(doc(), nil, typstdoc.Options{}), `link("https://a.ru/x_y", underline(`},
		{"base", base, "Имя (https://a.ru/x_y)"},
		{"lj", tours[0][0].Content + tours[0][1].Content, `<a href="https://a.ru/x_y">Имя</a>`},
	} {
		if !strings.Contains(c.got, c.editor) {
			t.Errorf("%s: the editor's name is no link:\n%s", c.name, c.got)
		}
		if strings.Contains(c.got, "(url Имя") || !strings.Contains(c.got, "(url слово|") {
			t.Errorf("%s: a named link is read in the wrong place:\n%s", c.name, c.got)
		}
	}
}
