// Package docx is a Go port of chgksuite's DocxExporter (the non-screen,
// spoilers-off "host" docx ChGK editors export). It renders a parsed fsource.Doc
// to a .docx by generating word/document.xml and repackaging chgksuite's
// template.docx (reused verbatim for its named styles / page setup). Inline 4s
// markup and the non-breaking-space gluing are ported from the validated xy
// client logic (chgk.js). Images referenced by (img …) are re-encoded for the size
// Word draws them at and embedded (see images.go). See docx_test.go for parity
// checks against chgksuite's own `compose docx` output.
//
// The run/paragraph emission deliberately mirrors python-docx (which chgksuite
// drives): a run's text is split on "\n"/"\t" into <w:br/>/<w:tab/> *inside* one
// <w:r>; xml:space="preserve" is emitted only when text has leading/trailing
// whitespace; empty text tokens become a bare <w:r/>. Paragraph properties
// (keepLines/keepNext/pageBreakBefore/spacing) match chgksuite's spacing model.
//
// Not ported (rare for xy): screen-mode versions and PDF/size optimization.
package docx

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/inline"
)

//go:embed assets/template.docx
var templateDocx []byte

const (
	imageRelType     = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
	hyperlinkRelType = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
	// nbHyphenRune is inline.NBHyphen, which runXML writes as the OOXML
	// <w:noBreakHyphen/> element rather than as a character. Word and LibreOffice
	// draw that with the font's ordinary hyphen glyph, so it needs no coverage of
	// U+2011 — the point of chgksuite's NO_BREAK_HYPHEN_REPLACEMENT, which fenced
	// a plain hyphen with word joiners instead. That replacement is what issue #87
	// is about: in Noto Sans, the family the template embeds, U+2060 is not
	// zero-width but 0.6em, so every glued hyphen came out with a gap on each side.
	nbHyphenRune = '\u2011'
	// srcSz: source/author runs are set 2pt below the 12pt body (half-points).
	// A deliberate deviation from chgksuite's output.
	srcSz = 20
	// srcGapTw: the shrunk source/author paragraph starts one BODY line below the
	// answer paragraph, not one small line — the 2pt shrink × Arial's 1.15em line
	// box, in twips.
	srcGapTw = 46

	// firstFreeRel is the first relationship id after the template's rId1–6;
	// firstDocPrID is where python-docx starts numbering drawing objects.
	firstFreeRel = 7
	firstDocPrID = 1000

	// Paragraph spacing before, in twips (chgksuite's Pt values × 20).
	metaAfterQuestionTw = 360 // 18pt
	themeGapTw          = 480 // 24pt
	siQuestionGapTw     = 240 // 12pt
	questionGapTw       = 360 // 18pt
	answerGapTw         = 120 // 6pt
	handoutGapTw        = 120 // 6pt: the question text resuming under a handout box
)

// relItem is a relationship appended to word/_rels/document.xml.rels in document
// order (images and hyperlinks share one rId sequence starting after the
// template's rId1–6, matching python-docx).
type relItem struct {
	id, typ, target string
	external        bool
}

// exporter holds the per-export image/hyperlink collectors. Relationship ids
// start at 7 (after the template's rId1–6); drawing object ids start high to
// avoid colliding with anything in the template.
type exporter struct {
	images  map[string][]byte // referenced image name → bytes (any format)
	media   []mediaItem       // image parts, written into the docx
	rels    []relItem         // image + hyperlink relationships, in document order
	nextRel int
	nextDoc int
	opts    Options
	links   bool // the element being written may hold named links
	labels  i18n.Labels
	// reminder says the question being written gets the --handout_reminder note.
	reminder bool
	// body is the document body in order. Paragraphs are objects until the very
	// end, because a page break inside a question starts a new paragraph while
	// its caller keeps writing runs into the old one — python-docx's model, and
	// the only way spoilers=pagebreak/dots land where chgksuite puts them.
	body []bodyItem
}

// bodyItem is a paragraph or a table.
type bodyItem interface{ xml() string }

// Export renders the parsed structure to .docx bytes. images maps the names used
// in (img …) directives to their bytes (any format; re-encoded for export).
func Export(doc fsource.Doc, images map[string][]byte, opts Options) ([]byte, error) {
	labels, err := i18n.LabelsFor(opts.Language, opts.LabelsFile)
	if err != nil {
		return nil, err
	}
	e := &exporter{images: images, nextRel: firstFreeRel, nextDoc: firstDocPrID, opts: opts, labels: labels}
	body := e.renderBody(doc)
	if opts.OptimizeSize {
		e.optimizeMedia()
	}
	return e.repackage(body)
}

