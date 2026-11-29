package server

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"log"
	"net/http"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/cardkind"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/docx"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/handout"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/imghost"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/openquiz"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/pptx"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/typstdoc"

	xystrings "xy/i18nstrings"
)

// The pack export: one request, several formats, one download. The export modal
// ticks formats; each is rendered here from the same 4s source and images, and
// the result comes back as the bare file when only one was asked for or as a zip
// when there are more. Nothing is written to disk — same as the single-format
// exports this composes.

// handoutsDir is the zip folder split-fit's per-question PDFs land in, so they
// don't crowd the root alongside the .4s and its images. The handout names are
// Latin on purpose: some machines still mangle Cyrillic file names in a zip.
const handoutsDir = "handouts/"

// handoutsTeamSuffix names the one-team PDF (split-fit's all-questions one):
// every handout once, which is what an online game sends each team.
const handoutsTeamSuffix = "_handouts.pdf"

// sheetName is a fitted sheet's file: its question, and how many teams one
// printed sheet serves, so whoever cuts them knows without opening it.
func sheetName(sh handout.Sheet) string {
	return fmt.Sprintf("%sq%s_%d_teams.pdf", handoutsDir, sh.Question, sh.TeamsPerSheet)
}

// packFile is one rendered output on its way into the response.
type packFile struct {
	name string
	data []byte
}

// packFormats is the set of formats one pack request asks for. The handouts
// come two ways: handouts is a PDF per handout (plus the print run when teams
// are given), what an in-person game prints; handoutsTeam is one PDF holding
// every handout once, what an online game sends each team.
type packFormats struct {
	fourS, docx, docxScreen, docxSpoilers, pdf, pdfMobile, pptx, openquiz, handouts, handoutsTeam bool
}

func parsePackFormats(v string) packFormats {
	var f packFormats
	for _, name := range strings.Split(v, ",") {
		switch strings.TrimSpace(name) {
		case "4s":
			f.fourS = true
		case "docx":
			f.docx = true
		case "docx_screen":
			f.docxScreen = true
		case "docx_spoilers":
			f.docxSpoilers = true
		case "pdf":
			f.pdf = true
		case "pdf_mobile":
			f.pdfMobile = true
		case "pptx":
			f.pptx = true
		case "openquiz":
			f.openquiz = true
		case "handouts":
			f.handouts = true
		case "handouts_team":
			f.handoutsTeam = true
		}
	}
	return f
}

func (f packFormats) empty() bool {
	return !f.fourS && !f.docx && !f.docxScreen && !f.docxSpoilers && !f.pdf && !f.pdfMobile && !f.pptx && !f.openquiz && !f.handouts && !f.handoutsTeam
}

// needsTypst reports whether any selected format goes through the typst pool,
// so a pack of just .4s + .docx never pays for (or fails on) a typesetter.
func (f packFormats) needsTypst() bool { return f.pdf || f.pdfMobile || f.anyHandouts() }

// anyHandouts reports whether either handouts format is asked for: both are
// cut from one split-fit run.
func (f packFormats) anyHandouts() bool { return f.handouts || f.handoutsTeam }

