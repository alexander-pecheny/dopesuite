package qyserver

import (
	"context"
	"mime"
	"net/http"
	"strconv"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/docx"
	"code.pecheny.me/pecheny/dopesuite/chgksuite/fsource"

	"qy/qy/domain/contest"
	"qy/qy/domain/question"
	"qy/qy/storage/store"
	"qy/qy/web/route"
)

// likedDocxPage is the questions a juror liked as a .docx, made by
// chgksuite's exporter, the one xy exports packages with.
const likedDocxPage = votePage + "/liked.docx"

func (s *server) handleLikedDocx(w http.ResponseWriter, r *http.Request, sc route.Scope) error {
	ctx := r.Context()
	c, j, err := s.yearJuror(r, sc)
	if err != nil {
		return err
	}
	if j.kind == "" {
		return route.Forbidden(str.Vote.Page.NotJuror())
	}
	b, err := s.likedDocx(ctx, c, j)
	if err != nil {
		return err
	}
	name := "qy" + strconv.Itoa(c.Year) + "_liked.docx"
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	_, err = w.Write(b)
	return err
}

// favouriteStar follows the favourite's number in the .docx.
const favouriteStar = "★"

// likedDocx is the jury's copy of every question the juror liked, in QY
// order, the favourite with a star by its number.
func (s *server) likedDocx(ctx context.Context, c contest.Contest, j juror) ([]byte, error) {
	qs, err := likedQuestions(ctx, s.db, c, j)
	if err != nil {
		return nil, err
	}
	fav, err := favouriteOf(ctx, s.db, c.Year, j.userID)
	if err != nil {
		return nil, err
	}
	doc := fsource.Doc{{Type: "heading", Content: str.Vote.Liked.DocTitle(strconv.Itoa(c.Year))}}
	images := map[string][]byte{}
	for _, q := range qs {
		fq, err := s.docxQuestion(ctx, q, images)
		if err != nil {
			return nil, err
		}
		if q.ID == fav {
			fq.Set("number", qyLabel(q.QY)+" "+favouriteStar)
		}
		doc = append(doc, fsource.Pair{Type: "Question", Content: fq})
	}
	return docx.Export(doc, images, docx.Options{})
}

// docxQuestion is q's jury copy as chgksuite's structure, its pictures put
// into images under the names its handout refers to them by.
func (s *server) docxQuestion(ctx context.Context, q store.Question, images map[string][]byte) (*fsource.Question, error) {
	handout, text := question.SplitHandout(q.Clean.Text)
	for i, f := range q.Images {
		_, data, err := store.FileData(ctx, s.db, f.ID)
		if err != nil {
			return nil, err
		}
		name := qyLabel(q.QY) + "_" + strconv.Itoa(i+1) + "." + store.ImageTypes[f.ContentType]
		images[name] = data
		if handout != "" {
			handout += "\n"
		}
		handout += "(img " + name + ")"
	}
	fq := fsource.NewQuestion()
	fq.Set("number", qyLabel(q.QY))
	if handout != "" {
		fq.Set("handout", handout)
	}
	fq.Set("question", text)
	for _, f := range []struct{ key, value string }{
		{"answer", q.Clean.Answer}, {"zachet", q.Clean.Zachet}, {"nezachet", q.Clean.Nezachet},
		{"comment", q.Clean.Comment}, {"source", q.Clean.Source},
	} {
		if f.value != "" {
			fq.Set(f.key, f.value)
		}
	}
	return fq, nil
}
