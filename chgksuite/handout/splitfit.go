package handout

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
)

// pdfConf returns a pdfcpu config with relaxed validation (typst PDFs are valid
// but don't always pass pdfcpu's strict checks).
func pdfConf() *model.Configuration {
	c := model.NewDefaultConfiguration()
	c.ValidationMode = model.ValidationRelaxed
	return c
}

// SplitFit is a Go port of chgksuite's `handouts split_fit`: for each handout
// block it finds the largest row count that still fits one page (binary search,
// using typst's own pagination via a page-count query rather than rendering +
// parsing PDFs), renders a fitted per-question PDF, builds an all-questions
// (one-team) PDF, and returns them all as a zip. Per-question + all-q PDFs are
// compressed with pdfcpu. typst measurement replaces chgksuite's pypdf path.
//
// The image-shrink refinement pass (fitBlock below) needs a Typesetter that can
// also measure; with one that cannot, image blocks simply keep their given size.
const splitFitMaxRows = 256

const (
	// truncEpsilon keeps a float that should be whole from flooring one below.
	truncEpsilon = 1e-9
	// resizeTolerance is how close two resize factors must be to count as equal.
	resizeTolerance = 1e-4
	// hundredths scales a value to two decimals.
	hundredths = 100
)

// newSFRun loads the run's files (typstInput's) into the typesetter.
func newSFRun(ctx context.Context, files map[string][]byte, a Args, ts Typesetter) (*sfRun, error) {
	if err := ts.SetImages(ctx, files); err != nil {
		return nil, err
	}
	return &sfRun{a: a, ts: ts}, nil
}

// FitRows returns the fitted row count per block (in order) — exported for parity
// tests against chgksuite's "final rows=N".
func FitRows(ctx context.Context, hndt string, images map[string][]byte, a Args, ts Typesetter) ([]int, error) {
	hndt, files, err := typstInput(hndt, images, a)
	if err != nil {
		return nil, err
	}
	r, err := newSFRun(ctx, files, a, ts)
	if err != nil {
		return nil, err
	}
	var rows []int
	for _, b := range parseSFBlocks(hndt) {
		best, _, err := r.fitBlock(ctx, b)
		if err != nil {
			return nil, err
		}
		rows = append(rows, best)
	}
	return rows, nil
}

