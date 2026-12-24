// Package web is dopecore's browser half: the rich text editor in ts/, which an
// app builds from source, and its stylesheet, which the app's server serves.
package web

import _ "embed"

// RichTextCSS is the editor's stylesheet (richtext.css).
//
//go:embed richtext.css
var RichTextCSS []byte

// RichTextCSSDiskPath is richtext.css as a dev server finds it: an app runs from
// its module directory, a sibling of dopecore/.
const RichTextCSSDiskPath = "../dopecore/web/richtext.css"
