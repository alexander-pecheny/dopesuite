package main

import (
	"context"
	"fmt"
	"os"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/typstdoc"
)

// composePDF is `chgksuite compose pdf`: the same document the docx export
// makes, typeset by typst. chgksuite downloads a typst binary the first time it
// needs one; this one carries typst compiled to wasm and runs it in-process.
func composePDF(args []string) error {
	fs := newFlagSet("compose pdf")
	device := fs.String("device", "desktop", "page size: desktop (A4) or mobile (phone-screen-sized)")
	configPath := fs.String("pdf_config", "", "a typography config of your own; empty is the one chgksuite ships")
	font := fs.String("font", override("font", override("font_face", "")), "font family; empty is the bundled Noto Sans")
	language := languageFlag(fs)
	rawTypst := fs.Bool("rawtypst", false, "write the typst source beside the PDF")
	commentFirst := commentFirstFlag(fs)
	typstBin := typstFlag(fs)
	addTS := fs.String("add_ts", override("add_ts", "off"), "append a timestamp to the output filename: on|off")
	merge := fs.Bool("merge", false, "export the input files as one packet")
	split := splitFilesFlag(fs)
	noSources := noSourcesFlag(fs)
	reminder := handoutReminderFlag(fs)
	noBreak := noBreakFlags(fs)
	config := configFlag(fs)
	if err := parseConfigured(fs, args, *config); err != nil {
		return err
	}
	if *device != "desktop" && *device != "mobile" {
		return fmt.Errorf("--device: %q is not desktop or mobile", *device)
	}
	lang, labelsFile, err := language()
	if err != nil {
		return err
	}
	opts := typstdoc.Options{
		Device:          typstdoc.Device(*device),
		Font:            *font,
		Language:        lang,
		LabelsFile:      labelsFile,
		NoBreak:         noBreak(),
		CommentFirst:    *commentFirst,
		NoSources:       *noSources,
		HandoutReminder: *reminder,
	}
	if *configPath != "" {
		raw, err := os.ReadFile(*configPath)
		if err != nil {
			return err
		}
		if opts.Config, err = typstdoc.ParseConfig(string(raw)); err != nil {
			return fmt.Errorf("%s: %w", *configPath, err)
		}
	}
	sources, err := loadSources(fs.Args(), *merge)
	if err != nil {
		return err
	}

	ctx := context.Background()
	ts, closeTS, err := typesetter(*typstBin)
	if err != nil {
		return err
	}
	defer closeTS()

	suffix := ""
	if *device == "mobile" {
		suffix = "_mobile"
	}
	suffix += noSourcesSuffix(*noSources)
	parts, err := documentParts(sources, false, *split, func(path string) string {
		return outputName(path, "pdf", suffix, *addTS == "on")
	})
	if err != nil {
		return err
	}
	for _, s := range parts {
		opts := opts
		opts.Game, opts.FollowingQuestion = gameOf(s.path), s.following
		images, err := loadImages(s.doc, s.dir)
		if err != nil {
			return err
		}
		if *rawTypst {
			typ := outputName(s.path, "typ", suffix, *addTS == "on")
			if err := os.WriteFile(typ, []byte(typstdoc.GenerateTyp(s.doc, images, opts)), outputFileMode); err != nil {
				return err
			}
			reportOutput(typ)
		}
		data, err := typstdoc.Export(ctx, s.doc, images, ts, opts)
		if err != nil {
			return err
		}
		out := outputName(s.path, "pdf", suffix, *addTS == "on")
		if err := os.WriteFile(out, data, outputFileMode); err != nil {
			return err
		}
		reportOutput(out)
	}
	return nil
}
