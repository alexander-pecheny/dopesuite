package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/stats"
)

// composeAddStats is `chgksuite compose add_stats`: read a tournament's results
// and write a copy of the packet with «Взятия: N/M» on every question.
func composeAddStats(args []string) error {
	fs := newFlagSet("compose add_stats")
	ratingIDs := fs.String("rating_ids", "", "rating.chgk.info tournament id, comma-separated for sync+async")
	ratingFlags := fs.String("rating_flags", "", "short names of tournament flags that get stats lines of their own, comma-separated")
	customCSV := fs.String("custom_csv", "", "a csv/xlsx results table in rating.chgk.info's format, comma-separated")
	csvArgs := fs.String("custom_csv_args", "{}", `csv reader options as JSON, e.g. {"delimiter": ";"}`)
	questionRange := fs.String("question_range", "", `range of question numbers to include, e.g. "25-36"`)
	threshold := fs.Int("team_naming_threshold", overrideInt("team_naming_threshold", 2), "name the teams when this few took the question")
	addTS := fs.String("add_ts", override("add_ts", "off"), "append a timestamp to the output filename: on|off")
	merge := fs.Bool("merge", false, "read the input files as one packet")
	config := configFlag(fs)
	if err := parseConfigured(fs, args, *config); err != nil {
		return err
	}
	if (*ratingIDs == "") == (*customCSV == "") {
		return fmt.Errorf("add_stats needs either --rating_ids or --custom_csv")
	}
	delimiter, err := csvDelimiter(*csvArgs)
	if err != nil {
		return err
	}

	// Flags come with the rating site's results only.
	var flags []string
	if *ratingIDs != "" {
		for _, f := range strings.Split(*ratingFlags, ",") {
			if f = strings.TrimSpace(f); f != "" && !slices.Contains(flags, f) {
				flags = append(flags, f)
			}
		}
	}
	var results []stats.Result
	if *ratingIDs != "" {
		fetch := stats.Fetch
		if len(flags) > 0 {
			fetch = stats.FetchWithFlags
		}
		if results, err = fetch(context.Background(), *ratingIDs); err != nil {
			return err
		}
	} else {
		for _, name := range splitFiles(*customCSV) {
			r, warnings, err := stats.ReadFile(name, delimiter)
			if err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			for _, w := range warnings {
				warn("%s: %s", name, w)
			}
			results = append(results, r...)
		}
	}

	opts := stats.DefaultOptions()
	opts.QuestionRange = *questionRange
	opts.TeamNamingThreshold = *threshold
	opts.Flags = flags
	sources, err := loadSources(fs.Args(), *merge)
	if err != nil {
		return err
	}
	for _, s := range sources {
		warnings, err := stats.Add(s.doc, results, opts)
		if err != nil {
			return err
		}
		for _, w := range warnings {
			warn("%s", w)
		}
		game := gameOf(s.path)
		out := outputName(s.path, gameExt(game), "_with_stats", *addTS == "on")
		if err := os.WriteFile(out, []byte(fsource.ComposeGame(s.doc, fsource.NumbersDefault, game)), outputFileMode); err != nil {
			return err
		}
		reportOutput(out)
	}
	return nil
}

// splitFiles reads --custom_csv, which takes several files comma-separated —
// unless a comma is part of a name that exists, as chgksuite's own check allows.
func splitFiles(s string) []string {
	parts := strings.Split(s, ",")
	if len(parts) == 1 {
		return parts
	}
	for _, p := range parts {
		if _, err := os.Stat(p); err != nil {
			return []string{s}
		}
	}
	return parts
}

func csvDelimiter(jsonArgs string) (rune, error) {
	var opts struct {
		Delimiter string `json:"delimiter"`
	}
	if err := json.Unmarshal([]byte(jsonArgs), &opts); err != nil {
		return 0, fmt.Errorf("--custom_csv_args: %w", err)
	}
	if opts.Delimiter == "" {
		return ',', nil
	}
	d := []rune(opts.Delimiter)
	if len(d) != 1 {
		return 0, fmt.Errorf("--custom_csv_args: delimiter %q is not one character", opts.Delimiter)
	}
	return d[0], nil
}
