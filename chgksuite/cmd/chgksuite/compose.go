package main

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"time"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/docx"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/i18n"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/inline"
)

// compose runs `chgksuite compose <filetype> …`.
func compose(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("compose needs a filetype (docx, pdf, pptx, telegram, markdown, redditmd, base, openquiz, lj, add_stats)")
	}
	switch args[0] {
	case "docx":
		return composeDocx(args[1:])
	case "telegram":
		return composeTelegram(args[1:])
	case "markdown", "redditmd", "base", "openquiz":
		return composePublished(args[0], args[1:])
	case "pptx":
		return composePptx(args[1:])
	case "add_stats":
		return composeAddStats(args[1:])
	case "pdf":
		return composePDF(args[1:])
	case "lj":
		return composeLJ(args[1:])
	default:
		return fmt.Errorf("compose %s is not ported yet", args[0])
	}
}

func composeDocx(args []string) error {
	fs := newFlagSet("compose docx")
	spoilers := fs.String("spoilers", override("spoilers", "off"), "hide answers: off|whiten|pagebreak|dots")
	screenMode := fs.String("screen_mode", override("screen_mode", "off"), "export for screen: off|replace_all|add_versions|add_versions_columns")
	noAnswers := fs.Bool("noanswers", false, "do not print answers")
	noParagraph := fs.Bool("noparagraph", false, "no line break after the question's number")
	onlyNumber := fs.Bool("only_question_number", false, "label questions with the bare number, without the word \"Question\"")
	smallerSource := fs.String("smaller_source_and_author", override("smaller_source_and_author", "on"), "set source and author 2pt below the body: on|off")
	commentFirst := commentFirstFlag(fs)
	randomize := fs.Bool("randomize", false, "shuffle the questions")
	addTS := fs.String("add_ts", override("add_ts", "off"), "append a timestamp to the output filename: on|off")
	merge := fs.Bool("merge", false, "export the input files as one packet")
	font := fs.String("font", override("font", override("font_face", "")), "a font family, or a font file to take one from; empty keeps the template's")
	docxTemplate := fs.String("docx_template", "", "a .docx to build on; empty is the one chgksuite ships")
	optimizeSize := fs.String("optimize_size", override("optimize_size", "on"), "re-encode the pictures to shrink the file: on|off")
	themePages := fs.Bool("each_theme_on_new_page", false, "SI: start each theme on a new page, keeping a battle or round heading right above it with it")
	reminder := handoutReminderFlag(fs)
	split := splitFilesFlag(fs)
	noSources := noSourcesFlag(fs)
	language := languageFlag(fs)
	// Declared and not read, as in chgksuite: the .docx export calls the
	// no-break pass through its standalone wrapper, which ignores the switches.
	noBreakFlags(fs)
	config := configFlag(fs)
	if err := parseConfigured(fs, args, *config); err != nil {
		return err
	}
	lang, labelsFile, err := language()
	if err != nil {
		return err
	}
	var template []byte
	if *docxTemplate != "" {
		if template, err = os.ReadFile(*docxTemplate); err != nil {
			return err
		}
	}
	opts, err := validDocxOptions(docx.Options{
		Spoilers:                docx.Spoilers(*spoilers),
		ScreenMode:              docx.ScreenMode(*screenMode),
		NoAnswers:               *noAnswers,
		NoParagraph:             *noParagraph,
		OnlyQuestionNumber:      *onlyNumber,
		SameSourceAndAuthorSize: *smallerSource == "off",
		CommentFirst:            *commentFirst,
		OptimizeSize:            *optimizeSize != "off",
		Language:                lang,
		LabelsFile:              labelsFile,
		Font:                    *font,
		Template:                template,
		HandoutReminder:         *reminder,
		NoSources:               *noSources,
		EachThemeOnNewPage:      *themePages,
	})
	if err != nil {
		return err
	}
	sources, err := loadSources(fs.Args(), *merge)
	if err != nil {
		return err
	}
	suffix := docxSuffix(opts) + noSourcesSuffix(*noSources)
	parts, err := documentParts(sources, *randomize, *split, func(path string) string {
		return outputName(path, "docx", suffix, *addTS == "on")
	})
	if err != nil {
		return err
	}
	for _, p := range parts {
		o := opts
		o.Game, o.FollowingQuestion = gameOf(p.path), p.following
		out, err := composeDocxFile(p.source, o, outputName(p.path, "docx", suffix, *addTS == "on"))
		if err != nil {
			return err
		}
		reportOutput(out)
	}
	return nil
}

