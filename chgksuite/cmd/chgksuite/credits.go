package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/credits"
)

// `chgksuite credits` prints, as JSON, who a packet credits: its tours with
// their question numbers, every meta and editor-line paragraph with its
// position, and each question's author field — no other question field
// (credits says what it reads). It is for the rating site, which
// turns this into player links, so like `spec` it is not in the usage table.
//
//	chgksuite credits [--name packet.zip] [--questions 36] [--member path] <file | ->
//
// --name gives the format when the file itself has no telling extension, as with
// a stored upload or stdin. A password-protected file exits with code 3. --questions is the tournament's question count, which
// picks the packet out of a zip's other documents; --member names it instead
// (a path `chgksuite members` lists), and a member that is no packet of the
// archive exits with code 7.
func creditsCmd(args []string) error {
	fs := newFlagSet("credits")
	name := fs.String("name", "", "the packet's original file name; its extension picks the format")
	questions := fs.Int("questions", 0, "how many questions the tournament has; picks the packet out of a zip")
	member := memberFlag(fs)
	pdftotext := fs.String("pdftotext", os.Getenv("CHGKSUITE_PDFTOTEXT"), `the pdftotext binary PDFs are read with; "pdftotext" on PATH when empty`)
	if err := parseFlags(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("credits takes one file, or - for stdin")
	}
	in := fs.Arg(0)
	data, err := readInput(in)
	if err != nil {
		return err
	}
	if *name == "" {
		*name = in
	}
	c, err := credits.Read(*name, data, credits.Options{Questions: *questions, PDFToText: *pdftotext, Member: *member})
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	return enc.Encode(c)
}

// readInput reads the file at in, or stdin when in is "-".
func readInput(in string) ([]byte, error) {
	if in == "-" {
		return io.ReadAll(os.Stdin)
	}
	return os.ReadFile(in)
}

// memberFlag is --member: the archive's file to read as the packet.
func memberFlag(fs *flagSet) *string {
	return fs.String("member", "", "the archive's file to read as the packet, by its path in the archive; picked by the question count when empty")
}
