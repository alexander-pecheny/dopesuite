// Package credits reads who made a packet, for a site that credits the
// people behind each question while the questions are still secret.
//
// It returns the packet's shape (tours and their question numbers), every
// credits paragraph — the meta and editor-line paragraphs, wherever they stand —
// with its position, and each question's «Автор:» field. No other question
// field is read for the credits. The site turns this into player links and
// question numbers; none of the text is published.
//
// Question is the one exception: it gives one question whole, for the site's
// appeal jury, who rule on that question.
package credits

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/third_party/lingua-go"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/chgkimport"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/docread"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/rtfread"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/textenc"
)

// Tour is one tour heading of the packet and the questions under it, numbered
// through the whole packet from 1. A tour with no questions has First 0.
type Tour struct {
	Label  string `json:"label"`
	First  int    `json:"first"`
	Last   int    `json:"last"`
	Warmup bool   `json:"warmup,omitempty"`
}

// Paragraph is one credits paragraph. Tour is the index of the tour it stands
// in, -1 for the preamble; Next is the number of the first question after it
// (0 when none follows in its tour), so a paragraph in a tour's header has
// Next == that tour's First and one between questions 4 and 5 has Next == 5.
// Editor marks the typed editor line («#EDITOR»).
type Paragraph struct {
	Text   string `json:"text"`
	Tour   int    `json:"tour"`
	Next   int    `json:"next"`
	Editor bool   `json:"editor,omitempty"`
}

// Author is a question's «Автор:» field as written.
type Author struct {
	Question int    `json:"question"`
	Text     string `json:"text"`
}

// Credits is what a packet says about its people. Questions counts the
// numbered questions (warm-up ones are not numbered). Sources are the files
// read — inside a zip, the ones picked as the packet. Language is the packet's
// language as chgksuite's --language code, "ru" for Russian: a site holding the
// same packet in several languages credits from the Russian one, whose names
// match its players best.
type Credits struct {
	Language   string      `json:"language"`
	Questions  int         `json:"questions"`
	Tours      []Tour      `json:"tours"`
	Paragraphs []Paragraph `json:"paragraphs"`
	Authors    []Author    `json:"authors"`
	Sources    []string    `json:"sources"`
}

// Options tune the reading.
type Options struct {
	// Questions is how many questions the tournament has; 0 when unknown. In a
	// zip it picks the packet out of the other documents (handouts, spare
	// questions, an answer sheet): the file with exactly that many questions, or
	// the files of one format that add up to it.
	Questions int
	// PDFToText is the pdftotext binary (poppler) PDFs are read with; empty
	// means "pdftotext" on PATH. With none available, PDFs are skipped.
	PDFToText string
	// Member is the archive's file to read as the packet, by its path in the
	// archive (Members lists them): the organizer's choice over pick's. Ignored
	// for a single document.
	Member string
	// images keeps the files' pictures (Question).
	images bool
}

// maxInflated bounds the total uncompressed size of the documents read out of a
// zip — the same 150 MB the rating site allows for an upload, so a small archive
// that inflates far past it (a zip bomb) is refused as soon as it crosses.
const maxInflated = 150 << 20

// A Своя игра theme is five questions worth siStep to siTopPoints.
const (
	siStep      = 10
	siTopPoints = 50
)

const (
	// languageSample is how much of the text lingua reads.
	languageSample = 20000
	// minLanguageRunes is the least text lingua is trusted to tell apart.
	minLanguageRunes = 200
	pdftotextTimeout = 30 * time.Second
	// wrappedLineRunes is how long a PDF line is when it ran to the margin.
	wrappedLineRunes = 40
)

// ErrEncrypted is a file, or every candidate in an archive, under a password:
// nothing can be read, and nothing is wrong with the reader either.
var ErrEncrypted = errors.New("encrypted")

// ErrNoMember is Options.Member naming no document with questions in the archive.
var ErrNoMember = errors.New("no such packet in the archive")

