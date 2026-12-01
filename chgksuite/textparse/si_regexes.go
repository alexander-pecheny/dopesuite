package textparse

import "regexp"

// The SI and troika markers: regexes_ru.json's si_* keys, plus the ones
// parser.py keeps to itself because they are the same in every language (a
// question's number in SI is its point value, and a troika's is 1, 2 or 3).

var (
	// reStyleHeading is the marker docxread writes for a heading paragraph.
	reStyleHeading = regexp.MustCompile(`^\$\$H(\d)\$\$` + ws + `*(.*)`)

	reSiQuestionNum     = regexp.MustCompile(`^(\d+)\.` + ws + `+`)
	reSiQuestionNumOnly = regexp.MustCompile(`^(\d+)\.?$`)
	// reSiThemeAuthored is an inline theme header, "2. Zero (David Edjibia)":
	// a small index and an author in brackets at the end, for a document whose
	// styling did not mark the header as a heading.
	reSiThemeAuthored = regexp.MustCompile(`^(\d+)\.` + ws + `+(.+\([^)]+\))` + ws + `*$`)

	// reSiFormFallback reads "Форма:" in a language whose regexes name no
	// si_form of their own.
	reSiFormFallback      = regexp.MustCompile(`(?i)^Форма` + ws + `*:`)
	reLeadingNum          = regexp.MustCompile(`^\d+[\.\)]` + ws + `*`)
	reAuthorGratitudeMeta = regexp.MustCompile(`(?i)^Автор(?:ы|ка)?` + ws + `+благодар`)
	reThemesHeader        = regexp.MustCompile(`(?i)^тем[ыа]` + ws + `*:?$`)
	// RE2's \b is ASCII-only, and these words end in Cyrillic or are followed
	// by it, so the boundaries are spelled out as "not a letter or digit".
	reURLLike = regexp.MustCompile(`https?://|www\.|/|\.(?:ru|com|net|org|io|info|edu|su|by|ua|kz)(?:[^\p{L}\p{N}_]|$)`)
)

// The point values an SI question can be worth run from siStep to siTop in
// steps of siStep, and a troika тема has troikaQuestions questions.
const (
	siStep          = 10
	siTop           = 100
	troikaQuestions = 3
)

// siQuestionNumbers are the point values an SI question can be worth; a line
// numbered anything else is not a question.
var siQuestionNumbers = numbersBy(siStep, siTop, siStep)

var (
	reTroikaRedundantThemePrefix    = regexp.MustCompile(`(?i)^ТЕМА[\.:]` + ws + `*`)
	reTroikaThemeNumBeforeRedundant = regexp.MustCompile(`(?i)^ТЕМА` + ws + `+\d+(?:` + ws + `*\([^)]+\))?[\.:]` + ws + `*(ТЕМА[\.:])`)
	reTroikaTheme                   = regexp.MustCompile(`(?i)^ТЕМА(?:` + ws + `+\d+(?:` + ws + `*\([^)]+\))?)?[\.:]` + ws + `*.+`)
	reTroikaSection                 = regexp.MustCompile(`(?i)^ГРУППОВОЙ` + ws + `+ЭТАП` + ws + `+\d+` + ws + `*$`)
	reTroikaPointsSection           = regexp.MustCompile(`(?i)^ТЕМЫ` + ws + `+ЗА` + ws + `+\d+` + ws + `+балл\S*` + ws + `*$`)
	reTroikaBattle                  = regexp.MustCompile(`(?i)^БОЙ` + ws + `+(?:\d+|[IVXLCDM]+)` + ws + `*$`)
	reTroikaFinal                   = regexp.MustCompile(`(?i)^\d+/\d+` + ws + `+ФИНАЛА\.?` + ws + `*$`)
	reTroikaQuestionNum             = regexp.MustCompile(`^(\d+)\.?` + ws + `+`)
	reTroikaQuestionNumOnly         = regexp.MustCompile(`^(\d+)\.?$`)
	// reTroikaMultiforaQuestion is the multifora variant's question marker:
	// "N.M." (theme index, question index), sometimes spelled "Question N.M."
	// or, in the reserve pool, "ResN.M.". The dot after M is required, so a bare
	// "N. Name" theme header is not read as a question.
	reTroikaMultiforaQuestion = regexp.MustCompile(`(?i)^(?:ВОПРОС` + ws + `+|ЗАП)?\d+` + ws + `*\.` + ws + `*(\d+)` + ws + `*\.` + ws + `*`)
	reTroikaMultiforaDetect   = regexp.MustCompile(`(?im)^` + ws + `*(?:\$\$H\d\$\$` + ws + `*)?(?:ВОПРОС` + ws + `+|ЗАП)?\d+` + ws + `*\.` + ws + `*\d+` + ws + `*\.`)
	reTroikaNumberedTheme     = regexp.MustCompile(`^\d+\.` + ws + `+\S`)
	reTroikaReserveSection    = regexp.MustCompile(`(?i)^ЗАПАС` + ws + `*$`)
	reTroikaReserveTheme      = regexp.MustCompile(`(?i)^ЗАПАС` + ws + `*-` + ws + `*\d+` + ws + `*\.` + ws + `*.+`)
	reTroikaSourceItem        = regexp.MustCompile(`^(\d+)[\.\)]` + ws + `+`)
	reTroikaHostNote          = regexp.MustCompile(`(?i)^\[?(?:Ведущему|Комментарий` + ws + `+ведущему)(?:[^\p{L}\p{N}_]|$)`)
	reTroikaSourceItemLine    = regexp.MustCompile(`(?m)^` + ws + `*(\d+)[\.\)]` + ws + `+(.+)$`)
)

// troikaQuestionNumbers: a troika theme holds three questions.
var troikaQuestionNumbers = numbersBy(1, troikaQuestions, 1)

func numbersBy(from, to, step int) map[int]bool {
	out := map[int]bool{}
	for n := from; n <= to; n += step {
		out[n] = true
	}
	return out
}

// structuralTypes are the elements that close whatever question was being read.
var structuralTypes = map[string]bool{
	"battle": true, "round": true, "section": true, "theme": true,
	"heading": true, "editor": true, "date": true, "meta": true,
}

// questionFields are the labels that open a field of the question in hand, in
// the order SI tries them.
func questionFields(rx *regexSet) []named {
	form := rx.field("si_form")
	if form == nil {
		form = reSiFormFallback
	}
	out := []named{{"form", form}}
	for _, field := range []string{"answer", "zachet", "nezachet", "comment", "source"} {
		if re := rx.field(field); re != nil {
			out = append(out, named{field, re})
		}
	}
	return out
}