// addPara appends an empty paragraph to the body and returns it.
func (e *exporter) addPara() *para {
	p := &para{}
	e.body = append(e.body, p)
	return p
}

// ── paragraph builder (mirrors a python-docx paragraph) ──

type para struct {
	style           string // "", "Normal", "Heading1", "Heading2"
	keepNext        bool
	keepLines       bool
	pageBreakBefore bool
	// pageBreakSet writes pageBreakBefore even when it is off, as python-docx
	// does once it has been assigned.
	pageBreakSet  bool
	spacingBefore int // twips; 0 = none, unless spacingSet
	spacingSet    bool
	center        bool // <w:jc w:val="center"/>
	lang          bool // template para0 carries <w:rPr><w:lang w:val="en-US"/>
	sz            int  // run font size, half-points; 0 = style default
	runs          []string
}

// pPr child order follows the OOXML CT_PPr schema (pStyle, keepNext, keepLines,
// pageBreakBefore, spacing, …, rPr last).
func (p *para) xml() string {
	ppr := p.pPr()
	if ppr == "" && len(p.runs) == 0 {
		return "<w:p/>"
	}
	var b strings.Builder
	b.WriteString("<w:p>")
	if ppr != "" {
		b.WriteString("<w:pPr>" + ppr + "</w:pPr>")
	}
	for _, r := range p.runs {
		b.WriteString(r)
	}
	b.WriteString("</w:p>")
	return b.String()
}

// pPr is the paragraph properties' children, empty when there are none.
func (p *para) pPr() string {
	var ppr strings.Builder
	if p.style != "" {
		ppr.WriteString(`<w:pStyle w:val="` + p.style + `"/>`)
	}
	if p.keepNext {
		ppr.WriteString("<w:keepNext/>")
	}
	if p.keepLines {
		ppr.WriteString("<w:keepLines/>")
	}
	if p.pageBreakBefore {
		ppr.WriteString("<w:pageBreakBefore/>")
	} else if p.pageBreakSet {
		ppr.WriteString(`<w:pageBreakBefore w:val="0"/>`)
	}
	if p.spacingBefore > 0 || p.spacingSet {
		ppr.WriteString(fmt.Sprintf(`<w:spacing w:before="%d"/>`, p.spacingBefore))
	}
	if p.center {
		ppr.WriteString(`<w:jc w:val="center"/>`)
	}
	if p.lang {
		ppr.WriteString(`<w:rPr><w:lang w:val="en-US"/></w:rPr>`)
	}
	return ppr.String()
}

// addRaw appends a run for verbatim text (mirrors python-docx paragraph.add_run
// for labels / list markers / "\n" separators — no nbsp/backtick processing).
func (p *para) addRaw(text, kind string) {
	p.runs = append(p.runs, runXML(text, rPr(kind, p.sz, false)))
}

// leadEmpty appends the template para0's leading empty run (<w:r><w:rPr/></w:r>).
func (p *para) leadEmpty() {
	p.runs = append(p.runs, "<w:r><w:rPr/></w:r>")
}

// addContent appends a run for editorial text, mirroring set_docx_run_text:
// backtick accents and optional nbsp gluing. The non-breaking hyphen is left to
// runXML, which writes it as <w:noBreakHyphen/>.
func (e *exporter) addContent(p *para, text, kind string, o textOpts) {
	text = inline.BacktickReplace(text)
	if o.nbsp {
		text = inline.ReplaceNoBreak(text, inline.NoBreak{})
	}
	p.runs = append(p.runs, runXML(text, rPr(kind, p.sz, o.whiten)))
}

// addHyperlink appends a <w:hyperlink> wrapping a Hyperlink-styled run, and
// records the external relationship (URL-quoted target).
func (e *exporter) addHyperlink(p *para, r inline.Run) {
	relID := e.externalRel(r.Target())
	inner := runXML(r.Text, `<w:rPr><w:rStyle w:val="Hyperlink"/>`+szXML(p.sz)+`</w:rPr>`)
	p.runs = append(p.runs, `<w:hyperlink r:id="`+relID+`">`+inner+`</w:hyperlink>`)
}

// externalRel returns the relationship id for a hyperlink target, minting one
// only for a target the document hasn't linked to yet — python-docx reuses an
// external relationship, and a question printed twice must not double the rels.
func (e *exporter) externalRel(target string) string {
	for _, r := range e.rels {
		if r.external && r.typ == hyperlinkRelType && r.target == target {
			return r.id
		}
	}
	id := fmt.Sprintf("rId%d", e.nextRel)
	e.nextRel++
	e.rels = append(e.rels, relItem{id: id, typ: hyperlinkRelType, target: target, external: true})
	return id
}