// documents are the formats a packet can come in; archives hold any number of them.
var (
	documents = []string{".docx", ".doc", ".4s", ".pdf", ".rtf", ".txt"}
	archives  = []string{".zip", ".rar", ".7z"}
)

// Read extracts the credits of one uploaded file. The name's extension picks the
// format: .docx, .doc, .4s, .pdf, .rtf, .txt, or a .zip, .rar or .7z holding any
// number of those (images and everything else in an archive are ignored). An
// archive member that can't be unpacked or parsed is skipped. An archive with no
// packet in it (handouts, audio) reads as 0 questions; an error means nothing at
// all could be read, and wraps ErrEncrypted when a password stood in the way.
func Read(name string, data []byte, opt Options) (*Credits, error) {
	ext := strings.ToLower(path.Ext(name))
	switch {
	case slices.Contains(archives, ext):
		return readArchive(ext, data, opt)
	case slices.Contains(documents, ext):
		f, err := readOne(name, data, opt)
		if err != nil {
			return nil, err
		}
		return merge([]file{f}), nil
	}
	return nil, fmt.Errorf("%w: %s", chgkimport.ErrUnsupported, path.Ext(name))
}

// file is one parsed packet file, numbered from its own first question,
// before merging.
type file struct {
	name       string
	format     string // docx, doc, 4s, pdf, rtf or txt
	language   string // chgksuite's --language code, "" for Russian
	questions  int
	tours      []Tour
	paragraphs []Paragraph
	authors    []Author
	// tableQuestions and plainQuestions count the questions whose text was read
	// out of a table row and the others with any text: see columns.
	tableQuestions, plainQuestions int
	doc                            fsource.Doc // the file as chgksuite parsed it; Question reads it
	// images are the pictures the file carries (a .docx), or the archive beside
	// it: read only for Question.
	images []chgkimport.Image
}

// Uzbek Cyrillic writes ў, қ, ғ and ҳ. Belarusian has ў but none of the others;
// Kazakh and Tajik have қ and ғ but also letters Uzbek lacks.
const (
	uzbekLetters    = "ўқғҳЎҚҒҲ"
	notUzbekLetters = "әөұүіңһӣҷӯӘӨҰҮІҢҺӢҶӮ"
	minUzbekLetters = 10
)

func isUzbekCyrillic(text string) bool {
	var hasU, hasH bool
	uzbek := 0
	for _, r := range text {
		switch {
		case strings.ContainsRune(notUzbekLetters, r):
			return false
		case strings.ContainsRune(uzbekLetters, r):
			uzbek++
			hasU = hasU || r == 'ў' || r == 'Ў'
			hasH = hasH || r == 'ҳ' || r == 'Ҳ' || r == 'қ' || r == 'Қ'
		}
	}
	return uzbek >= minUzbekLetters && hasU && hasH
}

