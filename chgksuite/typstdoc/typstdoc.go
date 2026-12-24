// Package typstdoc renders a parsed 4s document to PDF with typst, laying it out
// to look like the .docx the docx package produces.
//
// It is the same document twice, in two formats: the two exporters share the whole
// text pipeline (inline — 4s markup, backtick accents, non-breaking
// spaces and hyphens) and the same image sizing, and this package's preamble
// reproduces chgksuite's template.docx page setup — A4, 1"/0.75" margins, 12pt
// body, 16pt/14pt headings, blue underlined links, no auto-hyphenation, a page
// number bottom-center. The one deliberate substitution is the typeface: the docx
// asks for Arial, which we cannot ship, so the PDF uses the Noto Sans faces already
// embedded for handouts (also a neo-grotesque, so the page reads the same).
//
// Word's paragraph-level "keep" flags map onto typst blocks:
//
//	w:keepLines (question / answer / source)  → block(breakable: false)
//	w:keepNext  (headings)                    → block(sticky: true)
//	w:pageBreakBefore                         → #pagebreak(weak: true)
//
// so a question never straddles a page break in either format.
//
// Everything is emitted in typst *code* mode — content is built out of text("…")
// calls whose arguments are typst string literals — so no editorial text is ever
// interpreted as typst markup. A question containing "#let x = 1" or "$e^x$" is
// just those characters on the page.
package typstdoc

import (
	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"

	"context"
	"fmt"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/inline"
)

// Typesetter compiles a typst document. Structurally the same interface the
// handout package defines, so the server's shared typst (wasm) pool satisfies both
// — and, like handouts, this keeps the plaintext in memory: typst reads its source
// and images from RAM, never from a file.
type Typesetter interface {
	SetImages(ctx context.Context, images map[string][]byte) error
	Compile(ctx context.Context, typ string, wantPDF bool) (pdf []byte, pages int, err error)
}

// Device selects the page geometry: Desktop is the docx-mirroring A4 layout,
// Mobile a page sized for phone reading.
type Device string

const (
	Desktop Device = "desktop"
	Mobile  Device = "mobile"
)

// Mobile page = 1.5× the iPhone 17 Pro screen (6.3", 2622×1206 @ 460ppi), so
// zoom-to-fit shows the 12pt body at 8pt-scale — comfortable at phone viewing
// distance (1× reads too big, 2× too small). The bottom margin is deeper: the
// page-number line box (~5.8mm) plus typst's 30% footer-descent must fit
// inside it, or the number sits flush with the page edge.
const (
	mobileWMM       = 99.89
	mobileHMM       = 217.17
	mobileMarginMM  = 7.5
	mobileMarginBMM = 12.0
)

const (
	mmPerInch = 25.4
	ptPerInch = 72.0
	a4WMM     = 210.0
	// maxImgWIn and maxImgHIn are the board preview's box for a picture: 5in
	// wide, 2in (12em at the 12pt body) tall.
	maxImgWIn = 5.0
	maxImgHIn = 2.0
)

// sloplint: ignore[hardcoded-color] Word's hyperlink blue, named here
const (
	linkColor  = "#0000ff" // Hyperlink character style
	tabWidth   = "36pt"    // Word's default tab stop (0.5in)
	fontFamily = "Noto Sans"
)

// Export renders the parsed structure to PDF bytes. images maps the names used in
// (img …) directives to their bytes (any format; re-encoded to PNG).
func Export(ctx context.Context, doc fsource.Doc, images map[string][]byte, ts Typesetter, o Options) ([]byte, error) {
	e := newExporter(images, o)
	src := e.generate(doc)
	if e.err != nil {
		return nil, e.err
	}
	if err := ts.SetImages(ctx, e.used); err != nil {
		return nil, err
	}
	pdf, _, err := ts.Compile(ctx, src, true)
	if err != nil {
		return nil, fmt.Errorf("typst compile failed: %w", err)
	}
	return pdf, nil
}

// GenerateTyp returns the typst source for a document, without compiling it (the
// unit-testable half; also what you want when a PDF comes out looking wrong).
// Referenced images are resolved, so their sizes land in the source.
func GenerateTyp(doc fsource.Doc, images map[string][]byte, o Options) string {
	return newExporter(images, o).generate(doc)
}

