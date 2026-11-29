---
status: accepted
date: 2026-11-28
---

# A page has one address for its host and its viewers

A fest had two trees: `/host/fest/…`, where it was run, and `/fest/…`, where
it was watched. Hosts sent the host links to viewers by mistake, and switched
between the trees all day, through the ☰ menu, to see what the hall saw.

## Decision

- **One address.** Every page lives under `/fest/…` (and the home page at
  `/`). `/host` and `/host/…` answer 308 with the same path without the
  prefix, query kept, for good: bookmarks and links already sent keep working.
- **The session decides what a page shows.** A game page is the host's when the
  server lets the visitor edit the game or one of its venue sheets (the init
  payload's `canEdit` and `sheets`), the viewer's otherwise. A fest's page is
  the dashboard for its organizers (a role that manages the fest), and its
  public page for everyone else, a host limited to some games included; a
  private fest's public page opens to its people alone. The pages only a host
  has (settings, rosters, the export, the history…) sit under `/fest/{fest}/…`
  in the host pages' table, which the `/fest/` router asks first; no session
  sends the visitor to log in and back, no role is a 404.
- **A host previews.** `?viewer=1` shows a host the page as a viewer sees it.
  The switch is always in view: an eye by the game header's sync dot and at the
  end of the dashboard's bar, a pencil back while previewing. The flag rides
  that page's URL alone.
- **Home is one list.** A signed-in visitor's own fests come first, each marked,
  with the form that makes one; then the public fests they do not run. The
  «Мои фесты» crumb is gone: every trail starts at 🏠.

## Consequences

The page script reads host mode from the init payload, not the path
(`parseGameRoute`). A page that a host can see as a viewer must say no more
than the payload does; the server's guards on every write are unchanged.
