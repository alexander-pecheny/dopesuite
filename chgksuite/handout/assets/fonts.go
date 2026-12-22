// Package assets holds the Noto Sans faces handouts are set in, apart from
// package handout so that the docx exporter can measure text with them
// without taking handout's fallback faces along.
package assets

import "embed"

//go:embed NotoSans-Regular.ttf NotoSans-Bold.ttf NotoSans-Italic.ttf NotoSans-BoldItalic.ttf
var fonts embed.FS

// FontNames are the faces by file name, regular first.
var FontNames = []string{
	"NotoSans-Regular.ttf", "NotoSans-Bold.ttf", "NotoSans-Italic.ttf", "NotoSans-BoldItalic.ttf",
}

// Font is one face by file name.
func Font(name string) ([]byte, error) { return fonts.ReadFile(name) }

// RegularFont is Noto Sans Regular.
func RegularFont() []byte {
	b, err := Font(FontNames[0])
	if err != nil {
		panic(err) // embedded at build time
	}
	return b
}