// handoutReminderFlag, splitFilesFlag and noSourcesFlag are the switches the
// docx and pdf exports share.
func handoutReminderFlag(fs *flagSet) *bool {
	return fs.Bool("handout_reminder", false, "remind the host to prepare handouts for the next question")
}

func splitFilesFlag(fs *flagSet) *bool {
	return fs.Bool("split_files", false, "split output files at (FILEBREAK) lines")
}

func noSourcesFlag(fs *flagSet) *bool {
	return fs.Bool("nosources", false, "do not print question sources")
}

// noSourcesSuffix is what --nosources adds to an output's name.
func noSourcesSuffix(noSources bool) string {
	if noSources {
		return "_no_sources"
	}
	return ""
}

// documentPart is one file a docx or pdf export writes: a whole packet, or
// with --split_files one part of it, named after the packet with the part's
// number added. following is the first question of the next part.
type documentPart struct {
	source
	following *fsource.Question
}

// documentParts shuffles each packet when asked and cuts it into the files
// --split_files writes. It refuses when two parts would write the same file.
// outName is the output a part's path gives.
func documentParts(sources []source, randomize, split bool, outName func(string) string) ([]documentPart, error) {
	var parts []documentPart
	written := map[string]bool{}
	for _, s := range sources {
		if randomize {
			fsource.Randomize(s.doc, rand.New(rand.NewSource(time.Now().UnixNano())))
		}
		docs := []fsource.Doc{s.doc}
		if split {
			docs = fsource.SplitFiles(s.doc)
		}
		for i, d := range docs {
			p := documentPart{source: source{doc: d, dir: s.dir, path: s.path}}
			if len(docs) > 1 {
				p.path = filepath.Join(filepath.Dir(s.path), fmt.Sprintf("%s_%d%s", stem(s.path), i+1, filepath.Ext(s.path)))
			}
			if i+1 < len(docs) {
				p.following = firstQuestion(docs[i+1])
			}
			if split {
				out, err := filepath.Abs(outName(p.path))
				if err != nil {
					return nil, err
				}
				if written[out] {
					return nil, fmt.Errorf("several exports would write %s", out)
				}
				written[out] = true
			}
			parts = append(parts, p)
		}
	}
	return parts, nil
}

func firstQuestion(d fsource.Doc) *fsource.Question {
	for _, el := range d {
		if q, ok := el.Content.(*fsource.Question); ok && el.Type == "Question" {
			return q
		}
	}
	return nil
}

func validDocxOptions(o docx.Options) (docx.Options, error) {
	switch o.Spoilers {
	case docx.SpoilersOff, docx.SpoilersWhiten, docx.SpoilersPagebreak, docx.SpoilersDots:
	default:
		return o, fmt.Errorf("unknown --spoilers %q", o.Spoilers)
	}
	switch o.ScreenMode {
	case docx.ScreenOff, docx.ScreenReplaceAll, docx.ScreenAddVersions, docx.ScreenAddVersionsColumns:
	default:
		return o, fmt.Errorf("unknown --screen_mode %q", o.ScreenMode)
	}
	return o, nil
}

func composeDocxFile(s source, opts docx.Options, out string) (string, error) {
	images, err := loadImages(s.doc, s.dir)
	if err != nil {
		return "", err
	}
	data, err := docx.Export(s.doc, images, opts)
	if err != nil {
		return "", err
	}
	return out, os.WriteFile(out, data, outputFileMode)
}

// docxSuffix is chgksuite's addsuffix: the export's switches, in its filename.
func docxSuffix(o docx.Options) string {
	s := ""
	switch o.ScreenMode {
	case docx.ScreenReplaceAll:
		s = "_screen"
	case docx.ScreenAddVersions, docx.ScreenAddVersionsColumns:
		s = "_screen_versions"
	}
	if o.Spoilers != "" && o.Spoilers != docx.SpoilersOff {
		s += "_spoilers"
	}
	return s
}

