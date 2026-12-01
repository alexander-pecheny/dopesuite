// Package chgkimport turns a question package (.docx, .txt, .4s or a .zip of both)
// into 4s source plus the images it references — the whole chgksuite `parse`
// pipeline, in-process.
//
// It is the inverse of the export path: xy stores one 4s chunk per card, so the
// caller splits the returned source on blank lines to get its cards, and matches
// the returned images to the `(img …)` directives inside them.
package chgkimport

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	chgkstrings "code.pecheny.me/pecheny/dopesuite/chgksuite/i18nstrings"
	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/docxread"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/listexport"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/textenc"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/textparse"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/typo"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/xyimage"
)

// Image is one image referenced by the package, named as the 4s source's
// `(img …)` directives refer to it.
type Image struct {
	Name string
	MIME string
	Data []byte
}

// Result is a parsed package.
type Result struct {
	// Name is the package name derived from the filename, for the new list.
	Name string
	// Source is the 4s document.
	Source string
	// Images are the images the source references, if any.
	Images []Image
	// Fonts are the Font Family zips a .4s export ships for its Edited
	// Images (xy ADR-0025): fonts/<sha256>.zip, named by the bare file name.
	Fonts []Image
	// Doc is a .docx's structure as the text parser read it, before Source
	// writes it out: its questions carry the numbers the packet writes, which
	// Source keeps only where they break the count (NumbersDefault).
	Doc fsource.Doc
}

// ErrUnsupported is returned for a file extension we can't import.
var ErrUnsupported = errors.New("unsupported file type")

var imageExts = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
	".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
	".tif": "image/tiff", ".tiff": "image/tiff", ".svg": "image/svg+xml",
	xyimage.Ext: xyimage.MIME,
}

// Parse imports one uploaded file. filename decides the format and gives the
// package (and image-prefix) its name. game is the --game the package is read
// as: "" or "chgk" for ChGK questions, "brain", "si" or "troika". A .si4s,
// .br4s or .tr4s says its own game, as chgksuite's ext_to_game reads it.
func Parse(filename string, data []byte, game string) (*Result, error) {
	base := strings.TrimSuffix(filepath.Base(filename), filepath.Ext(filename))
	ext := strings.ToLower(filepath.Ext(filename))
	if g, ok := extGames[ext]; ok {
		game = g
	}
	switch ext {
	case ".4s", ".si4s", ".br4s", ".tr4s":
		res := &Result{Name: base, Source: normalizeNewlines(string(data))}
		return res, validate(res, game)
	case ".docx":
		return parseDocx(base, data, game, "")
	case ".txt":
		return parseTxt(base, data, game)
	case ".zip":
		res, err := parseZip(base, data)
		if err != nil {
			return nil, err
		}
		return res, validate(res, game)
	}
	return nil, fmt.Errorf("%w: %s", ErrUnsupported, filepath.Ext(filename))
}

// extGames are the extensions that name their game (composer_common.GAME_EXTENSIONS).
var extGames = map[string]string{".si4s": "si", ".br4s": "brain", ".tr4s": "troika"}

// GameOf is the game a file's extension names, "" for one that names none.
func GameOf(filename string) string { return extGames[strings.ToLower(filepath.Ext(filename))] }

// Is4s is whether the file is a 4s packet, of any game.
func Is4s(filename string) bool {
	return strings.ToLower(filepath.Ext(filename)) == ".4s" || GameOf(filename) != ""
}

// ParseText turns the plain text of a question package into 4s source: the .docx
// pipeline (plain text → structure → 4s) minus the .docx reader. It is what the
// card editor's →.4s button runs a pasted, unmarked-up question through.
func ParseText(text string) string {
	return ParseTextIn(text, "")
}

// ParseTextIn is ParseText with the field markers of another language (the
// --language codes: "ua" reads the Ukrainian question and answer labels); "" is
// Russian.
func ParseTextIn(text, language string) string {
	return strings.TrimSpace(fsource.Compose(ParseTextDocIn(text, language), fsource.NumbersDefault))
}