type exporter struct {
	images map[string][]byte
	used   map[string][]byte // images actually referenced, keyed by the name the source uses
	// err is the first picture that cannot go in at all: an Edited Image whose
	// font the export was not given. Anything else degrades to a placeholder.
	err    error
	opts   Options
	links  bool // the element being written may hold named links
	cfg    Config
	device Device
	labels i18n.Labels
	// insetIn is what a handout's frame takes off the text width while it is
	// being filled, so a picture in it still fits.
	insetIn float64
}

func newExporter(images map[string][]byte, o Options) *exporter {
	o = o.resolve()
	return &exporter{images: images, used: map[string][]byte{}, opts: o, cfg: o.Config,
		device: o.Device, labels: i18n.LabelsForOrDefault(o.Language, o.LabelsFile)}
}

// preamble is template.docx's page setup, in typst.
//
// top-edge/bottom-edge and leading are load-bearing, not taste. By default typst
// measures a line box from cap-height to baseline, so a block's height leaves out
// its descenders — fine when blocks are separated by par.spacing, ruinous here,
// because Word's paragraphs are flush (spacing before = 0) and the exporter
// reproduces that: consecutive blocks then overlap by a descender, and the source
// line lands on top of the comment above it. Measuring the full ascender→descender
// line box makes flush blocks sit flush. Dropping leading to 0 keeps the line
// advance where typst's default had it (≈1.36em: the ascender and descender we just
// took in are what the 0.65em leading used to add), i.e. Word's single spacing.
func (e *exporter) preamble() string {
	page := fmt.Sprintf(`paper: "a4", margin: (top: %s, bottom: %s, left: %s, right: %s)`,
		mm(e.cfg.MarginVMM), mm(e.cfg.MarginVMM), mm(e.cfg.MarginHMM), mm(e.cfg.MarginHMM))
	if e.device == Mobile {
		page = fmt.Sprintf(`width: %s, height: %s, margin: (top: %s, left: %s, right: %s, bottom: %s)`,
			mm(mobileWMM), mm(mobileHMM), mm(mobileMarginMM), mm(mobileMarginMM), mm(mobileMarginMM), mm(mobileMarginBMM))
	}
	return fmt.Sprintf(`#set page(%s, footer: context align(center, text(size: %s, counter(page).display())))
#set text(font: %q, size: %s, lang: %q, hyphenate: false, top-edge: %sem, bottom-edge: %sem)
#set par(spacing: 0pt, leading: %s, justify: false)
`, page, pt(e.cfg.BodyPt), e.opts.Font, pt(e.cfg.BodyPt), lang(e.opts.Language),
		num(e.cfg.TopEdge), num(e.cfg.BottomEdge), pt(e.cfg.LeadingPt))
}