func (s *server) handleExportPack(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireUser(w, r); !ok {
		return
	}
	req, form, ok := s.readExportForm(w, r, "")
	if !ok {
		return
	}
	formats := parsePackFormats(form.Value("formats"))
	if formats.empty() {
		httpError(w, http.StatusBadRequest, "no formats selected")
		return
	}

	var ts handout.Typesetter
	if formats.needsTypst() {
		var err error
		if ts, err = s.typesetter(); err != nil {
			log.Printf("typst unavailable: %v", err)
			httpError(w, http.StatusInternalServerError, xystrings.Default.Server.Internal())
			return
		}
	}

	// One timeout for the whole pack: split-fit binary-searches every block, and
	// openquiz uploads every picture with chgksuite's ten retries, so either one
	// dominates whenever it is selected.
	timeout := exportPDFTimeout
	if formats.anyHandouts() || formats.openquiz {
		timeout = splitFitTimeout
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	settings, err := readExportSettings(form, req.game, req.commentFirst)
	if err != nil {
		handleUser(w, err)
		return
	}
	files, err := s.renderPack(ctx, req, formats, settings, normalizeNewlines(form.Value("hndt")), ts)
	if err != nil {
		renderFailed(w, ctx, "export", err)
		return
	}
	if len(files) == 0 {
		httpError(w, http.StatusBadRequest, "nothing to export")
		return
	}
	if len(files) == 1 {
		serveDownload(w, files[0].data, files[0].name, contentTypeFor(files[0].name))
		return
	}
	zipped, err := zipPack(files)
	if err != nil {
		log.Printf("zip failed: %v", err)
		httpError(w, http.StatusInternalServerError, xystrings.Default.Server.Internal())
		return
	}
	serveDownload(w, zipped, req.name+".zip", "application/zip")
}

// renderPack renders every selected format. The parsed 4s is shared: all three
// document exports read the same structure.
func (s *server) renderPack(ctx context.Context, req exportRequest, formats packFormats, settings exportSettings, hndt string, ts handout.Typesetter) ([]packFile, error) {
	var files []packFile
	var parsed fsource.Doc
	var parsedOK bool
	structure := func() fsource.Doc {
		if !parsedOK {
			parsed, parsedOK = fsource.Parse(req.source, req.game), true
		}
		return parsed
	}

	if formats.fourS {
		// .si4s, not .4s: chgksuite's CLI reads the game off the extension, so a
		// theme's-SI package handed to it composes as SI without a flag.
		files = append(files, packFile{req.name + fourSExt(req.game), []byte(req.source)})
		// The .4s references its images by base name and cannot embed them, so
		// they ride alongside; docx/pdf embed their own copies.
		for name, data := range req.images {
			files = append(files, packFile{name, data})
		}
	}
	// The screen copy is the screen's text (no stress marks, no reading notes);
	// the written-testing copy is that text with the answers pushed behind dots.
	// The suffixes are chgksuite's own.
	for _, v := range []struct {
		want   bool
		opts   docx.Options
		suffix string
	}{
		{formats.docx, settings.docx, ".docx"},
		{formats.docxScreen, screenCopy(settings.docx, docx.SpoilersOff), "_screen.docx"},
		{formats.docxSpoilers, screenCopy(settings.docx, docx.SpoilersDots), "_screen_spoilers.docx"},
	} {
		if !v.want {
			continue
		}
		b, err := docx.Export(structure(), req.images, v.opts)
		if err != nil {
			return nil, err
		}
		files = append(files, packFile{req.name + v.suffix, b})
	}
	for _, v := range []struct {
		want   bool
		device typstdoc.Device
		suffix string
	}{
		{formats.pdf, typstdoc.Desktop, ".pdf"},
		{formats.pdfMobile, typstdoc.Mobile, "_mobile.pdf"},
	} {
		if !v.want {
			continue
		}
		b, err := typstdoc.Export(ctx, structure(), req.images, ts, typstdoc.Options{Device: v.device, Game: req.game, CommentFirst: req.commentFirst})
		if err != nil {
			return nil, err
		}
		files = append(files, packFile{req.name + v.suffix, b})
	}
	if formats.pptx {
		b, err := pptx.Export(structure(), req.images, settings.pptx)
		if err != nil {
			return nil, err
		}
		files = append(files, packFile{req.name + ".pptx", b})
	}
	if formats.openquiz {
		b, err := openquiz.Export(structure(), req.images, imgurHost(), openquiz.Options{})
		if err != nil {
			return nil, err
		}
		files = append(files, packFile{req.name + ".json", b})
	}
	if formats.anyHandouts() && strings.TrimSpace(hndt) != "" {
		sheets, allQ, err := handout.SplitFitSheets(ctx, hndt, req.images, settings.handouts, ts)
		if err != nil {
			return nil, err
		}
		if formats.handoutsTeam {
			files = append(files, packFile{req.name + handoutsTeamSuffix, allQ})
		}
		if formats.handouts {
			for _, sh := range sheets {
				files = append(files, packFile{sheetName(sh), sh.PDF})
			}
		}
		if formats.handouts && settings.teams > 0 {
			hr := handoutRequest{source: hndt, name: handoutsDir + req.name, images: req.images, args: settings.handouts}
			packed, err := packFiles(ctx, hr, ts, settings.teams)
			if err != nil {
				return nil, err
			}
			files = append(files, packed...)
		}
	}
	return files, nil
}

// fourSExt is the 4s extension the game is recognised by (composer_common.ext_to_game).
func fourSExt(game string) string {
	switch game {
	case cardkind.GameSI:
		return ".si4s"
	case cardkind.GameTroika:
		return ".tr4s"
	case cardkind.GameBrain:
		return ".br4s"
	}
	return ".4s"
}

// imgurHost is where openquiz's pictures go: it publishes text, so a picture has
// to be a URL, and imgur is the host chgksuite registered for that. The cache is
// a hash→URL map beside the database (ProtectHome puts chgksuite's own out of
// reach), so a package exported twice uploads nothing the second time.
func imgurHost() *imghost.Imgur {
	h := imghost.NewImgur("")
	h.CachePath = "imgur-cache.json"
	return h
}

func zipPack(files []packFile) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, f := range files {
		wr, err := zw.Create(f.name)
		if err != nil {
			return nil, err
		}
		if _, err := wr.Write(f.data); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func contentTypeFor(name string) string {
	switch {
	case strings.HasSuffix(name, ".docx"):
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case strings.HasSuffix(name, ".pdf"):
		return "application/pdf"
	case strings.HasSuffix(name, ".pptx"):
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case strings.HasSuffix(name, ".json"):
		return "application/json"
	case strings.HasSuffix(name, ".zip"):
		return "application/zip"
	}
	return "text/plain; charset=utf-8"
}