// ParseTextDocIn is ParseTextIn's structure before it is written out as 4s:
// each question with the number the packet writes for it ("0" for a warm-up
// named so, none for one the packet leaves unnumbered). Written out and read
// back, the 4s numbers the questions by counting them instead.
func ParseTextDocIn(text, language string) fsource.Doc {
	return textparse.Parse(normalizeNewlines(text), textparse.Options{Language: language})
}

// DocxText is the plain text of a .docx, as the import pipeline reads it — for
// looking at the packet (its language) before choosing how to parse it.
func DocxText(data []byte) (string, error) {
	text, _, err := docxread.ToText(data, docxread.Options{})
	return text, err
}

// ParseDocxIn imports a .docx reading its field markers in the given language.
func ParseDocxIn(filename string, data []byte, language string) (*Result, error) {
	base := strings.TrimSuffix(filepath.Base(filename), filepath.Ext(filename))
	return parseDocx(base, data, "chgk", language)
}

// validate runs a .4s through the 4s parser so a file that isn't really 4s
// (or that holds nothing importable) fails here rather than becoming an empty
// list. A .docx skips this: it came out of Compose and is 4s by construction.
func validate(r *Result, game string) error {
	if len(fsource.Parse(r.Source, gameOrDefault(game))) == 0 {
		return corei18n.User(chgkstrings.Default.Chgkimport.Error.NoQuestions())
	}
	return nil
}

// gameOrDefault maps a game nobody named, or one we do not know, onto ChGK,
// which is what every import was before SI themes existed.
func gameOrDefault(game string) string {
	switch game {
	case "si", "troika", "brain":
		return game
	}
	return "chgk"
}

// themed is whether the game is read by the SI or troika parser. Those read
// the document's outline, so the docx reader marks headings and keeps a
// numbered list's own start, and every number is written out (NumbersAll):
// an SI question's number is its point value, and a troika's restarts in
// every theme.
func themed(game string) bool { return game == "si" || game == "troika" }

// parseThemed reads an SI or troika package's text.
func parseThemed(text, game string) string {
	parse := textparse.ParseSI
	if game == "troika" {
		parse = textparse.ParseTroika
	}
	return fsource.ComposeGame(parse(text, textparse.SIOptions{}), fsource.NumbersAll, game)
}

// parseDocx runs the full chgksuite pipeline: docx → plain text → structure → 4s.
// A brain package reads as a ChGK one does; its battles are what set it apart,
// and those the ChGK parser already knows.
func parseDocx(base string, data []byte, game, language string) (*Result, error) {
	game = gameOrDefault(game)
	// chgksuite prefixes extracted image names with the source's basename, so the
	// (img …) directives and the image names below agree.
	prefix := strings.ReplaceAll(base, " ", "_") + "_"
	text, imgs, err := docxread.ToText(data, docxread.Options{
		ImagePrefix:       prefix,
		HeadingMarkers:    themed(game),
		PreserveListStart: themed(game),
	})
	if err != nil {
		return nil, fmt.Errorf("read docx: %w", err)
	}
	var source string
	var doc fsource.Doc
	if themed(game) {
		source = parseThemed(text, game)
	} else {
		doc = textparse.Parse(text, textparse.Options{Language: language})
		source = fsource.Compose(doc, fsource.NumbersDefault)
	}
	res := &Result{Name: base, Source: source, Doc: doc}
	for _, img := range imgs {
		res.Images = append(res.Images, Image{
			Name: img.Name,
			MIME: mimeOf(img.Name),
			Data: img.Data,
		})
	}
	return res, nil
}

// parseTxt is chgksuite's parse of a .txt: the encoding guessed, db.chgk.info's
// own export read as itself with its pictures downloaded, and a packet written
// by hand read as a .docx's text is.
func parseTxt(base string, data []byte, game string) (*Result, error) {
	text, err := textenc.Decode(data, "")
	if err != nil {
		return nil, err
	}
	res := &Result{Name: base}
	switch {
	case themed(gameOrDefault(game)):
		res.Source = parseThemed(text, gameOrDefault(game))
	case textparse.IsDBExport(text):
		ctx, cancel := context.WithTimeout(context.Background(), dbFetchBudget)
		defer cancel()
		res.Source = fsource.Compose(textparse.ParseDB(text, res.dbFetcher(ctx)), fsource.NumbersDefault)
	default:
		text = typo.EscapeUnderscoresExceptURLs(text, false)
		res.Source = fsource.Compose(textparse.Parse(text, textparse.Options{}), fsource.NumbersDefault)
	}
	return res, nil
}

