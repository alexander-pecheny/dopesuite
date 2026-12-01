// Package view holds shared presentation/view-model types that both the server
// and the HTTP handler packages need to name — kept in a leaf so neither side
// has to import the other.
package view

import "code.pecheny.me/pecheny/dopesuite/dopecore/idstr"

// HostFest is the fest-header model shown across the host pages (dashboard,
// roster, numbers, games).
type HostFest struct {
	ID        int64
	Slug      string
	Title     string
	StartDate string
	EndDate   string
	Dates     string
	IsPublic  bool
}

// Ref is how an address names a fest or a game: its slug when set, else its
// id, so users see /fest/my-fest in preference to /fest/123.
func Ref(slug string, id int64) string {
	if slug != "" {
		return slug
	}
	return idstr.Format(id)
}

// Ref is the fest's name in its addresses (Ref).
func (h HostFest) Ref() string { return Ref(h.Slug, h.ID) }