func (e *exporter) generate(doc fsource.Doc) string {
	var out strings.Builder
	out.WriteString(e.preamble())

	firstSection := true // only sections after the first get a page break
	headingPB := false   // sticky page_break_before_heading
	first := true        // nothing emitted yet
	prevType := ""
	si := e.opts.siMode()
	firstBattle := true // si: every battle but the first opens a page
	firstTheme := true  // si: the first theme under a battle keeps the heading's spacing

	reminders := inline.HandoutReminders(doc, e.opts.FollowingQuestion)
	for _, el := range doc {
		e.links = fsource.IsMetadata(el.Type)
		switch el.Type {
		case "filebreak":
			// Without --split_files a file break is a page break.
			out.WriteString("#pagebreak(weak: true)\n")
			continue

		case "meta", "preamble":
			p := &para{}
			if prevType == "Question" {
				p.above = e.cfg.QuestionAbove
			}
			e.addValue(p, el.Content, true)
			out.WriteString(p.typ())
			out.WriteString(emptyLine()) // docx follows meta with an empty paragraph

		case "heading", "ljheading", "section", "editor", "date":
			p := &para{above: e.cfg.HeadingAbove, below: e.cfg.HeadingBelow, sticky: true, size: e.cfg.BodyPt, body: e.cfg.BodyPt}
			switch el.Type {
			case "heading":
				p.size, p.bold = e.cfg.Heading1Pt, true
				// SI reads a heading as a parenthetical note, so it never opens a page.
				if !first && !si {
					headingPB = true
				}
				p.pageBreak = headingPB
			case "section":
				p.size, p.bold, p.italic = e.cfg.Heading2Pt, true, true
				p.pageBreak = !firstSection
				firstSection = false
				firstTheme = true
			}
			e.addValue(p, el.Content, true)
			p.addBreak()
			out.WriteString(p.typ())

		case "Question":
			if q, ok := el.Content.(*fsource.Question); ok {
				out.WriteString(e.renderQuestion(q, e.opts.HandoutReminder && reminders[q]))
			}

		case "battle", "round", "theme":
			if !e.opts.heads(el.Type) {
				continue
			}
			p := &para{above: e.cfg.HeadingAbove, below: e.cfg.HeadingBelow, sticky: true, size: e.cfg.BodyPt, body: e.cfg.BodyPt, bold: true}
			content := el.Content
			switch el.Type {
			case "battle":
				p.size = e.cfg.Heading1Pt
				p.pageBreak = !firstBattle
				firstBattle, firstTheme = false, true
			case "round":
				p.size, p.italic = e.cfg.Heading2Pt, true
			case "theme":
				p.size, content = e.cfg.Heading3Pt, themeLabel(el.Content)
				if !firstTheme {
					p.above = e.cfg.ThemeAbove
				}
				firstTheme = false
			}
			e.addValue(p, content, true)
			if el.Type != "theme" {
				p.addBreak()
			}
			out.WriteString(p.typ())

		case "author", "comment":
			// Loose at document level, these are a theme's own author or note —
			// fsource only ever leaves them here for SI and troika.
			if !si {
				continue
			}
			p := &para{keepLines: true}
			p.addStyled(e.labels.Field(el.Type)+": ", "bold")
			e.addValue(p, el.Content, true)
			out.WriteString(p.typ())

		default:
			// number/setcounter etc. — scaffolding, not content
			continue
		}
		first = false
		prevType = el.Type
	}
	return out.String()
}

// renderQuestion mirrors docx.renderQuestion: the question (label + handout +
// text), the answer (with zachet/nezachet/comment glued on, the comment first
// with CommentFirst), and the shared
// source/author paragraph — smaller type, spaced to start one body line below —
// each a keep-together paragraph.
func (e *exporter) renderQuestion(q *fsource.Question, reminder bool) string {
	var out strings.Builder

	above := e.cfg.QuestionAbove
	if e.opts.siMode() {
		above = e.cfg.SIQuestionAbove
	}
	p1 := &para{above: above, keepLines: true}
	p1.addStyled(e.questionLabel(q)+". ", "bold")
	out.WriteString(e.renderQuestionText(q, p1))
	if form := q.Get("form"); form != nil {
		p := &para{keepLines: true}
		p.addStyled(e.labelFor(q, "form")+": ", "bold")
		e.addValue(p, form, true)
		out.WriteString(p.typ())
	}
	if reminder {
		p := &para{keepLines: true}
		p.addStyled(e.labels.TextOr("handout_reminder", chgkstrings.Default.Docs.Labels.HandoutReminder()), "italic")
		out.WriteString(p.typ())
	}

	p2 := &para{above: e.cfg.AnswerAbove, keepLines: true}
	p2Empty := true
	var src *para
	for _, field := range fsource.AnswerFields(e.opts.CommentFirst) {
		v := q.Get(field)
		if v == nil || (field == "source" && e.opts.NoSources) {
			continue
		}
		nbsp := field != "source"
		if field == "source" || field == "author" {
			if src == nil {
				src = &para{keepLines: true, runSize: e.cfg.SourcePt, above: e.cfg.SourceGap}
			} else {
				src.addBreak()
			}
			src.addStyled(e.labelFor(q, field)+": ", "bold")
			e.addValue(src, v, nbsp)
			continue
		}
		if !p2Empty {
			p2.addBreak()
		}
		p2Empty = false
		p2.addStyled(e.labelFor(q, field)+": ", "bold")
		e.addValue(p2, v, nbsp)
	}
	out.WriteString(p2.typ())
	if src != nil {
		out.WriteString(src.typ())
	}
	return out.String()
}

// textWidthIn is the page's text column, in inches.
func (e *exporter) textWidthIn() float64 {
	if e.device == Mobile {
		return (mobileWMM - 2*mobileMarginMM) / mmPerInch
	}
	return (a4WMM - 2*e.cfg.MarginHMM) / mmPerInch
}

