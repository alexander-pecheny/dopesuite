---
status: accepted
date: 2026-09-15
---

# A Division is a view, not a ranking scope

A tournament may run several зачёты on the same questions — a student
championship where adult teams play вне зачёта, an open championship with a
national medal table inside it. The rating site marks a team's зачёт as a
Flag on the team; ОД and КСИ had no idea of it and ranked everyone in one
table.

The obvious home for a зачёт is the server: a partition key on the flat
Block's standings, so that each Division is a Ranking scope of its own and an
Edge could one day seat «лучшая студенческая команда» into a final. We did not
do that.

## Decision

A Division is a filter the viewer chooses — `?division=<short name>` on the
ОД/КСИ results and detailed tabs and the ОД Экран — and the page re-ranks the
Protocol document in the browser within the chosen set, which is where those
tabs already rank it (ADR-0018). Places are dealt afresh inside the Division;
per-question metrics that depend on the whole field (ОД's рейтинг) are still
reckoned over everyone, since everyone played the question. The server stores
the Flags on the fest team and propagates them into the game state with the
roster; it never ranks a Division and `stage_standings` knows nothing of them.

## Why

Every Division we have met is a way of *looking at* one game's table, not a
thing the Structure advances anyone by: team games that need separate
standings play separate Games. Ranking Divisions server-side would add a
partition to `flat.Standings`, a second standings row per team, and a URL
that must match a stored key — for a report nobody feeds into an Edge. A
viewer-side filter keys on the Flag's short name, works for hand-typed Flags
without a rating id, and is one function over rows the page already has.

If a регламент ever advances a team by its place within a Division, that is
the day a Division becomes a Ranking scope: add the partition to the flat
Block's standings then, and keep this filter as the way to look at it.

## Amendment (2 Oct 2026): a game hides the зачёты that mean nothing there

Every Flag among a game's teams used to offer a зачёт on its pages. On a fest
where ЧР matters in the ОД and not in the КСИ, that offered a ЧР table nobody
wanted. A game now keeps the Flags it does not offer (`games.hidden_divisions`,
set on its «Свойства» page and through `hidden_divisions` in the settings API).
It is a list of the hidden ones, so a Flag that appears later is offered by
default. Hiding only changes this game's own pages: the chips, `?division=`,
the ОД Экран, and the Flag's badge after a team's name there, which in a game
that ignores the зачёт is noise. A Тройка's
`[init] division:` still picks who plays, and another game can still seed from
this one's table kept to a зачёт. When ОД and КСИ get a scheme DSL, it becomes
the place to write this, and it fills the same column.

## Amendment (23 Nov 2026): a зачёт can stand вне зачёта

A school championship lets coaches play the ОД as a team of their own: they
want a table of their own and no place among the children. An ОД now keeps the
Flags whose teams play вне зачёта (`games.outside_divisions`, ticked on its
«Свойства» page, `outside_divisions` in the settings API). In «Все», and in
any other Division such a team also carries, the page deals places among the
rest and lists the teams вне зачёта below them, ranked among themselves, with
«в/з» for a place. Their own Division ranks them as usual. It is still a view
for places: the server's standings (the results API, a seed from this game)
do not move them, and a seed that should leave the coaches out names its
зачёт with `division:`.

Amended 28 Nov 2026: the рейтинг leaves the teams вне зачёта out, on the page
and on the server alike. A question taken by k of the n teams in competition
is worth n − k + 1; the coaches count in neither and get no рейтинг. They
are not competing, so their takes must not make a question cheaper for those
who are. A game offers the зачёты of the teams it plays, so a team an
override adds under a зачёт of its own (ADR-0038) can be put вне зачёта.

Such a зачёт is the fest's own: organizers type it in dope, and the rating
site has no use for it. The export to the site neither compares nor sends it,
and a team whose зачёты it takes from the site keeps it.
