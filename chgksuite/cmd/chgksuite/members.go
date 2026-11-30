package main

import (
	"encoding/json"
	"fmt"
	"os"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/credits"
)

// `chgksuite members` prints, as JSON, the documents of an archive that have
// questions — each one's path in the archive, its question count, and whether
// `credits` picks it without --member — so the rating site can ask the
// organizer which one is the packet. A single document lists nothing. Like
// `credits` it is not in the usage table.
//
//	chgksuite members [--name packet.zip] [--questions 36] <file | ->
//
// A password-protected archive exits with code 3.
func membersCmd(args []string) error {
	fs := newFlagSet("members")
	name := fs.String("name", "", "the archive's original file name; its extension picks the format")
	questions := fs.Int("questions", 0, "how many questions the tournament has; tells which file is picked")
	pdftotext := fs.String("pdftotext", os.Getenv("CHGKSUITE_PDFTOTEXT"), `the pdftotext binary PDFs are read with; "pdftotext" on PATH when empty`)
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("members takes one file, or - for stdin")
	}
	in := fs.Arg(0)
	data, err := readInput(in)
	if err != nil {
		return err
	}
	if *name == "" {
		*name = in
	}
	m, err := credits.Members(*name, data, credits.Options{Questions: *questions, PDFToText: *pdftotext})
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	return enc.Encode(struct {
		Members []credits.Member `json:"members"`
	}{m})
}