// ── document body generation (DocxExporter.export loop, chgk) ──

func (e *exporter) renderBody(doc fsource.Doc) string {
	paraIsNone := true   // mirrors chgksuite's `para is None`
	firstSection := true // chgk: only sections after the first page-break
	headingPB := false   // sticky page_break_before_heading
	prevType := ""
	si := e.opts.siMode()
	firstBattle := true // si: every battle but the first opens a page
	firstTheme := true  // si: the first theme under a battle keeps the heading's spacing

	// flushLead emits the template's leftover empty Normal para0 when the first
	// content paragraph is one that does not reuse it (meta / Question).
	flushLead := func() {
		if paraIsNone {
			p := e.addPara()
			p.style, p.lang = "Normal", true
			p.leadEmpty()
			paraIsNone = false
		}
	}

	reminders := inline.HandoutReminders(doc, e.opts.FollowingQuestion)
	for _, el := range doc {
		e.links = fsource.IsMetadata(el.Type)
		switch el.Type {
		case "filebreak":
			// Without --split_files a file break is a page break.
			flushLead()
			e.addPara().runs = []string{pageBreakRun}

		case "meta", "preamble":
			flushLead()
			p := e.addPara()
			if prevType == "Question" {
				p.spacingBefore = metaAfterQuestionTw
			}
			e.addValue(p, el.Content, textOpts{nbsp: true})
			e.addPara() // trailing empty paragraph
			paraIsNone = false

		case "heading", "ljheading", "section", "editor", "date":
			wasNone := paraIsNone
			p := e.addPara()
			p.keepNext = true
			if wasNone {
				p.lang = true
				p.leadEmpty()
				paraIsNone = false
			}
			switch el.Type {
			case "heading":
				p.style = "Heading1"
				// SI reads a heading as a parenthetical note, so it never opens a page.
				if !wasNone && !si {
					headingPB = true
				}
				if headingPB {
					p.pageBreakBefore = true
				}
			case "section":
				p.style = "Heading2"
				if !firstSection {
					p.pageBreakBefore = true
				} else {
					firstSection = false
				}
				firstTheme = true
			}
			// chgksuite's rule looks at the style, so a title or a section is
			// held to it as a battle or a round is.
			e.themePage(p)
			e.addValue(p, el.Content, textOpts{nbsp: true})
			p.addRaw("\n", "")

		case "Question":
			flushLead()
			if q, ok := el.Content.(*fsource.Question); ok {
				e.reminder = e.opts.HandoutReminder && reminders[q]
				e.renderQuestion(q)
			}

		case "battle":
			if !e.opts.heads(el.Type) {
				break
			}
			p := e.headingPara(&paraIsNone, flushLead)
			p.style, p.keepNext = "Heading1", true
			if !firstBattle {
				p.pageBreakBefore = true
			}
			firstBattle = false
			e.themePage(p)
			e.addValue(p, el.Content, textOpts{nbsp: true})
			p.addRaw("\n", "")
			firstTheme = true

		case "round":
			if !si {
				break
			}
			p := e.headingPara(&paraIsNone, flushLead)
			p.style, p.keepNext = "Heading2", true
			e.themePage(p)
			e.addValue(p, el.Content, textOpts{nbsp: true})

		case "theme":
			if !si {
				break
			}
			p := e.headingPara(&paraIsNone, flushLead)
			p.style, p.keepNext = "Heading3", true
			if !firstTheme {
				p.spacingBefore = themeGapTw
			}
			firstTheme = false
			if e.opts.themePages() {
				p.spacingBefore, p.spacingSet = 0, true
			}
			e.themePage(p)
			e.addValue(p, themeLabel(el.Content), textOpts{nbsp: true})

		case "author", "comment":
			// Loose at document level, these are a theme's own author or note —
			// fsource only ever leaves them here for SI and troika.
			if !si {
				break
			}
			flushLead()
			p := e.addPara()
			p.addRaw(e.labels.Field(el.Type)+": ", "bold")
			e.addValue(p, el.Content, textOpts{nbsp: true})

		default:
			// number/setcounter etc. — scaffolding, not content
		}
		prevType = el.Type
	}
	var b strings.Builder
	for _, item := range e.body {
		b.WriteString(item.xml())
	}
	return b.String()
}