// dbFetchBudget bounds all of one export's downloads from db.chgk.info
// together, so an unreachable site costs the import one wait, not one per
// picture.
const dbFetchBudget = 60 * time.Second

// dbClient fetches from db.chgk.info; tests replace it to stay offline.
var dbClient = http.DefaultClient

// dbFetcher downloads the pictures a db.chgk.info export names into r. One
// that fails to arrive leaves its (img …) directive pointing at nothing, as in
// chgksuite.
func (r *Result) dbFetcher(ctx context.Context) textparse.Fetcher {
	return func(url, name string) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return err
		}
		resp, err := dbClient.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("%s: %s", url, resp.Status)
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxInflated))
		if err != nil {
			return err
		}
		r.Images = append(r.Images, Image{Name: name, MIME: mimeOf(name), Data: data})
		return nil
	}
}

// parseZip imports a package shipped as one .4s plus its images, so a user can
// upload questions and handouts in a single file.
func parseZip(base string, data []byte) (*Result, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("read zip: %w", err)
	}
	res := &Result{Name: base}
	var sources []string
	// Images are addressed by the name the (img …) directives use, so remember the
	// archive path each one came from — a package may reference "images/q3.png".
	paths := map[string]string{}
	budget := int64(maxInflated)
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		name := path.Base(f.Name)
		// Skip the junk archivers add (__MACOSX/, .DS_Store, dotfiles).
		if strings.HasPrefix(name, ".") || strings.HasPrefix(f.Name, "__MACOSX/") {
			continue
		}
		ext := strings.ToLower(path.Ext(name))
		mimeType, isImage := imageExts[ext]
		switch {
		case path.Base(path.Dir(f.Name))+"/" == xyimage.FontsDir && xyimage.IsFontZipKey(xyimage.FontsDir+name):
			body, err := readZipEntry(f, &budget)
			if err != nil {
				return nil, err
			}
			res.Fonts = append(res.Fonts, Image{Name: name, MIME: "application/zip", Data: body})
		case ext == ".4s":
			body, err := readZipEntry(f, &budget)
			if err != nil {
				return nil, err
			}
			sources = append(sources, normalizeNewlines(string(body)))
			// A single .4s names the package; several keep the archive's name.
			if len(sources) == 1 {
				res.Name = strings.TrimSuffix(name, ext)
			} else {
				res.Name = base
			}
		case isImage:
			// Two images with the same base name are indistinguishable to an
			// (img …) directive, so the first one wins rather than silently
			// repointing the directive at the wrong picture.
			if _, dup := paths[name]; dup {
				continue
			}
			body, err := readZipEntry(f, &budget)
			if err != nil {
				return nil, err
			}
			paths[name] = f.Name
			res.Images = append(res.Images, Image{Name: name, MIME: mimeType, Data: body})
		}
	}
	if len(sources) == 0 {
		return nil, corei18n.User(chgkstrings.Default.Chgkimport.Error.No4s())
	}
	res.Source = strings.Join(sources, "\n\n")
	// A directive may point at the archive path ("(img images/q3.png)") while the
	// image is stored under its base name; rewrite those so they resolve.
	for name, p := range paths {
		if p != name {
			res.Source = replaceImageRef(res.Source, p, name)
		}
	}
	return res, nil
}

// reImgDirective matches an (img …) directive. Its argument is the chgksuite
// "parseimg" form: optional w=/h=/big/inline options, then the filename last.
var reImgDirective = regexp.MustCompile(`\(img\b[^)]*\)`)

