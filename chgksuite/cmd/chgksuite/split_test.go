package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// --split_files writes one .docx per part, numbered after the packet and
// keeping the other switches' suffixes; and it refuses, before writing
// anything, when a part would land on another export's file.
func TestSplitFilesNamesAndCollisions(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	loadedSettings = nil
	dir := t.TempDir()
	packet := filepath.Join(dir, "packet.4s")
	src := "### Пакет\n\n? Первый\n! Один\n\n(FILEBREAK)\n\n? Второй\n! Два\n"
	if err := os.WriteFile(packet, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := compose([]string{"docx", "--split_files", "--nosources", "--optimize_size", "off", packet}); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"packet_1_no_sources.docx", "packet_2_no_sources.docx"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Error(err)
		}
	}

	other := filepath.Join(dir, "packet_1.4s")
	if err := os.WriteFile(other, []byte("? Третий\n! Три\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fresh := t.TempDir()
	for _, p := range []string{packet, other} {
		data, _ := os.ReadFile(p)
		_ = os.WriteFile(filepath.Join(fresh, filepath.Base(p)), data, 0o644)
	}
	err := compose([]string{"docx", "--split_files", "--optimize_size", "off",
		filepath.Join(fresh, "packet.4s"), filepath.Join(fresh, "packet_1.4s")})
	if err == nil || !strings.Contains(err.Error(), "packet_1.docx") {
		t.Fatalf("err = %v, want a collision on packet_1.docx", err)
	}
	if out, _ := filepath.Glob(filepath.Join(fresh, "*.docx")); len(out) != 0 {
		t.Errorf("wrote %v before refusing", out)
	}
}