func readOne(name string, data []byte, opt Options) (file, error) {
	format := strings.TrimPrefix(strings.ToLower(path.Ext(name)), ".")
	var source string
	if format == "4s" {
		res, err := chgkimport.Parse(name, data, "chgk")
		if err != nil {
			return file{}, err
		}
		source = res.Source
		doc := fsource.Parse(source, "chgk")
		f := dropLeadingWarmup(fromDoc(doc, betweenNumbers(doc)), opt.Questions)
		f.name, f.format, f.language, f.doc = name, format, language(source), doc
		return f, nil
	}
	var text string
	var images []chgkimport.Image
	// Pictures get the names chgksuite gives a .docx's: the file's name first.
	prefix := strings.ReplaceAll(strings.TrimSuffix(name, path.Ext(name)), " ", "_") + "_"
	switch format {
	case "pdf":
		var t string
		var err error
		if opt.images {
			t, images, err = pdfTextImages(data, opt.PDFToText, prefix)
		} else {
			t, err = pdfText(data, opt.PDFToText)
		}
		if err != nil {
			return file{}, err
		}
		text = unwrap(t)
	case "doc":
		var t string
		var err error
		if opt.images {
			var pics []docread.Image
			t, pics, err = docread.ToTextImages(data, prefix)
			for _, p := range pics {
				images = append(images, chgkimport.Image{Name: p.Name, Data: p.Data})
			}
		} else {
			t, err = docread.ToText(data)
		}
		if errors.Is(err, docread.ErrEncrypted) {
			return file{}, fmt.Errorf("%w: %v", ErrEncrypted, err)
		}
		if err != nil {
			return file{}, err
		}
		text = t
	case "rtf":
		var t string
		var err error
		if opt.images {
			var pics []rtfread.Image
			t, pics, err = rtfread.ToTextImages(data, prefix)
			for _, p := range pics {
				images = append(images, chgkimport.Image{Name: p.Name, Data: p.Data})
			}
		} else {
			t, err = rtfread.ToText(data)
		}
		if err != nil {
			return file{}, err
		}
		text = t
	case "txt":
		t, err := textenc.Decode(data, "")
		if err != nil {
			return file{}, err
		}
		text = t
	default:
		if isEncryptedOffice(data) {
			return file{}, fmt.Errorf("%w: password-protected Word file", ErrEncrypted)
		}
		t, err := chgkimport.DocxText(data)
		if err != nil {
			return file{}, err
		}
		text = t
	}
	if isSI(text) {
		// Not a ЧГК packet: it credits nobody and, in a zip, is not picked.
		return file{name: name, format: format}, nil
	}
	// Field markers differ by language («Вопрос» / «Запитання» / «Пытанне»):
	// parse in the language the packet is written in.
	lang := language(text)
	// written is the text parser's structure, with the number the packet writes
	// for each question. The credits go by those numbers when they add up to the
	// tournament's; else they read the 4s, which numbers the questions by
	// counting them.
	var written fsource.Doc
	if format != "docx" {
		written = chgkimport.ParseTextDocIn(text, lang)
		source = strings.TrimSpace(fsource.Compose(written, fsource.NumbersDefault))
	} else {
		res, err := chgkimport.ParseDocxIn(name, data, lang)
		if err != nil {
			return file{}, err
		}
		source, written = res.Source, res.Doc
		if opt.images {
			images = res.Images
		}
	}
	f, ok := fromWritten(written, opt.Questions)
	if !ok {
		f = dropLeadingWarmup(fromDoc(fsource.Parse(source, "chgk"), betweenNumbers(written)), opt.Questions)
	}
	f.name, f.format, f.language, f.doc, f.images = name, format, lang, written, images
	return f, nil
}

// reNumberedLine is a line opening with a question number.
var reNumberedLine = regexp.MustCompile(`^\s*(\d{1,3})\s*[.)]`)

// isSI tells a Своя игра file, which tournaments attach beside the packet:
// themes of five questions numbered by points, 10 to 50. Read as ЧГК, its
// questions count as the packet's and its theme list as credits. Two whole
// themes — numbered lines 10, 20, 30, 40, 50 in a row with no other number
// between them — are enough; a ЧГК packet's 10 is followed by 11.
func isSI(text string) bool {
	themes, want := 0, siStep
	for _, line := range strings.Split(text, "\n") {
		m := reNumberedLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		n, _ := strconv.Atoi(m[1])
		switch {
		case n == want && n == siTopPoints:
			themes, want = themes+1, siStep
		case n == want:
			want += siStep
		case n == siStep:
			want = n + siStep
		default:
			want = siStep
		}
	}
	return themes >= 2
}

// detector is built once: a model over the languages chgksuite reads.
var detector = lingua.NewLanguageDetectorBuilder().
	FromLanguages(lingua.Russian, lingua.Ukrainian, lingua.Belarusian, lingua.Kazakh, lingua.English, lingua.Serbian, lingua.Azerbaijani, lingua.Romanian).
	Build()