func SplitFit(ctx context.Context, hndt string, images map[string][]byte, a Args, ts Typesetter) ([]byte, error) {
	sheets, allPDF, err := SplitFitSheets(ctx, hndt, images, a, ts)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, sh := range sheets {
		if err := zipFile(zw, fmt.Sprintf("q%s.pdf", sh.Question), sh.PDF); err != nil {
			return nil, err
		}
	}
	if err := zipFile(zw, "all_q.pdf", allPDF); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Sheet is one handout block fitted to its page: the question it is for (as
// split-fit names its file, zero-padded), how many teams one printed sheet
// serves, and the PDF.
type Sheet struct {
	Question      string
	TeamsPerSheet int
	PDF           []byte
}

// SplitFitSheets is SplitFit before the zip: the fitted sheets in block order,
// and the all-questions PDF that holds one team's worth of every handout.
func SplitFitSheets(ctx context.Context, hndt string, images map[string][]byte, a Args, ts Typesetter) ([]Sheet, []byte, error) {
	r, fitted, err := fitAll(ctx, hndt, images, a, ts)
	if err != nil {
		return nil, nil, err
	}
	sheets := make([]Sheet, 0, len(fitted))
	var allParts []string
	for _, f := range fitted {
		sheets = append(sheets, Sheet{Question: f.block.qnum(), TeamsPerSheet: f.block.teamsPerSheet(f.rows), PDF: f.pdf})
		allParts = append(allParts, strings.TrimRight(f.block.allQ(f.resize), "\n"))
	}
	// all-questions, one team each
	allPDF, err := r.renderPDF(ctx, strings.Join(allParts, "\n---\n")+"\n")
	if err != nil {
		return nil, nil, fmt.Errorf("all-q render: %w", err)
	}
	return sheets, allPDF, nil
}

func zipFile(zw *zip.Writer, name string, data []byte) error {
	w, err := zw.Create(name)
	if err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

// Pack is split_fit followed by pack: every block fitted to its page, and each
// page printed as many times as teams need, merged into one PDF for the colour
// printer and one for the other. Either is nil when nothing goes to it.
func Pack(ctx context.Context, hndt string, images map[string][]byte, a Args, ts Typesetter, teams int) (colour, bw []byte, err error) {
	_, fitted, err := fitAll(ctx, hndt, images, a, ts)
	if err != nil {
		return nil, nil, err
	}
	var colourPages, bwPages [][]byte
	for _, f := range fitted {
		pages, isColour, err := PackPages(f.hndt, teams)
		if err != nil {
			return nil, nil, fmt.Errorf("q%s: %w", f.block.qnum(), err)
		}
		for range pages {
			if isColour {
				colourPages = append(colourPages, f.pdf)
			} else {
				bwPages = append(bwPages, f.pdf)
			}
		}
	}
	if len(colourPages) > 0 {
		if colour, err = MergePDFs(colourPages, true); err != nil {
			return nil, nil, err
		}
	}
	if len(bwPages) > 0 {
		if bw, err = MergePDFs(bwPages, true); err != nil {
			return nil, nil, err
		}
	}
	return colour, bw, nil
}

// fittedBlock is one handout block fitted to its page: the source it was
// rendered from and the PDF.
type fittedBlock struct {
	block  sfBlock
	rows   int
	resize map[string]*string
	hndt   string
	pdf    []byte
}

// fitAll fits and renders every block, concurrently (bounded by CPU count),
// keeping them in block order.
func fitAll(ctx context.Context, hndt string, images map[string][]byte, a Args, ts Typesetter) (*sfRun, []fittedBlock, error) {
	hndt, files, err := typstInput(hndt, images, a)
	if err != nil {
		return nil, nil, err
	}
	r, err := newSFRun(ctx, files, a, ts)
	if err != nil {
		return nil, nil, err
	}
	blocks := parseSFBlocks(hndt)
	if len(blocks) == 0 {
		return nil, nil, errors.New("no handout blocks")
	}
	fitted := make([]fittedBlock, len(blocks))
	sem := make(chan struct{}, max(1, min(runtime.NumCPU(), len(blocks))))
	var wg sync.WaitGroup
	var once sync.Once
	var firstErr error
	fail := func(err error) { once.Do(func() { firstErr = err }) }
	for i, b := range blocks {
		wg.Add(1)
		go func(i int, b sfBlock) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			best, resize, err := r.fitBlock(ctx, b)
			if err != nil {
				fail(fmt.Errorf("q%s: %w", b.qnum(), err))
				return
			}
			src := b.with(withRows(resize, best))
			pdf, err := r.renderPDF(ctx, src)
			if err != nil {
				fail(fmt.Errorf("q%s render: %w", b.qnum(), err))
				return
			}
			fitted[i] = fittedBlock{block: b, rows: best, resize: resize, hndt: src, pdf: pdf}
		}(i, b)
	}
	wg.Wait()
	return r, fitted, firstErr
}

// sfRun carries the per-invocation render context.
type sfRun struct {
	a  Args
	ts Typesetter
}

// ── block model ──

type sfBlock struct {
	raw  string
	meta map[string]string
}

func parseSFBlocks(contents string) []sfBlock {
	var out []sfBlock
	for _, raw := range splitBlocks(contents) {
		b := sfBlock{raw: raw, meta: map[string]string{}}
		for _, line := range strings.Split(raw, "\n") {
			k, v, ok := strings.Cut(line, ":")
			k = strings.TrimSpace(k)
			if ok && reservedWords[k] {
				b.meta[k] = strings.TrimSpace(v)
			}
		}
		out = append(out, b)
	}
	return out
}

func (b sfBlock) qnum() string {
	if v, ok := b.meta["for_question"]; ok && v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return fmt.Sprintf("%02d", n)
		}
		return v
	}
	return "00"
}