// headingPara opens the paragraph of an SI battle, round or theme. With themes
// on pages of their own, a heading that opens the document takes the template's
// first paragraph rather than leaving it empty above, where it would push the
// heading onto a second page.
func (e *exporter) headingPara(paraIsNone *bool, flushLead func()) *para {
	if *paraIsNone && e.opts.themePages() {
		p := e.addPara()
		p.lang = true
		p.leadEmpty()
		*paraIsNone = false
		return p
	}
	flushLead()
	return e.addPara()
}

// themeBreakAfter lists, for each SI heading style, the headings it may follow
// on the same page when themes start pages of their own: a theme stays under
// its battle and round, a round under its battle.
var themeBreakAfter = map[string][]string{
	"Heading1": nil,
	"Heading2": {"Heading1"},
	"Heading3": {"Heading1", "Heading2"},
}

// themePage sets whether heading p, just added, starts a page when themes
// start pages of their own: it does unless the paragraph right above it is a
// heading it belongs under. A paragraph of another style is left alone.
func (e *exporter) themePage(p *para) {
	allowed, isHeading := themeBreakAfter[p.style]
	if !e.opts.themePages() || !isHeading {
		return
	}
	prev := ""
	if n := len(e.body); n >= 2 {
		if pp, ok := e.body[n-2].(*para); ok {
			prev = pp.style
		}
	}
	p.pageBreakBefore = !slices.Contains(allowed, prev)
	p.pageBreakSet = true
}

// screenVersions is the pair add_versions writes, in order.
var screenVersions = []struct {
	title  string
	screen bool
}{
	{chgkstrings.Default.Docs.Docx.HostVersion(), false},
	{chgkstrings.Default.Docs.Docx.ScreenVersion(), true},
}

// renderQuestion writes one question, in as many copies as the screen mode asks
// for.
func (e *exporter) renderQuestion(q *fsource.Question) {
	switch e.opts.ScreenMode {
	case ScreenAddVersionsColumns:
		e.renderQuestionColumns(q)
	case ScreenAddVersions:
		for _, v := range screenVersions {
			e.addPara()
			e.addPara().addRaw(v.title+":", "bold")
			e.renderQuestionInto(q, nil, v.screen)
		}
	case ScreenReplaceAll:
		e.renderQuestionInto(q, nil, true)
	default:
		e.renderQuestionInto(q, nil, false)
	}
}

// renderQuestionColumns puts the two copies side by side in a one-row table,
// each cell holding the whole question in a single paragraph.
func (e *exporter) renderQuestionColumns(q *fsource.Question) {
	t := &table{}
	e.body = append(e.body, t)
	for i, v := range screenVersions {
		cell := &para{}
		t.cells[i] = cell
		cell.addRaw(v.title+"\n", "bold")
		e.renderQuestionInto(q, cell, v.screen)
	}
	e.addPara()
}

// renderQuestionInto ports add_question_to_docx. into is the paragraph a table
// cell hands it (nil for the ordinary flow, where each part gets its own
// paragraph); screen says which copy of the text to print.
func (e *exporter) renderQuestionInto(q *fsource.Question, into *para, screen bool) {
	p := into
	if p == nil {
		p = e.addPara()
	}
	p.keepLines = true
	// A SI question sits under its theme's heading and is spaced tighter than a
	// ChGK one, which headlines its own paragraph.
	if e.opts.siMode() {
		p.spacingBefore = siQuestionGapTw
	} else {
		p.spacingBefore = questionGapTw
	}

	p.addRaw(e.questionLabel(q, e.opts.OnlyQuestionNumber || e.opts.siMode())+". ", "bold")
	if into != nil {
		// Inside a table cell (the screen-version columns) a handout stays a
		// bracket in the text: a cell holds the whole question as one paragraph.
		if h := q.Get("handout"); h != nil {
			p.addRaw("\n["+e.labelFor(q, "handout")+": ", "")
			e.addValue(p, h, textOpts{removeAccents: screen, removeBrackets: screen})
			p.addRaw("\n]", "")
		}
		// SI runs the question on from its point value; ChGK breaks the line after the label.
		if !e.opts.NoParagraph && !e.opts.siMode() {
			p.addRaw("\n", "")
		}
		e.addValue(p, q.Get("question"), textOpts{nbsp: true, removeAccents: screen, removeBrackets: screen})
	} else {
		e.renderQuestionText(q, p, screen)
	}

	if form := q.Get("form"); form != nil {
		fp := into
		if fp == nil {
			fp = e.addPara()
		} else {
			fp.addRaw("\n", "")
		}
		fp.addRaw(e.labelFor(q, "form")+": ", "bold")
		e.addValue(fp, form, textOpts{nbsp: true, removeAccents: screen, removeBrackets: screen})
	}
	if e.reminder && !screen {
		rp := into
		if rp == nil {
			rp = e.addPara()
		} else {
			rp.addRaw("\n", "")
		}
		rp.keepLines = true
		rp.addRaw(e.labels.TextOr("handout_reminder", chgkstrings.Default.Docs.Labels.HandoutReminder()), "italic")
	}

	if e.opts.NoAnswers {
		return
	}

	// The answers start below whatever the spoiler puts between them and the
	// question: nothing, a page break, or thirty lines of dots.
	if e.opts.Spoilers == SpoilersDots {
		for i := 0; i < dotLines; i++ {
			if into != nil {
				into.addRaw("\n.", "")
			} else {
				e.addPara().addRaw(".", "")
			}
		}
	}
	switch {
	case e.opts.Spoilers == SpoilersPagebreak:
		// chgksuite starts the answers on a new body paragraph even inside a
		// table cell; so does this.
		p = e.addPara()
		p.runs = append(p.runs, pageBreakRun)
		p.keepLines, p.spacingBefore = true, answerGapTw
	case into != nil:
		into.addRaw("\n", "")
		// chgksuite sets the spacing on whatever paragraph it holds, so in a cell
		// the answer's 6pt overwrites the question's 18pt.
		into.spacingBefore = answerGapTw
	default:
		p = e.addPara()
		p.keepLines, p.spacingBefore = true, answerGapTw
	}

	e.renderAnswers(q, p, into, screen)
}