// language names a packet's language as chgksuite's --language code ("" is
// Russian), by lingua's n-gram model over the first 20 000 bytes of text. Too
// little text to tell (an image-only file) reads as Russian. Uzbek, which lingua
// does not know, is told by its letters first.
func language(text string) string {
	if len(text) > languageSample {
		text = text[:languageSample]
	}
	if utf8.RuneCountInString(strings.TrimSpace(text)) < minLanguageRunes {
		return ""
	}
	if isUzbekCyrillic(text) {
		return "uz_cyr"
	}
	l, ok := detector.DetectLanguageOf(text)
	if !ok {
		return ""
	}
	switch l {
	case lingua.Ukrainian:
		return "ua"
	case lingua.Belarusian:
		return "by"
	case lingua.Kazakh:
		return "kz_cyr"
	case lingua.English:
		return "en"
	case lingua.Serbian:
		return "sr"
	case lingua.Azerbaijani:
		return "az"
	case lingua.Romanian:
		return "ro"
	}
	return ""
}

// formats is the order formats are trusted in: a docx is the organizer's own
// file, a doc too but read without its list numbers, a 4s is already
// structured, a PDF is text recovered from a layout.
var formats = []string{"docx", "doc", "4s", "pdf"}

// pick chooses which of an archive's files are the packet. A packet laid out
// in columns is left out while another file remains. Files are grouped by
// format and language, the most trusted format first and, within it, Russian
// first: an archive with the packet in Russian and in Ukrainian credits from the
// Russian one, whose names match the site's players. With the question count
// known, group by group: one file holding exactly that many questions, else all
// files of the group if together they hold it (one file per tour). Otherwise
// the first group: when its files repeat a tour heading they are copies of the
// packet (plain, with versions, two columns), and the one nearest the question
// count is read, the smallest when it is unknown; else its biggest file alone when it has at least
// twice the questions of the next (the packet beside spare questions), else
// all of them.
func pick(files []file, questions int) []file {
	if plain := slices.DeleteFunc(slices.Clone(files), columns); len(plain) > 0 {
		files = plain
	}
	groups, order := groupFiles(files)
	if questions > 0 {
		if g := matchCount(groups, order, questions); g != nil {
			return g
		}
	}
	for _, k := range order {
		g := groups[k]
		if len(g) == 0 {
			continue
		}
		if repeatsTour(g) {
			nearest := slices.MinFunc(g, func(a, b file) int {
				return cmp.Compare(abs(a.questions-questions), abs(b.questions-questions))
			})
			return []file{nearest}
		}
		biggest := slices.Clone(g)
		sort.SliceStable(biggest, func(i, j int) bool { return biggest[i].questions > biggest[j].questions })
		if len(biggest) == 1 || biggest[0].questions >= 2*biggest[1].questions {
			return biggest[:1]
		}
		return g
	}
	return files
}

// columns reports whether every question of the file that has any text sits
// in a table: the packet laid out in two columns (the host's version beside
// the screen's), a copy of a plain one. Its fields run on past the cell
// borders («Автор: Дмитрий Пономарев | Версия для экрана Вопрос 2. … О. Генри
// …»), so an archive's other files are read instead.
func columns(f file) bool {
	return f.tableQuestions > 0 && f.plainQuestions == 0
}

// repeatsTour reports whether two of the files have a tour heading in common.
func repeatsTour(files []file) bool {
	seen := map[string]bool{}
	for _, f := range files {
		labels := map[string]bool{}
		for _, t := range f.tours {
			labels[t.Label] = true
		}
		for l := range labels {
			if seen[l] {
				return true
			}
			seen[l] = true
		}
	}
	return false
}

func abs(n int) int { return max(n, -n) }

type groupKey struct{ format, language string }