func (b sfBlock) columns() int {
	n, _ := strconv.Atoi(b.meta["columns"])
	if n <= 0 {
		n = 1
	}
	return n
}

func (b sfBlock) handoutsPerTeam() int {
	if v, ok := b.meta["handouts_per_team"]; ok {
		if n, _ := strconv.Atoi(v); n > 0 {
			return n
		}
	}
	return defaultHandoutsPerTeam
}

func (b sfBlock) maxWidth() float64 {
	if f, err := strconv.ParseFloat(b.meta["max_width"], floatBits); err == nil && f > 0 {
		return f
	}
	return 1
}

func (b sfBlock) maxWidthMultiplier() int {
	m := int(1.0/b.maxWidth() + truncEpsilon)
	if m < 1 {
		m = 1
	}
	return m
}

// sfColumns mirrors split_fit_columns (columns × the max_width multiplier).
func (b sfBlock) sfColumns() int { return b.columns() * b.maxWidthMultiplier() }

// teamsPerSheet is how many teams one sheet of rows rows serves: the cells on
// it over the handouts each team gets. rowStep keeps the division exact.
func (b sfBlock) teamsPerSheet(rows int) int {
	return b.sfColumns() * rows / b.handoutsPerTeam()
}

// rowStep mirrors valid_row_step: handouts_per_team / gcd(columns, hpt).
func (b sfBlock) rowStep() int {
	c, n := b.sfColumns(), b.handoutsPerTeam()
	return n / gcd(c, n)
}

func gcd(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	if a < 0 {
		return -a
	}
	return a
}

// allQ mirrors all_q_block_text: one team's worth of handouts, in the widest
// divisor of handouts_per_team that fits the columns, with max_width scaled
// down so a cell stays the size it has in the split version.
func (b sfBlock) allQ(resize map[string]*string) string {
	columns, n := b.columns(), b.handoutsPerTeam()
	one := 1
	for d := 2; d <= n && d <= columns; d++ {
		if n%d == 0 {
			one = d
		}
	}
	updates := withRows(resize, n/one)
	if one != columns {
		updates["columns"] = ptr(strconv.Itoa(one))
		updates["max_width"] = ptr(formatFloat(b.maxWidth() * float64(one) / float64(columns)))
	}
	return upsertMeta(b.raw, updates)
}

// with returns the block's .hndt text with metadata updated/removed (a nil value
// removes the key), applying the max_width→columns expansion like write_handout.
func (b sfBlock) with(updates map[string]*string) string {
	if b.maxWidthMultiplier() > 1 {
		updates["columns"] = ptr(strconv.Itoa(b.sfColumns()))
		updates["max_width"] = nil
	}
	return upsertMeta(b.raw, updates)
}

// upsertMeta ports utils/split_fit upsert_metadata: replace/remove the given
// reserved-word metadata lines in place, appending any missing ones after the
// last metadata line.
func upsertMeta(raw string, updates map[string]*string) string {
	var out []string
	updated := map[string]bool{}
	for _, line := range strings.Split(raw, "\n") {
		k, _, ok := strings.Cut(line, ":")
		k = strings.TrimSpace(k)
		if ok && reservedWords[k] {
			if v, isUpdate := updates[k]; isUpdate {
				if !updated[k] {
					if v != nil {
						out = append(out, k+": "+*v)
					}
					updated[k] = true
				}
				continue
			}
		}
		out = append(out, line)
	}
	// stable insertion order for any missing keys
	for _, k := range []string{"rows", "columns", "max_width", "resize_image", "image"} {
		v, isUpdate := updates[k]
		if !isUpdate || updated[k] || v == nil {
			continue
		}
		insertAt := 0
		for i, line := range out {
			kk, _, ok := strings.Cut(line, ":")
			if ok && reservedWords[strings.TrimSpace(kk)] {
				insertAt = i + 1
			}
		}
		out = append(out[:insertAt], append([]string{k + ": " + *v}, out[insertAt:]...)...)
		updated[k] = true
	}
	return strings.TrimRight(strings.Join(out, "\n"), " \n") + "\n"
}