// outputName ports make_filename: the input's basename, the switches' suffix,
// an optional timestamp, and the new extension, beside the input.
func outputName(in, ext, suffix string, addTS bool) string {
	base := stem(in) + suffix
	if addTS {
		base += time.Now().Format("_20060102T1504")
	}
	return filepath.Join(filepath.Dir(in), base+"."+ext)
}

// gameOf reads the game from the extension, as ext_to_game does.
func gameOf(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".si4s":
		return "si"
	case ".br4s":
		return "brain"
	case ".tr4s":
		return "troika"
	default:
		return "chgk"
	}
}

// languageFlag declares --language, which every compose subcommand takes, and
// checks it against the sets i18n carries.
func languageFlag(fs *flagSet) func() (string, string, error) {
	lang := fs.String("language", override("language", i18n.DefaultLanguage),
		"which labels the export prints: "+strings.Join(i18n.Languages(), ", "))
	file := fs.String("labels_file", "", "a labels TOML of your own, in place of the language's")
	return func() (string, string, error) {
		if !i18n.Known(*lang) {
			return "", "", fmt.Errorf("--language: %q is not one of %s", *lang, strings.Join(i18n.Languages(), ", "))
		}
		return *lang, *file, nil
	}
}

// noBreakFlags declares --replace_no_break_spaces and --replace_no_break_hyphens,
// which every compose subcommand takes, and reads them once it has parsed.
// commentFirstFlag is --comment_first, which every export that writes a
// question's fields in order takes.
func commentFirstFlag(fs *flagSet) *bool {
	return fs.Bool("comment_first", false, "put the comment before the answer")
}

func noBreakFlags(fs *flagSet) func() inline.NoBreak {
	spaces := fs.String("replace_no_break_spaces", override("replace_no_break_spaces", "on"), "glue short words to what follows with a non-breaking space: on|off")
	hyphens := fs.String("replace_no_break_hyphens", override("replace_no_break_hyphens", "on"), "make the hyphen of a short hyphenated word non-breaking: on|off")
	return func() inline.NoBreak {
		return inline.NoBreak{NoSpaces: *spaces == "off", NoHyphens: *hyphens == "off"}
	}
}

// source is one packet to export: several files when --merge put them
// together, in which case the output is named after all of them.
type source struct {
	doc  fsource.Doc
	dir  string
	path string
}

// loadSources reads the inputs a compose command was given. --merge parses them
// all into one structure; without it each file is its own export.
func loadSources(files []string, merge bool) ([]source, error) {
	if len(files) == 0 {
		return nil, fmt.Errorf("no input file")
	}
	if !merge {
		out := make([]source, 0, len(files))
		for _, in := range files {
			doc, err := parseSource(in)
			if err != nil {
				return nil, err
			}
			out = append(out, source{doc: doc, dir: filepath.Dir(in), path: in})
		}
		return out, nil
	}
	// chgksuite resolves every name against the first file's directory, and so
	// the merged packet's pictures all come from there too.
	dir := filepath.Dir(files[0])
	merged := source{dir: dir, path: filepath.Join(dir, mergedName(files)+filepath.Ext(files[0]))}
	for _, in := range files {
		doc, err := parseSource(filepath.Join(dir, filepath.Base(in)))
		if err != nil {
			return nil, err
		}
		merged.doc = append(merged.doc, doc...)
	}
	return []source{merged}, nil
}

// stem is a file's name without its directory and extension.
func stem(path string) string {
	return strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
}

func parseSource(in string) (fsource.Doc, error) {
	src, err := os.ReadFile(in)
	if err != nil {
		return nil, err
	}
	return fsource.Parse(string(src), gameOf(in)), nil
}

// mergedName is make_merged_filename: the basenames' common prefix, then what
// each of them has after it. Python compares characters, not bytes.
func mergedName(files []string) string {
	stems := make([][]rune, len(files))
	for i, f := range files {
		stems[i] = []rune(stem(f))
	}
	n := len(stems[0])
	for _, s := range stems[1:] {
		n = min(n, len(s))
		for i := range n {
			if s[i] != stems[0][i] {
				n = i
				break
			}
		}
	}
	name := string(stems[0][:n])
	tails := make([]string, len(stems))
	for i, s := range stems {
		tails[i] = string(s[n:])
	}
	return name + strings.Join(tails, "_")
}