// renderAnswers writes the answer and the fields that follow it, starting in p.
// Source and author share a paragraph of their own, set 2pt smaller and spaced
// to start one body line below the answer (whichever comes first opens it). In
// a cell they are runs like the rest, only smaller.
func (e *exporter) renderAnswers(q *fsource.Question, p, into *para, screen bool) {
	whiten := e.opts.Spoilers == SpoilersWhiten
	var src *para
	first := true
	for _, field := range fsource.AnswerFields(e.opts.CommentFirst) {
		v := q.Get(field)
		if v == nil || (field == "source" && e.opts.NoSources) {
			continue
		}
		o := textOpts{
			nbsp:          field != "source",
			whiten:        whiten && whitenField[field],
			removeAccents: screen,
			// The answer and a zachet keep their brackets even on screen.
			removeBrackets: screen && field != "answer" && field != "zachet",
		}
		if field == "source" || field == "author" {
			src = e.addCredit(q, field, o, p, into, src)
			continue
		}
		if !first {
			p.addRaw("\n", "")
		}
		first = false
		p.addRaw(e.labelFor(q, field)+": ", "bold")
		e.addValue(p, v, o)
	}
}

// addCredit writes a source or an author and returns the paragraph credits go
// into from now on.
func (e *exporter) addCredit(q *fsource.Question, field string, o textOpts, p, into, src *para) *para {
	v := q.Get(field)
	small := !e.opts.SameSourceAndAuthorSize
	if into != nil {
		into.addRaw("\n", "")
		if small {
			into.sz = srcSz
		}
		into.addRaw(e.labelFor(q, field)+": ", "bold")
		e.addValue(into, v, o)
		return src
	}
	switch {
	case field == "source" || (small && src == nil):
		src = e.addPara()
		src.keepLines = true
		if small {
			src.sz, src.spacingBefore = srcSz, srcGapTw
		}
	case src != nil:
		src.addRaw("\n", "")
	default:
		// An author with no source and no shrinking to open a paragraph
		// of its own trails the answer instead.
		src = p
		src.addRaw("\n", "")
	}
	src.addRaw(e.labelFor(q, field)+": ", "bold")
	e.addValue(src, v, o)
	return src
}

// renderQuestionText writes the question's text after its label paragraph p,
// setting each handout apart as a captioned box (handoutTable) — the ones of a
// field of their own and the ones the text holds on lines of their own.
func (e *exporter) renderQuestionText(q *fsource.Question, p *para, screen bool) {
	text := textOpts{nbsp: true, removeAccents: screen, removeBrackets: screen}
	pieces := inline.QuestionPieces(q.Get("handout"), q.Get("question"), e.labelFor(q, "handout"))
	if pieces == nil {
		// SI runs the question on from its point value; ChGK breaks the line after the label.
		if !e.opts.NoParagraph && !e.opts.siMode() {
			p.addRaw("\n", "")
		}
		e.addValue(p, q.Get("question"), text)
		return
	}
	if !pieces[0].Handout && !e.opts.NoParagraph && !e.opts.siMode() {
		p.addRaw("\n", "")
	}
	for _, pc := range pieces {
		if pc.Handout {
			p.keepNext = true
			width := e.handoutBoxTw(pc.Label, pc.Value)
			t := &handoutTable{caption: &para{keepNext: true, sz: handoutCaptionSz}, box: &para{center: width > 0}, width: width}
			t.caption.addRaw(pc.Label, "")
			e.addValue(t.box, pc.Value, textOpts{removeAccents: screen, removeBrackets: screen})
			e.body = append(e.body, t)
			p = nil
			continue
		}
		if p == nil {
			p = e.addPara()
			p.keepLines, p.spacingBefore = true, handoutGapTw
		}
		e.addValue(p, pc.Value, text)
	}
}