func ptr(s string) *string { return &s }

// ── typst harness ──

// fitRows ports best_rows_for_block: exponential-up then binary search for the
// largest k where k*step rows still fit on one page. extra is the metadata the
// probe carries besides the row count — the image's resize, during the shrink
// pass.
func (r *sfRun) fitRows(ctx context.Context, b sfBlock, extra map[string]*string) (int, error) {
	step := b.rowStep()
	maxK := splitFitMaxRows / step
	if maxK < 1 {
		return 0, fmt.Errorf("no valid row count <= %d", splitFitMaxRows)
	}
	cache := map[int]bool{}
	fits := func(k int) (bool, error) {
		if v, ok := cache[k]; ok {
			return v, nil
		}
		pages, err := r.pageCount(ctx, b.with(withRows(extra, k*step)))
		if err != nil {
			return false, err
		}
		cache[k] = pages <= 1
		return cache[k], nil
	}

	low, high := 0, 1
	firstFailure := 0
	for high <= maxK {
		ok, err := fits(high)
		if err != nil {
			return 0, err
		}
		if ok {
			low = high
			high *= 2
		} else {
			firstFailure = high
			break
		}
	}
	if low == 0 {
		return 0, fmt.Errorf("minimum %d rows do not fit one page", step)
	}
	upper := firstFailure
	if upper == 0 {
		upper = maxK + 1
	}
	for low+1 < upper {
		mid := (low + upper) / 2
		ok, err := fits(mid)
		if err != nil {
			return 0, err
		}
		if ok {
			low = mid
		} else {
			upper = mid
		}
	}
	return low * step, nil
}

// pageCount asks typst itself how many pages the handout paginates to (no PDF
// produced) — faithful to chgksuite's render+page-count, but without writing or
// parsing a PDF. The trailing metadata makes the page number queryable; the wasm
// typesetter reads it straight off the laid-out document instead.
func (r *sfRun) pageCount(ctx context.Context, hndt string) (int, error) {
	typ := GenerateTyp(hndt, r.a) + "\n#context [#metadata(here().page()) <xypages>]\n"
	_, pages, err := r.ts.Compile(ctx, typ, false)
	return pages, err
}

// renderPDF compiles the handout to a PDF and compresses it with pdfcpu.
func (r *sfRun) renderPDF(ctx context.Context, hndt string) ([]byte, error) {
	pdf, _, err := r.ts.Compile(ctx, GenerateTyp(hndt, r.a), true)
	if err != nil {
		return nil, err
	}
	return compressPDF(pdf), nil
}

func compressPDF(raw []byte) []byte {
	var out bytes.Buffer
	if err := api.Optimize(bytes.NewReader(raw), &out, pdfConf()); err != nil || out.Len() == 0 {
		return raw
	}
	return out.Bytes()
}

// ── the image-shrink refinement (fit_rows_and_resize) ──

// withRows is the metadata a probe carries: the row count, plus whatever else
// (the image's resize) the caller wants set.
func withRows(extra map[string]*string, rows int) map[string]*string {
	m := map[string]*string{"rows": ptr(strconv.Itoa(rows))}
	for k, v := range extra {
		m[k] = v
	}
	return m
}