// renderQuestionText writes the question's text after its label paragraph p,
// each handout set apart as a captioned frame (handoutBox): the one of a field
// of its own, and the ones the text holds on lines of their own.
func (e *exporter) renderQuestionText(q *fsource.Question, p *para) string {
	pieces := inline.QuestionPieces(q.Get("handout"), q.Get("question"), e.labelFor(q, "handout"))
	// SI runs the question on from its point value; ChGK breaks the line after it.
	if !e.opts.siMode() && (pieces == nil || !pieces[0].Handout) {
		p.addBreak()
	}
	if pieces == nil {
		e.addValue(p, q.Get("question"), true)
		return p.typ()
	}
	var out strings.Builder
	for _, pc := range pieces {
		if pc.Handout {
			p.sticky = true
			out.WriteString(p.typ())
			box := &handoutBox{caption: pc.Label}
			e.insetIn = 2 * (handoutInsetPt + handoutStrokePt) / ptPerInch
			e.addValue(&box.para, pc.Value, false)
			e.insetIn = 0
			out.WriteString(box.typ())
			p = nil
			continue
		}
		if p == nil {
			p = &para{above: handoutGapPt, keepLines: true}
		}
		e.addValue(p, pc.Value, true)
	}
	if p != nil {
		out.WriteString(p.typ())
	}
	return out.String()
}

func (e *exporter) questionLabel(q *fsource.Question) string {
	num := ""
	if n := q.Get("number"); n != nil {
		num = fmt.Sprintf("%v", n)
	}
	// A SI question is labelled by its bare point value under its theme.
	if e.opts.siMode() {
		return num
	}
	return i18n.QuestionLabel(e.labelFor(q, "question"), num, e.opts.Language)
}

// themeLabel is what a theme prints: fsource.numberThemes rewrote the #T line
// into a Question carrying the numbered label, and an unparsed one is its own text.
func themeLabel(v any) any {
	if q, ok := v.(*fsource.Question); ok {
		return q.Get("label")
	}
	return v
}

// labelFor returns the field label, honouring per-question overrides and the
// plural sources label when source is a list.
func (e *exporter) labelFor(q *fsource.Question, field string) string {
	if ov, ok := q.Get("overrides").(map[string]string); ok {
		if v, ok := ov[field]; ok {
			return v
		}
	}
	if field == "source" {
		if _, isList := q.Get("source").([]any); isList {
			return e.labels.Field("sources")
		}
	}
	if field == "form" {
		// Labels files written before the form field existed lack it.
		return e.labels.FieldOr(field, chgkstrings.Default.Docs.Labels.Form())
	}
	return e.labels.Field(field)
}

// addValue renders a field value (string or list), mirroring docx.addValue: the
// [preamble, [items…]] form renders the preamble then a numbered list; a flat list
// renders just the numbered items.
func (e *exporter) addValue(p *para, v any, nbsp bool) {
	switch val := v.(type) {
	case string:
		e.addRuns(p, val, nbsp)
	case []any:
		if len(val) >= 2 {
			if items, ok := val[1].([]any); ok {
				e.addRuns(p, fmt.Sprintf("%v", val[0]), nbsp)
				for i, it := range items {
					p.addStyled(fmt.Sprintf("\n%d. ", i+1), "")
					e.addRuns(p, fmt.Sprintf("%v", it), nbsp)
				}
				return
			}
		}
		for i, it := range val {
			p.addStyled(fmt.Sprintf("\n%d. ", i+1), "")
			e.addRuns(p, fmt.Sprintf("%v", it), nbsp)
		}
	}
}

// addRuns tokenizes inline 4s markup and appends one content expression per token.
func (e *exporter) addRuns(p *para, text string, nbsp bool) {
	for _, r := range inline.Parse(text, e.links) {
		switch r.Kind {
		case "linebreak":
			p.addBreak()
		case "pagebreak":
			p.addPageBreak()
		case "img":
			e.addImage(p, r.Text)
		case "screen":
			p.addContent(r.ForPrint, "", e.opts.NoBreak, nbsp)
		case "hyperlink":
			p.addLink(r)
		default:
			p.addContent(r.Text, r.Kind, e.opts.NoBreak, nbsp)
		}
	}
}