func (e *exporter) questionLabel(q *fsource.Question, onlyNumber bool) string {
	num := ""
	if n := q.Get("number"); n != nil {
		num = fmt.Sprintf("%v", n)
	}
	if onlyNumber {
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

// addValue renders a field value (string or list) into the paragraph's runs.
func (e *exporter) addValue(p *para, v any, o textOpts) {
	switch val := v.(type) {
	case string:
		e.addRuns(p, val, o)
	case []any:
		// [preamble, [items…]] renders the preamble then a numbered list; a flat
		// list renders just the numbered items (mirrors format_docx_element).
		if len(val) >= 2 {
			if items, ok := val[1].([]any); ok {
				e.addRuns(p, fmt.Sprintf("%v", val[0]), o)
				for i, it := range items {
					p.addRaw(fmt.Sprintf("\n%d. ", i+1), "")
					e.addRuns(p, fmt.Sprintf("%v", it), o)
				}
				return
			}
		}
		for i, it := range val {
			p.addRaw(fmt.Sprintf("\n%d. ", i+1), "")
			e.addRuns(p, fmt.Sprintf("%v", it), o)
		}
	}
}

// addRuns tokenizes inline 4s markup and appends one run per token. A (PAGEBREAK)
// starts a new paragraph and the rest of the text goes there, so the paragraph it
// was called with may not be the one it ends in — as in chgksuite.
func (e *exporter) addRuns(p *para, text string, o textOpts) {
	if o.removeAccents {
		text = inline.RemoveAccents(text)
	}
	if o.removeBrackets {
		text = inline.RemoveSquareBrackets(text)
	} else {
		text = inline.ReplaceEscaped(text)
	}
	for _, r := range inline.Parse(text, e.links) {
		switch r.Kind {
		case "linebreak":
			p.addRaw("\n", "")
		case "pagebreak":
			if e.opts.Spoilers == SpoilersDots {
				for i := 0; i < dotLines; i++ {
					e.addPara().addRaw(".", "")
				}
				p = e.addPara()
			} else {
				p = e.addPara()
				p.runs = append(p.runs, pageBreakRun)
			}
		case "img":
			p.runs = append(p.runs, e.embedImage(r.Text))
		case "screen":
			text := r.ForPrint
			if o.screen() {
				text = r.ForScreen
			}
			e.addContent(p, text, "", o)
		case "hyperlink":
			// A whitened hyperlink is printed as its own (whitened) text, not as
			// a link — an invisible link is a trap in a printout.
			if o.whiten {
				e.addContent(p, r.Text, "", o)
				continue
			}
			e.addHyperlink(p, r)
		default:
			e.addContent(p, r.Text, r.Kind, o)
		}
	}
}

// runXML converts text into one <w:r>, splitting "\n"/"\r"→<w:br/> and
// "\t"→<w:tab/> within the run (the python-docx _RunContentAppender algorithm).
// xml:space="preserve" is added per <w:t> only when its text has leading or
// trailing whitespace; an empty run with no props serializes as <w:r/>.
func runXML(text, rpr string) string {
	var content strings.Builder
	var buf []rune
	flush := func() {
		if len(buf) == 0 {
			return
		}
		s := string(buf)
		content.WriteString("<w:t")
		if strings.TrimSpace(s) != s {
			content.WriteString(` xml:space="preserve"`)
		}
		content.WriteString(">" + xmlEscape(s) + "</w:t>")
		buf = buf[:0]
	}
	for _, r := range text {
		switch r {
		case '\t':
			flush()
			content.WriteString("<w:tab/>")
		case '\n', '\r':
			flush()
			content.WriteString("<w:br/>")
		case nbHyphenRune:
			flush()
			content.WriteString("<w:noBreakHyphen/>")
		default:
			buf = append(buf, r)
		}
	}
	flush()
	c := content.String()
	if rpr == "" && c == "" {
		return "<w:r/>"
	}
	return "<w:r>" + rpr + c + "</w:r>"
}

// rPr renders run properties. Child order follows the OOXML CT_RPr schema
// (b, i, smallCaps, strike, sz, szCs, u).
func rPr(kind string, sz int, whiten bool) string {
	var props string
	if whiten {
		props += `<w:rStyle w:val="Whitened"/>`
	}
	if strings.Contains(kind, "bold") {
		props += "<w:b/>"
	}
	if strings.Contains(kind, "italic") {
		props += "<w:i/>"
	}
	if kind == "sc" {
		props += "<w:smallCaps/>"
	}
	if kind == "strike" {
		props += "<w:strike/>"
	}
	props += szXML(sz)
	if strings.Contains(kind, "underline") {
		props += `<w:u w:val="single"/>`
	}
	if props == "" {
		return ""
	}
	return "<w:rPr>" + props + "</w:rPr>"
}

func szXML(sz int) string {
	if sz == 0 {
		return ""
	}
	return fmt.Sprintf(`<w:sz w:val="%d"/><w:szCs w:val="%d"/>`, sz, sz)
}

func brk() string { return "<w:r><w:br/></w:r>" }

// pageBreakRun is the run python-docx's add_page_break puts in its paragraph.
const pageBreakRun = `<w:r><w:br w:type="page"/></w:r>`

// dotLines is how many lines of dots spoilers=dots pushes an answer down by.
const dotLines = 30

func xmlEscape(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	return s
}

// ── repackage template.docx with the generated body + embedded images ──

var reBodyOpen = regexp.MustCompile(`<w:body[^>]*>`)

func (e *exporter) repackage(body string) ([]byte, error) {
	template, err := e.opts.template()
	if err != nil {
		return nil, err
	}
	zr, err := zip.NewReader(bytes.NewReader(template), int64(len(template)))
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			return nil, err
		}
		switch f.Name {
		case "word/document.xml":
			data = []byte(injectBody(string(data), body))
		case "word/_rels/document.xml.rels":
			if len(e.rels) > 0 {
				data = []byte(injectRels(string(data), e.rels))
			}
		case "[Content_Types].xml":
			if len(e.media) > 0 {
				data = []byte(injectMediaContentTypes(string(data), e.media))
			}
		}
		w, err := zw.Create(f.Name)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write(data); err != nil {
			return nil, err
		}
	}
	// add the media parts
	for _, m := range e.media {
		w, err := zw.Create("word/" + m.partName)
		if err != nil {
			return nil, err
		}
		if _, err := w.Write(m.data); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// injectBody replaces the template body's content with our paragraphs, keeping
// the closing <w:sectPr> (page size / margins / header & footer refs).
func injectBody(docXML, body string) string {
	openLoc := reBodyOpen.FindStringIndex(docXML)
	closeIdx := strings.LastIndex(docXML, "</w:body>")
	if openLoc == nil || closeIdx < 0 {
		return docXML
	}
	inner := docXML[openLoc[1]:closeIdx]
	sect := ""
	if s := strings.LastIndex(inner, "<w:sectPr"); s >= 0 {
		if end := strings.Index(inner[s:], "</w:sectPr>"); end >= 0 {
			sect = inner[s : s+end+len("</w:sectPr>")]
		} else {
			sect = inner[s:]
		}
	}
	return docXML[:openLoc[1]] + body + sect + docXML[closeIdx:]
}

func injectRels(rels string, items []relItem) string {
	var add strings.Builder
	for _, m := range items {
		if m.external {
			fmt.Fprintf(&add, `<Relationship Id="%s" Type="%s" Target="%s" TargetMode="External"/>`, m.id, m.typ, xmlEscape(m.target))
		} else {
			fmt.Fprintf(&add, `<Relationship Id="%s" Type="%s" Target="%s"/>`, m.id, m.typ, xmlEscape(m.target))
		}
	}
	return strings.Replace(rels, "</Relationships>", add.String()+"</Relationships>", 1)
}

// injectMediaContentTypes declares a <Default> for every image extension the
// document actually embeds. Word refuses to open a part whose extension has no
// content type, so this has to follow what imgconv.ForExport chose, not a fixed
// guess.
func injectMediaContentTypes(ct string, media []mediaItem) string {
	types := map[string]string{"png": "image/png", "jpg": "image/jpeg"}
	var add strings.Builder
	for _, ext := range []string{"jpg", "png"} { // deterministic order
		if !slices.ContainsFunc(media, func(m mediaItem) bool { return m.ext == ext }) {
			continue
		}
		if strings.Contains(ct, `Extension="`+ext+`"`) {
			continue
		}
		fmt.Fprintf(&add, `<Default Extension="%s" ContentType="%s"/>`, ext, types[ext])
	}
	if add.Len() == 0 {
		return ct
	}
	return strings.Replace(ct, "</Types>", add.String()+"</Types>", 1)
}

// ── the screen-versions table (DocxExporter._add_question_columns) ──

// cellWidth is half the template's text width in twips: A4 (11906) less its
// 1080-twip margins, split in two — what python-docx computes for a two-column
// autofit table.
const cellWidth = 4873

// The handout box (add_handout_table in chgksuite's docx.py): a two-row table,
// the caption borderless and close above the bordered handout.
const (
	handoutCaptionSz       = 20  // 10pt, in half-points
	handoutBorderEighths   = 8   // 1pt, in eighths of a point
	handoutBoxMarginTw     = 100 // above and below the handout, inside the frame
	handoutCaptionMarginTw = 20  // between the caption and the frame
)

// handoutTable is the handout box. width is in twips, for a one-line handout
// set in a box as wide as it or its caption (handoutBoxTw), and centred there;
// 0 is the page's width.
type handoutTable struct {
	caption, box *para
	width        int
}

func (t *handoutTable) xml() string {
	var b strings.Builder
	col := fullWidthTw
	if t.width == 0 {
		b.WriteString(`<w:tbl><w:tblPr><w:tblW w:type="pct" w:w="5000"/>`)
	} else {
		col = t.width
		fmt.Fprintf(&b, `<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="%d"/><w:tblLayout w:type="fixed"/>`, col)
	}
	b.WriteString(`<w:tblLook w:firstColumn="1" w:firstRow="1" w:lastColumn="0" w:lastRow="0" w:noHBand="0" w:noVBand="1" w:val="04A0"/></w:tblPr>`)
	fmt.Fprintf(&b, `<w:tblGrid><w:gridCol w:w="%d"/></w:tblGrid>`, col)
	// The caption has no left margin: it starts where the frame does.
	fmt.Fprintf(&b, `<w:tr><w:tc><w:tcPr><w:tcW w:type="dxa" w:w="%d"/>`, col)
	fmt.Fprintf(&b, `<w:tcMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="%d" w:type="dxa"/></w:tcMar>`, handoutCaptionMarginTw)
	b.WriteString("</w:tcPr>" + t.caption.xml() + "</w:tc></w:tr>")
	fmt.Fprintf(&b, `<w:tr><w:tc><w:tcPr><w:tcW w:type="dxa" w:w="%d"/><w:tcBorders>`, col)
	for _, edge := range []string{"top", "left", "bottom", "right"} {
		fmt.Fprintf(&b, `<w:%s w:val="single" w:sz="%d" w:space="0" w:color="000000"/>`, edge, handoutBorderEighths)
	}
	fmt.Fprintf(&b, `</w:tcBorders><w:tcMar><w:top w:w="%d" w:type="dxa"/><w:bottom w:w="%d" w:type="dxa"/></w:tcMar>`, handoutBoxMarginTw, handoutBoxMarginTw)
	b.WriteString("</w:tcPr>" + t.box.xml() + "</w:tc></w:tr></w:tbl>")
	return b.String()
}

// table is the one-row, two-column table the add_versions_columns screen mode
// puts a question in, one copy per cell, one paragraph per copy.
type table struct{ cells [2]*para }

func (t *table) xml() string {
	var b strings.Builder
	b.WriteString(`<w:tbl><w:tblPr><w:tblW w:type="auto" w:w="0"/><w:tblLayout w:type="autofit"/>` +
		`<w:tblLook w:firstColumn="1" w:firstRow="1" w:lastColumn="0" w:lastRow="0" w:noHBand="0" w:noVBand="1" w:val="04A0"/></w:tblPr>`)
	fmt.Fprintf(&b, `<w:tblGrid><w:gridCol w:w="%d"/><w:gridCol w:w="%d"/></w:tblGrid><w:tr>`, cellWidth, cellWidth)
	for _, c := range t.cells {
		fmt.Fprintf(&b, `<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="%d"/>`, cellWidth)
		// chgksuite writes w:topBorder/w:leftBorder/… rather than the schema's
		// w:tcBorders>w:top; Word draws the borders anyway, and parity is parity.
		for _, edge := range []string{"top", "left", "bottom", "right"} {
			fmt.Fprintf(&b, `<w:%sBorder w:val="single" w:sz="4" w:space="0" w:color="auto"/>`, edge)
		}
		b.WriteString("</w:tcPr>" + c.xml() + "</w:tc>")
	}
	b.WriteString("</w:tr></w:tbl>")
	return b.String()
}
