package hostpages

import (
	"dope/dope/domain/multifest"
	ui "dope/dope/web/ui"
	dopestrings "dope/i18nstrings"

	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
)

// venuePicker switches the teams page between the venues the caller may
// edit, and, when allLabel is set, all of them together under that label.
func venuePicker(base string, list []multifest.Venue, current int64, allLabel string) *ui.Element {
	var options []ui.Item
	options = append(options, ui.Name("venue"), ui.Data("autosubmit", ""))
	if allLabel != "" {
		options = append(options, ui.Option(ui.Value(""), ui.Text(allLabel)))
	}
	for _, venue := range list {
		items := []ui.Item{ui.Value(idstr.Format(venue.ID)), ui.Text(venue.Title)}
		if venue.ID == current {
			items = append(items, ui.Selected())
		}
		options = append(options, ui.Option(items...))
	}
	return ui.Form(ui.Method("get"), ui.Action(base),
		ui.Field(ui.Label(dopestrings.Default.Host.Roster.VenuePicker()), ui.Selectfield(options...)))
}