// groupFiles groups the files by format and language, each group in natural
// order of its names, and lists the groups most trusted first.
func groupFiles(files []file) (map[groupKey][]file, []groupKey) {
	groups := map[groupKey][]file{}
	for _, f := range dedupe(files) {
		k := groupKey{f.format, f.language}
		groups[k] = append(groups[k], f)
	}
	var order []groupKey
	for _, format := range formats {
		var langs []string
		for k := range groups {
			if k.format == format {
				langs = append(langs, k.language)
			}
		}
		sort.Strings(langs) // "" (Russian) sorts first
		for _, l := range langs {
			order = append(order, groupKey{format, l})
		}
	}
	for _, g := range groups {
		sort.SliceStable(g, func(i, j int) bool { return naturalLess(g[i].name, g[j].name) })
	}
	return groups, order
}

// matchCount finds, group by group, one file holding exactly questions, or a
// group holding them together; nil when there is none.
func matchCount(groups map[groupKey][]file, order []groupKey, questions int) []file {
	for _, k := range order {
		sum := 0
		for _, f := range groups[k] {
			if f.questions == questions {
				return []file{f}
			}
			sum += f.questions
		}
		if sum == questions {
			return groups[k]
		}
	}
	return nil
}

// betterCopy says a should stand for the packet rather than b, its copy: the
// one with more credits paragraphs; on a tie, the one nearer the archive's root
// (a variant goes in a folder of its own: «online/экран.4s»), then the one
// first in natural order. The order the archive lists its files in never
// decides it.
func betterCopy(a, b file) bool {
	if pa, pb := len(a.paragraphs), len(b.paragraphs); pa != pb {
		return pa > pb
	}
	if da, db := strings.Count(a.name, "/"), strings.Count(b.name, "/"); da != db {
		return da < db
	}
	return naturalLess(a.name, b.name)
}

// dedupe drops a file that repeats another of its format — the same packet
// twice in one archive («пакет.docx» and «пакет для ведущих.docx»): same
// language, question count and tour headings (a translation keeps «Тур 1», so
// the language tells it from a copy). betterCopy picks the one
// that stays.
func dedupe(files []file) []file {
	type sig struct {
		format string
		key    string
	}
	best := map[sig]int{}
	var out []file
	for _, f := range files {
		labels := make([]string, len(f.tours))
		for i, t := range f.tours {
			labels[i] = t.Label
		}
		k := sig{f.format, fmt.Sprint(f.language, f.questions, labels)}
		if i, ok := best[k]; ok {
			if betterCopy(f, out[i]) {
				out[i] = f
			}
			continue
		}
		best[k] = len(out)
		out = append(out, f)
	}
	return out
}

// pdfText runs pdftotext over a PDF: reading order, no layout.
func pdfText(data []byte, bin string) (string, error) {
	if bin == "" {
		bin = "pdftotext"
	}
	if _, err := exec.LookPath(bin); err != nil {
		return "", fmt.Errorf("pdftotext not available: %w", err)
	}
	tmp, err := os.CreateTemp("", "credits-*.pdf")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return "", err
	}
	tmp.Close()
	ctx, cancel := context.WithTimeout(context.Background(), pdftotextTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "-enc", "UTF-8", "-nopgbrk", tmp.Name(), "-").Output()
	if ee := (*exec.ExitError)(nil); errors.As(err, &ee) && bytes.Contains(ee.Stderr, []byte("Incorrect password")) {
		return "", fmt.Errorf("%w: password-protected PDF", ErrEncrypted)
	}
	if err != nil {
		return "", fmt.Errorf("pdftotext: %w", err)
	}
	return string(out), nil
}

// reLabelStart is a line that opens a field or a block, and so never continues
// the line above it.
var reLabelStart = regexp.MustCompile(`^(?i:вопрос|ответ|зач[её]т|незач[её]т|комментари|источник|автор|редактор|тур(\s|$)|раздат|\d+[.)])`)