// fitBlock fits one block, returning its row count and the metadata its render
// should carry. Without an image, or a typesetter that can measure, it is just
// the row search; with both, it shrinks the image until another row fits and
// then grows it back as far as that row count allows — chgksuite's
// fit_rows_and_resize.
func (r *sfRun) fitBlock(ctx context.Context, b sfBlock) (int, map[string]*string, error) {
	resize := b.resizeImage()
	rows, err := r.fitRows(ctx, b, b.resizeUpdate(resize))
	if err != nil {
		return 0, nil, err
	}
	cfg := r.a.Resize
	ms, canMeasure := r.ts.(Measurer)
	if cfg.Off || !canMeasure || b.meta["image"] == "" {
		return rows, b.resizeUpdate(resize), nil
	}

	shrink := 1 - cfg.ShrinkPercent/percent
	for {
		bottom, onePage, err := r.bottomSpace(ctx, ms, b, rows, resize)
		if err != nil {
			return 0, nil, err
		}
		if !onePage || resize <= cfg.MinResizeImage {
			break
		}
		if bottom <= r.bottomSpaceThreshold(bottom, rows, cfg.BottomSpaceRowRatio) {
			break
		}

		// Shrink in steps until one more row fits (or the floor is reached).
		trial, improvedRows := resize, 0
		for trial > cfg.MinResizeImage {
			trial = math.Max(cfg.MinResizeImage, trial*shrink)
			n, err := r.fitRows(ctx, b, b.resizeUpdate(trial))
			if err != nil {
				return 0, nil, err
			}
			if n > rows {
				improvedRows = n
				break
			}
			if math.Abs(trial-cfg.MinResizeImage) < resizeTolerance {
				break
			}
		}
		if improvedRows == 0 {
			break
		}
		// Then give the image back as much size as that row count still allows.
		grown, err := r.maxResizeForRows(ctx, b, improvedRows, trial, resize)
		if err != nil {
			return 0, nil, err
		}
		resize, rows = grown, improvedRows
	}
	return rows, b.resizeUpdate(resize), nil
}

// bottomSpace measures the blank space (mm) below the content of a one-page
// handout; onePage is false when it doesn't fit on one page at all.
func (r *sfRun) bottomSpace(ctx context.Context, ms Measurer, b sfBlock, rows int, resize float64) (float64, bool, error) {
	typ := GenerateTyp(b.with(withRows(b.resizeUpdate(resize), rows)), r.a) + MeasureSnippet
	pages, y, err := ms.Measure(ctx, typ)
	if err != nil {
		return 0, false, err
	}
	if pages > 1 {
		return 0, false, nil
	}
	return math.Max(0, float64(r.a.PaperHeight)-y), true, nil
}

// bottomSpaceThreshold is the blank space worth shrinking for: a fraction of one
// row's height, itself derived from the space the rows do occupy.
func (r *sfRun) bottomSpaceThreshold(bottom float64, rows int, ratio float64) float64 {
	available := float64(r.a.PaperHeight - r.a.MarginTop - r.a.MarginBottom)
	return ratio * math.Max(0, available-bottom) / float64(rows)
}

// maxResizeForRows binary-searches the largest resize that still fits `rows`.
func (r *sfRun) maxResizeForRows(ctx context.Context, b sfBlock, rows int, low, high float64) (float64, error) {
	best := low
	for i := 0; i < r.a.Resize.RefineIterations; i++ {
		mid := (low + high) / 2
		fitted, err := r.fitRows(ctx, b, b.resizeUpdate(mid))
		if err != nil {
			return 0, err
		}
		if fitted >= rows {
			best, low = mid, mid
		} else {
			high = mid
		}
	}
	return best, nil
}

// resizeImage is the block's own resize_image, 1.0 by default.
func (b sfBlock) resizeImage() float64 {
	if f, err := strconv.ParseFloat(b.meta["resize_image"], floatBits); err == nil && f > 0 {
		return f
	}
	return 1
}

// resizeUpdate is resize_update_for_block: the resize_image line a probe or a
// render should carry — none for a block without an image, and none for an
// untouched 1.0 the source never spelled out.
func (b sfBlock) resizeUpdate(resize float64) map[string]*string {
	if b.meta["image"] == "" {
		return nil
	}
	_, explicit := b.meta["resize_image"]
	if !explicit && math.Abs(resize-1) < resizeTolerance {
		return nil
	}
	return map[string]*string{"resize_image": ptr(formatFloat(resize))}
}

// formatFloat ports format_float: two decimals, floored, trailing zeros dropped.
func formatFloat(v float64) string {
	s := strconv.FormatFloat(math.Floor(v*hundredths+truncEpsilon)/hundredths, 'f', 2, floatBits)
	s = strings.TrimRight(s, "0")
	return strings.TrimRight(s, ".")
}