// replaceImageRef swaps one image name for another inside (img …) directives
// only, so a name that also occurs in the question text (or is a substring of a
// longer name) can't be corrupted.
func replaceImageRef(source, from, to string) string {
	// The bare "(img NAME)" form first, by exact text: it is what the docx reader
	// emits, and it is the one case the regex below can't see, since a name with a
	// ')' in it is precisely what we are here to fix.
	source = strings.ReplaceAll(source, "(img "+from+")", "(img "+to+")")
	// Then the form with options, e.g. "(img w=8 q3.png)".
	return reImgDirective.ReplaceAllStringFunc(source, func(d string) string {
		inner := strings.TrimSuffix(strings.TrimPrefix(d, "(img"), ")")
		fields := strings.Fields(inner)
		if len(fields) == 0 || fields[len(fields)-1] != from {
			return d
		}
		fields[len(fields)-1] = to
		return "(img " + strings.Join(fields, " ") + ")"
	})
}

// AddImages adds images that were picked alongside a .4s rather than packed with
// it. A directive that names one by a path, "(img pics/q3.png)", is pointed at it
// the way parseZip does for an archive, and a file that is not an image is skipped.
func (r *Result) AddImages(images []Image) {
	have := make(map[string]bool, len(r.Images)+len(images))
	for _, img := range r.Images {
		have[img.Name] = true
	}
	for _, img := range images {
		img.Name = path.Base(img.Name)
		mimeType, isImage := imageExts[strings.ToLower(path.Ext(img.Name))]
		if !isImage || have[img.Name] {
			continue
		}
		have[img.Name] = true
		img.MIME = mimeType
		r.Images = append(r.Images, img)
	}
	for _, ref := range listexport.ImageRefs(r.Source) {
		if base := path.Base(ref); base != ref && have[base] {
			r.Source = replaceImageRef(r.Source, ref, base)
		}
	}
}

// SafeImageNames renames images so xy can actually resolve them, rewriting the
// `(img …)` directives to match.
//
// chgksuite derives an extracted image's name from the source filename, so a
// package called "Cup (48q).docx" yields `(img Cup_(48q)_001.png)`. But an
// (img …) directive ends at the first ')' and splits its options on whitespace,
// so such a name is truncated by every reader of the format — chgksuite's own
// included. Import is the one moment we can fix it, since the name is ours to
// choose and nothing references it yet.
func (r *Result) SafeImageNames() {
	taken := make(map[string]bool, len(r.Images))
	for _, img := range r.Images {
		taken[img.Name] = true
	}
	for i := range r.Images {
		old := r.Images[i].Name
		safe := safeImageName(old)
		if safe == old {
			continue
		}
		for taken[safe] {
			safe = "_" + safe
		}
		taken[safe] = true
		r.Images[i].Name = safe
		// Rewrite the directives only — a blind ReplaceAll over the whole source
		// would also hit the name where it appears in ordinary text, or inside a
		// longer name it happens to be a substring of.
		r.Source = replaceImageRef(r.Source, old, safe)
	}
}

// safeImageName strips the characters that would truncate an (img …) directive.
func safeImageName(name string) string {
	return strings.Map(func(rn rune) rune {
		switch rn {
		case '(', ')', '/', '\\':
			return '_'
		}
		if rn == ' ' || rn == '\t' || rn == '\n' || rn == '\r' || rn == '\u00a0' {
			return '_'
		}
		return rn
	}, name)
}

// maxInflated bounds the TOTAL uncompressed size of an archive. Capping each
// member individually is not enough: a few hundred members that each squeak under
// the limit still add up to a zip bomb, since they all land in memory at once.
const maxInflated = 256 << 20

// readZipEntry inflates one member, drawing from the archive's shared budget.
func readZipEntry(f *zip.File, budget *int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", f.Name, err)
	}
	defer rc.Close()
	body, err := io.ReadAll(io.LimitReader(rc, *budget+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", f.Name, err)
	}
	if int64(len(body)) > *budget {
		return nil, corei18n.User(chgkstrings.Default.Chgkimport.Error.TooBig())
	}
	*budget -= int64(len(body))
	return body, nil
}

func mimeOf(name string) string {
	if m, ok := imageExts[strings.ToLower(path.Ext(name))]; ok {
		return m
	}
	if m := mime.TypeByExtension(path.Ext(name)); m != "" {
		return m
	}
	return "application/octet-stream"
}

// normalizeNewlines matches the export path: browsers and Windows editors send
// CRLF, and the 4s parser splits on "\n\n".
func normalizeNewlines(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}