// unwrap joins the lines a PDF broke a paragraph into, which the text parser
// would otherwise read as separate paragraphs. A line continues the one above
// when that one is long (a wrapped line runs to the margin; headings are short),
// ends without closing punctuation, and this one does not open a field.
func unwrap(text string) string {
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	var out []string
	for _, line := range lines {
		line = strings.TrimRight(line, " \t")
		if n := len(out); n > 0 && line != "" && out[n-1] != "" {
			prev := out[n-1]
			last, _ := utf8.DecodeLastRuneInString(prev)
			if utf8.RuneCountInString(prev) >= wrappedLineRunes && !strings.ContainsRune(".!?:;»)\"…", last) &&
				!reLabelStart.MatchString(strings.TrimSpace(line)) {
				out[n-1] = prev + " " + strings.TrimSpace(line)
				continue
			}
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// reWarmup is a tour heading of warm-up questions, which the tournament does
// not count.
var reWarmup = regexp.MustCompile(`^(?i:разминк)`)

// betweenNumbers finds the questions the packet leaves out of its own count:
// one with no number written, standing between «Вопрос 24» and «Вопрос 25»
// («Предварительный вопрос» at the head of a tour). It gives them by their
// place among written's questions, counting from 0. Counting such a question
// would push every number after it one up against the packet's.
func betweenNumbers(written fsource.Doc) map[int]bool {
	// 0 is no number written, -1 a number that is not one.
	var numbers []int
	for _, p := range written {
		q, ok := p.Content.(*fsource.Question)
		if !ok || p.Type != "Question" {
			continue
		}
		n := 0
		if q.Has("number") {
			if v, err := strconv.Atoi(strings.TrimSpace(text(q.Get("number")))); err == nil && v > 0 {
				n = v
			} else {
				n = -1
			}
		}
		numbers = append(numbers, n)
	}
	out := map[int]bool{}
	for i := 0; i < len(numbers); i++ {
		if numbers[i] != 0 {
			continue
		}
		j := i
		for j < len(numbers) && numbers[j] == 0 {
			j++
		}
		if i > 0 && j < len(numbers) && numbers[i-1] > 0 && numbers[j] == numbers[i-1]+1 {
			for k := i; k < j; k++ {
				out[k] = true
			}
		}
		i = j
	}
	return out
}

// fromDoc walks one parsed file: tour headings, «meta»/«editor» paragraphs and
// the author of each question. Nothing else of a question is read. The
// questions in uncounted, by their place among the file's, get no number.
func fromDoc(doc fsource.Doc, uncounted map[int]bool) file {
	f := file{}
	seen := 0
	tour := -1
	warmup := false
	var pending []int // paragraphs waiting for the next question's number
	for _, p := range doc {
		switch p.Type {
		case "section":
			label := text(p.Content)
			pending = f.openTour(label, tour, pending)
			warmup = f.tours[len(f.tours)-1].Warmup
			tour = len(f.tours) - 1
		case "meta", "editor":
			if s := text(p.Content); s != "" {
				f.paragraphs = append(f.paragraphs, Paragraph{Text: s, Tour: tour, Editor: p.Type == "editor"})
				pending = append(pending, len(f.paragraphs)-1)
			}
		case "Question":
			seen++
			// «Вопрос 0» is the warm-up even outside a «Разминка» heading.
			if q, ok := p.Content.(*fsource.Question); warmup || uncounted[seen-1] || ok && text(q.Get("number")) == "0" {
				continue
			}
			f.addQuestion(p, f.questions+1, tour, pending)
			pending = nil
		}
	}
	return f
}

// openTour starts a tour under the heading label; tour is the one open so
// far. It returns the paragraphs still waiting for a question.
func (f *file) openTour(label string, tour int, pending []int) []int {
	// A heading with no question under it before any real tour (a
	// contents line in the narrator's instructions) is not a tour: its
	// paragraphs belong to the preamble.
	if tour >= 0 && f.tours[tour].First == 0 && !f.tours[tour].Warmup && f.questions == 0 {
		for _, i := range pending {
			f.paragraphs[i].Tour = -1
		}
		f.tours = f.tours[:tour]
	}
	f.tours = append(f.tours, Tour{Label: label, Warmup: reWarmup.MatchString(label)})
	// A paragraph left at the end of a tour has no question after it;
	// the preamble's wait for the packet's first question.
	return slices.DeleteFunc(pending, func(i int) bool { return f.paragraphs[i].Tour >= 0 })
}

// addQuestion gives the next question its number n: the paragraphs waiting for it, the
// open tour's range and its author.
func (f *file) addQuestion(p fsource.Pair, n, tour int, pending []int) {
	f.questions = n
	for _, i := range pending {
		f.paragraphs[i].Next = n
	}
	if tour >= 0 {
		if f.tours[tour].First == 0 {
			f.tours[tour].First = n
		}
		f.tours[tour].Last = n
	}
	if q, ok := p.Content.(*fsource.Question); ok {
		switch body := text(q.Get("question")); {
		case strings.Contains(body, "|"):
			f.tableQuestions++
		case body != "":
			f.plainQuestions++
		}
		if s := text(q.Get("author")); s != "" {
			f.authors = append(f.authors, Author{Question: n, Text: s})
		}
	}
}

// dropLeadingWarmup un-numbers the questions that stand before the first tour
// heading of a packet that has tours: a warm-up question the packet did not
// put under «Разминка» (the preamble says «в пакете есть разминочный
// вопрос»). Numbering them would shift every tour by one against the
// tournament. When the count as parsed already equals the tournament's, the
// questions stay numbered — the packet simply has no heading for its first
// tour.
func dropLeadingWarmup(f file, want int) file {
	pre := questionsBeforeTours(f)
	if pre == 0 || len(f.tours) == 0 || (want > 0 && f.questions == want) {
		return f
	}
	shift := func(n int) int {
		if n == 0 {
			return 0
		}
		return max(1, n-pre)
	}
	for i := range f.tours {
		f.tours[i].First, f.tours[i].Last = shift(f.tours[i].First), shift(f.tours[i].Last)
	}
	for i := range f.paragraphs {
		f.paragraphs[i].Next = shift(f.paragraphs[i].Next)
	}
	f.authors = dropAuthors(f.authors, pre)
	f.questions -= pre
	return f
}

// questionsBeforeTours counts the questions before the first tour that has any.
func questionsBeforeTours(f file) int {
	for _, t := range f.tours {
		if t.First > 0 {
			return t.First - 1
		}
	}
	return 0
}

// dropAuthors forgets the authors of the first pre questions and renumbers
// the rest.
func dropAuthors(authors []Author, pre int) []Author {
	kept := authors[:0]
	for _, a := range authors {
		if a.Question > pre {
			a.Question -= pre
			kept = append(kept, a)
		}
	}
	return kept
}

// merge puts the files of a packet in order and joins them, renumbering the
// questions through. Files are ordered by the number of their first tour
// («Тур 3»), falling back to a natural sort of the file names, so a zip of one
// docx per tour comes out in tour order. A later file's preamble stands in that
// file's first tour (a per-tour docx often puts «Редактор — …» above its
// «Тур N»); a later file with no tour heading becomes a tour named after it.
func merge(files []file) *Credits {
	sort.SliceStable(files, func(i, j int) bool {
		ni, oki := firstTourNumber(files[i])
		nj, okj := firstTourNumber(files[j])
		if oki && okj && ni != nj {
			return ni < nj
		}
		return naturalLess(files[i].name, files[j].name)
	})
	out := &Credits{Language: "ru", Tours: []Tour{}, Paragraphs: []Paragraph{}, Authors: []Author{}, Sources: []string{}}
	if len(files) > 0 && files[0].language != "" {
		out.Language = files[0].language
	}
	shift := func(n, by int) int {
		if n == 0 {
			return 0
		}
		return n + by
	}
	for i, f := range files {
		out.Sources = append(out.Sources, f.name)
		offset, base := out.Questions, len(out.Tours)
		if i > 0 && len(f.tours) == 0 && f.questions > 0 {
			f.tours = []Tour{{Label: strings.TrimSuffix(path.Base(f.name), path.Ext(f.name)), First: 1, Last: f.questions}}
			for k := range f.paragraphs {
				f.paragraphs[k].Tour = 0
			}
		}
		for _, t := range f.tours {
			t.Label = truncate(t.Label, maxLabel)
			t.First, t.Last = shift(t.First, offset), shift(t.Last, offset)
			out.Tours = append(out.Tours, t)
		}
		for _, p := range f.paragraphs {
			if utf8.RuneCountInString(p.Text) > maxParagraph {
				continue // not a credit — dropped, not cut
			}
			switch {
			case p.Tour >= 0:
				p.Tour += base
			case i > 0 && len(f.tours) > 0:
				p.Tour = base
			}
			p.Next = shift(p.Next, offset)
			out.Paragraphs = append(out.Paragraphs, p)
		}
		for _, a := range f.authors {
			a.Question += offset
			a.Text = truncate(a.Text, maxAuthor)
			out.Authors = append(out.Authors, a)
		}
		out.Questions += f.questions
	}
	if len(out.Tours) > maxTours {
		out.Tours = out.Tours[:maxTours]
	}
	if len(out.Paragraphs) > maxParagraphs {
		out.Paragraphs = out.Paragraphs[:maxParagraphs]
	}
	if len(out.Authors) > maxAuthors {
		out.Authors = out.Authors[:maxAuthors]
	}
	return out
}

var reNumber = regexp.MustCompile(`\d+`)

func firstTourNumber(f file) (int, bool) {
	if len(f.tours) == 0 {
		return 0, false
	}
	m := reNumber.FindString(f.tours[0].Label)
	if m == "" {
		return 0, false
	}
	n, err := strconv.Atoi(m)
	return n, err == nil
}

// The input is an untrusted upload: a crafted file must not be able to make
// the output large. Real packets have a few dozen credits paragraphs.
const (
	maxTours      = 100
	maxParagraphs = 500
	maxParagraph  = 3000 // runes
	maxAuthors    = 1000
	maxAuthor     = 500 // runes
	maxLabel      = 200 // runes
)

func truncate(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// naturalLess compares names with digit runs taken as numbers: «тур 2» < «тур 10».
func naturalLess(a, b string) bool {
	ar, br := []rune(strings.ToLower(a)), []rune(strings.ToLower(b))
	for len(ar) > 0 && len(br) > 0 {
		if unicode.IsDigit(ar[0]) && unicode.IsDigit(br[0]) {
			da, db := digits(ar), digits(br)
			na, _ := strconv.Atoi(string(ar[:da]))
			nb, _ := strconv.Atoi(string(br[:db]))
			if na != nb {
				return na < nb
			}
			ar, br = ar[da:], br[db:]
			continue
		}
		if ar[0] != br[0] {
			return ar[0] < br[0]
		}
		ar, br = ar[1:], br[1:]
	}
	return len(ar) < len(br)
}

func digits(r []rune) int {
	n := 0
	for n < len(r) && unicode.IsDigit(r[n]) {
		n++
	}
	return n
}

// text flattens an element's content: a string as is, a list (fsource's
// process_list shapes) one item per line with its dash back.
func text(v any) string {
	switch c := v.(type) {
	case string:
		return strings.TrimSpace(c)
	case []any:
		var lines []string
		for _, item := range c {
			switch it := item.(type) {
			case string:
				lines = append(lines, "- "+it)
			case []any:
				for _, sub := range it {
					if s, ok := sub.(string); ok {
						lines = append(lines, "- "+s)
					}
				}
			}
		}
		// The [preamble, [items…]] form: the preamble is not an item.
		if len(c) == 2 {
			if pre, ok := c[0].(string); ok {
				if _, ok := c[1].([]any); ok {
					lines[0] = pre
				}
			}
		}
		return strings.TrimSpace(strings.Join(lines, "\n"))
	}
	return ""
}
