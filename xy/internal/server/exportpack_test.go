package server

import (
	"archive/zip"
	"bytes"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
)

const packSource = "? Что на картинке? (img pic.png)\n! кот\n@ Автор\n"

// postPack drives the pack endpoint with one 4s source, the given format list
// and optionally the image the source references, and hands back the response
// body plus its Content-Disposition.
func postPack(t *testing.T, ts *httptest.Server, c *apiClient, formats string, withImage bool) ([]byte, string) {
	t.Helper()
	return postPackWith(t, ts, c, formats, withImage, nil)
}

// postPackWith is postPack with further form fields, such as the .hndt.
func postPackWith(t *testing.T, ts *httptest.Server, c *apiClient, formats string, withImage bool, extra map[string]string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("source", packSource)
	_ = mw.WriteField("filename", "Тур 1")
	_ = mw.WriteField("formats", formats)
	for k, v := range extra {
		_ = mw.WriteField(k, v)
	}
	if withImage {
		fw, _ := mw.CreateFormFile("img", "pic.png")
		fw.Write(tinyPNG(t))
	}
	mw.Close()

	req, _ := http.NewRequest("POST", ts.URL+"/api/export/pack", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	for _, ck := range c.jar {
		req.AddCookie(ck)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	mustStatus(t, resp, 200)
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return b, resp.Header.Get("Content-Disposition")
}

func zipNames(t *testing.T, b []byte) []string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatalf("response is not a zip: %v", err)
	}
	var names []string
	for _, f := range zr.File {
		names = append(names, f.Name)
	}
	sort.Strings(names)
	return names
}

// TestExportPackSingleFormatIsBare checks the naming rule: one format asked for
// is one file downloaded, not a zip of one.
func TestExportPackSingleFormatIsBare(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770210, "packone")

	b, disp := postPack(t, ts, c, "4s", false)
	if string(b) != packSource {
		t.Errorf("4s body = %q, want the source verbatim", b)
	}
	if !strings.Contains(disp, `filename="Tur 1.4s"`) {
		t.Errorf("Content-Disposition = %q", disp)
	}
}

// TestExportPackZipsSeveral checks that two formats come back as one zip, that
// the .4s carries its image alongside (it can only reference it by name), and
// that the .docx does not duplicate that image at the zip root.
func TestExportPackZipsSeveral(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770211, "packzip")

	b, disp := postPack(t, ts, c, "4s,docx", true)
	if !strings.Contains(disp, `filename="Tur 1.zip"`) {
		t.Errorf("Content-Disposition = %q", disp)
	}
	got := zipNames(t, b)
	want := []string{"pic.png", "Tur 1.4s", "Tur 1.docx"}
	sort.Strings(want)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("zip entries = %v, want %v", got, want)
	}
}

// TestExportPackImagesOnlyWithFourS: docx embeds its own copy, so a pack without
// the .4s has no reason to carry loose image files.
func TestExportPackImagesOnlyWithFourS(t *testing.T) {
	ts, srv := newTestServer(t)
	stubTypst(t, srv)
	c := registerUser(t, srv, ts, 770212, "packimg")

	b, _ := postPack(t, ts, c, "docx,pdf", true)
	for _, n := range zipNames(t, b) {
		if n == "pic.png" {
			t.Error("pack without .4s should not carry loose images")
		}
	}
}

// TestExportPackHandoutsTwoWays: the handouts come as a PDF per handout (the
// in-person print) or as one PDF holding them all (what an online game sends
// each team), each without the other's files, and the two together in one zip.
// A sheet's name says how many teams it serves: the fake typesetter fits any
// row count on a page, so split-fit stops at its 255-row cap, 85 teams of the
// default three handouts. No name is Cyrillic: the tour «Тур 1» is Tur 1.
func TestExportPackHandoutsTwoWays(t *testing.T) {
	ts, srv := newTestServer(t)
	stubTypst(t, srv)
	c := registerUser(t, srv, ts, 770217, "packhndt")
	hndt := map[string]string{"hndt": "for_question: 1\n\nкот\n---\nfor_question: 2\n\nпёс\n"}

	b, disp := postPackWith(t, ts, c, "handouts_team", false, hndt)
	if string(b) != "%PDF-fake" {
		t.Errorf("one PDF per team: body = %q, want the bare PDF", b)
	}
	if !strings.Contains(disp, `.pdf`) || !strings.Contains(disp, `_handouts.pdf`) {
		t.Errorf("one PDF per team: Content-Disposition = %q", disp)
	}

	b, _ = postPackWith(t, ts, c, "handouts", false, hndt)
	got := zipNames(t, b)
	want := []string{"handouts/q01_85_teams.pdf", "handouts/q02_85_teams.pdf"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("one PDF per handout: zip entries = %v, want %v", got, want)
	}

	b, _ = postPackWith(t, ts, c, "handouts,handouts_team", false, hndt)
	got = zipNames(t, b)
	want = []string{"Tur 1_handouts.pdf", "handouts/q01_85_teams.pdf", "handouts/q02_85_teams.pdf"}
	sort.Strings(want)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("both: zip entries = %v, want %v", got, want)
	}
}

// TestExportPackMobileIsItsOwnFile checks both PDF layouts can be asked for at
// once and land under distinct names.
func TestExportPackMobileIsItsOwnFile(t *testing.T) {
	ts, srv := newTestServer(t)
	stubTypst(t, srv)
	c := registerUser(t, srv, ts, 770213, "packmob")

	b, _ := postPack(t, ts, c, "pdf,pdf_mobile", true)
	got := zipNames(t, b)
	want := []string{"Tur 1.pdf", "Tur 1_mobile.pdf"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("zip entries = %v, want %v", got, want)
	}
}

// TestExportPackSpoilersDocxIsItsOwnFile: the screen copy and the
// written-testing copy are further .docx files, named as chgksuite names them,
// so they can be asked for beside the host's.
func TestExportPackSpoilersDocxIsItsOwnFile(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770215, "packspoil")

	b, _ := postPack(t, ts, c, "docx,docx_screen,docx_spoilers", true)
	got := zipNames(t, b)
	want := []string{"Tur 1.docx", "Tur 1_screen.docx", "Tur 1_screen_spoilers.docx"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("zip entries = %v, want %v", got, want)
	}
}

// TestExportPackDeckAndOpenquiz: the two formats that are neither a document nor
// a PDF land under their own extensions. No image is sent, so openquiz has
// nothing to publish and the test never reaches imgur.
func TestExportPackDeckAndOpenquiz(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770216, "packdeck")

	b, _ := postPack(t, ts, c, "pptx,openquiz", false)
	got := zipNames(t, b)
	want := []string{"Tur 1.json", "Tur 1.pptx"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("zip entries = %v, want %v", got, want)
	}
}

// TestExportPackRejectsNoFormats: an empty selection is a client bug, not an
// empty download.
func TestExportPackRejectsNoFormats(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770214, "packnone")

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("source", packSource)
	_ = mw.WriteField("formats", "")
	mw.Close()
	req, _ := http.NewRequest("POST", ts.URL+"/api/export/pack", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	for _, ck := range c.jar {
		req.AddCookie(ck)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	mustStatus(t, resp, 400)
}

// postExportForm posts a multipart form to an export endpoint and returns the body.
func postExportForm(t *testing.T, ts *httptest.Server, c *apiClient, path string, fields map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		_ = mw.WriteField(k, v)
	}
	mw.Close()
	req, _ := http.NewRequest("POST", ts.URL+path, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	for _, ck := range c.jar {
		req.AddCookie(ck)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	mustStatus(t, resp, 200)
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// zipText is every part of a zip whose name starts with prefix, concatenated.
func zipText(t *testing.T, b []byte, prefix string) string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatalf("not a zip: %v", err)
	}
	var out strings.Builder
	for _, f := range zr.File {
		if !strings.HasPrefix(f.Name, prefix) {
			continue
		}
		rc, _ := f.Open()
		d, _ := io.ReadAll(rc)
		rc.Close()
		out.Write(d)
	}
	return out.String()
}

// TestExportCommentFirstReachesTheRenderers sends comment_first=1 to the docx and
// the pack endpoints and checks the comment comes out before the answer.
func TestExportCommentFirstReachesTheRenderers(t *testing.T) {
	ts, srv := newTestServer(t)
	c := registerUser(t, srv, ts, 770220, "commentfirst")
	const source = "? Вопрос\n! ОТВЕТИК\n/ КОММЕНТАРИЙ\n@ Автор\n"
	commentFirst := func(text string) bool {
		comment, answer := strings.Index(text, "КОММЕНТАРИЙ"), strings.Index(text, "ОТВЕТИК")
		if comment < 0 || answer < 0 {
			t.Fatalf("comment at %d, answer at %d", comment, answer)
		}
		return comment < answer
	}
	for _, on := range []bool{false, true} {
		fields := map[string]string{"source": source, "filename": "x"}
		if on {
			fields["comment_first"] = formOn
		}
		docxBody := postExportForm(t, ts, c, "/api/export/docx", fields)
		if got := commentFirst(zipText(t, docxBody, "word/document.xml")); got != on {
			t.Errorf("/api/export/docx comment_first=%v: comment first is %v", on, got)
		}
		fields["formats"] = "docx_screen,pptx"
		pack := postExportForm(t, ts, c, "/api/export/pack", fields)
		for name, prefix := range map[string]string{"x_screen.docx": "word/document.xml", "x.pptx": "ppt/slides/"} {
			inner := zipText(t, pack, name)
			if got := commentFirst(zipText(t, []byte(inner), prefix)); got != on {
				t.Errorf("pack %s comment_first=%v: comment first is %v", name, on, got)
			}
		}
	}
}
