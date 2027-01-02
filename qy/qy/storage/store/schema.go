// Package store is qy's persistence: the schema as an ordered list of
// migrations (dopecore/schema). A new step takes the next number and goes at
// the end; `server/tests/testdata/schema.sql` pins what the list makes of an
// empty file.
package store

import (
	"database/sql"

	"code.pecheny.me/pecheny/dopesuite/dopecore/schema"
)

// sloplint: ignore[magic-numbers] a step's version is its id in schema_versions, not a quantity
var Migrations = []schema.Migration{
	{Version: 1, Name: "the v1 schema", Up: schema.Exec(`
-- ===== accounts =====
-- The shape dopecore/tglogin and dopecore/authcred expect. rating_id is the
-- person's id on rating.chgk.info, which nominators and popular voters give.
create table if not exists users(
  id integer primary key,
  telegram_user_id integer unique,
  telegram_username text,
  telegram_name text,
  username text unique,
  password_hash text,
  password_salt text,
  rating_id integer,
  created_at text not null,
  updated_at text not null
);

create table if not exists sessions(
  id integer primary key,
  user_id integer not null references users(id) on delete cascade,
  token_hash text not null unique,
  created_at text not null,
  expires_at text not null,
  last_seen_at text not null
);

create table if not exists telegram_login_codes(
  id integer primary key,
  code text not null unique,
  kind text not null check (kind in ('register','login')),
  user_id integer references users(id),
  telegram_user_id integer,
  telegram_username text,
  telegram_name text,
  created_at text not null,
  expires_at text not null,
  consumed_at text
);

-- Admins and jurors are named by their telegram handle, so the organisers can
-- add them before they have ever logged in.
create table if not exists admins(
  telegram_username text primary key collate nocase
);

-- ===== the contest =====
-- Every date is a calendar day in Moscow time, inclusive at both ends.
create table if not exists contests(
  year integer primary key,
  questions_from text not null,
  questions_to text not null,
  nomination_start text not null,
  nomination_end text not null,
  prelim_start text not null,
  prelim_end text not null,
  factcheck_start text not null,
  factcheck_end text not null,
  final_start text not null,
  final_end text not null,
  results_date text not null,
  main_slots integer not null default 5,
  reserve_slots integer not null default 3,
  portion_size integer not null default 36,
  portion_days integer not null default 3,
  expert_cutoff integer not null default 10,
  people_cutoff integer not null default 3,
  numbered_at text,
  shortlist_frozen_at text,
  results_published_at text
);

create table if not exists jurors(
  year integer not null references contests(year) on delete cascade,
  telegram_username text not null collate nocase,
  kind text not null check (kind in ('expert','people')),
  name text not null,
  primary key(year, telegram_username)
);

-- A question as nominated. orig is what the nominator gave, parsed, with its
-- credits; clean is the anonymised copy the jury reads. Both are JSON objects
-- of the question's fields (domain/question).
create table if not exists questions(
  id integer primary key,
  year integer not null references contests(year) on delete cascade,
  qy integer,
  status text not null default 'new' check (status in ('new','approved','rejected')),
  merged_into integer references questions(id) on delete set null,
  gq_id integer,
  link text not null default '',
  published integer not null default 0,
  source_text text not null,
  orig text not null default '{}',
  clean text not null default '{}',
  tournament_id integer,
  tournament_title text not null default '',
  tournament_start text not null default '',
  tournament_end text not null default '',
  factcheck text not null default '',
  extra_context text not null default '',
  author_declined integer not null default 0,
  shortlist_pin text check (shortlist_pin in ('add','remove')),
  ai_status text not null default 'pending' check (ai_status in ('pending','done','failed')),
  ai_error text not null default '',
  created_at text not null,
  updated_at text not null,
  unique(year, qy)
);
create unique index if not exists questions_gq on questions(year, gq_id) where gq_id is not null;

-- One nominator's slot: 1..main_slots are the main picks, the rest reserves.
create table if not exists nominations(
  id integer primary key,
  year integer not null references contests(year) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  slot integer not null,
  question_id integer not null references questions(id) on delete cascade,
  created_at text not null,
  unique(year, user_id, slot)
);

-- A proposed redaction of one field of a question's clean copy.
create table if not exists suggestions(
  id integer primary key,
  question_id integer not null references questions(id) on delete cascade,
  field text not null,
  quote text not null,
  replacement text not null,
  reason text not null default '',
  source text not null check (source in ('rule','ai')),
  status text not null default 'pending' check (status in ('pending','accepted','rejected')),
  created_at text not null
);
create index if not exists suggestions_question on suggestions(question_id, id);

-- ===== voting =====
-- A first-stage like. A juror may withdraw it during the factcheck, which
-- deletes the row like any other unlike.
create table if not exists likes(
  user_id integer not null references users(id) on delete cascade,
  question_id integer not null references questions(id) on delete cascade,
  created_at text not null,
  primary key(user_id, question_id)
);

create table if not exists shortlist(
  year integer not null references contests(year) on delete cascade,
  question_id integer not null references questions(id) on delete cascade,
  primary key(year, question_id)
);

-- An expert juror's 1–10 mark. A ballot counts only once every shortlisted
-- question has one.
create table if not exists scores(
  user_id integer not null references users(id) on delete cascade,
  question_id integer not null references questions(id) on delete cascade,
  score integer not null check (score between 1 and 10),
  updated_at text not null,
  primary key(user_id, question_id)
);

-- The popular vote: three different questions for 5, 4 and 3 points.
create table if not exists popular_votes(
  year integer not null references contests(year) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  first_id integer not null references questions(id) on delete cascade,
  second_id integer not null references questions(id) on delete cascade,
  third_id integer not null references questions(id) on delete cascade,
  updated_at text not null,
  primary key(year, user_id)
);

-- ===== pages =====
-- The CMS, after studchr's site_v2: a page per path, every save a revision,
-- and uploaded files served at their own path.
create table if not exists pages(
  path text primary key,
  title text not null,
  format text not null default 'markdown' check (format in ('markdown','html')),
  body text not null,
  updated_at text not null,
  updated_by integer references users(id)
);

create table if not exists page_revisions(
  id integer primary key,
  path text not null,
  title text not null,
  format text not null,
  body text not null,
  deleted integer not null default 0,
  created_at text not null,
  author_id integer references users(id)
);
create index if not exists page_revisions_path on page_revisions(path, id);

create table if not exists assets(
  path text primary key,
  content_type text not null,
  data blob not null,
  updated_at text not null,
  updated_by integer references users(id)
);
`)},
	{Version: 2, Name: "nomination fields and handout files", Up: schema.Exec(`
-- An unpublished question is nominated with a link to its tournament, which
-- need not be on rating.chgk.info.
alter table questions add column tournament_link text not null default '';

-- A file a nominator attached to an unpublished question as its handout.
create table if not exists question_files(
  id integer primary key,
  question_id integer not null references questions(id) on delete cascade,
  name text not null,
  content_type text not null,
  data blob not null,
  created_at text not null
);
create index if not exists question_files_question on question_files(question_id, id);
`)},
	{Version: 3, Name: "nomination appeals and jurors' rating ids", Up: schema.Exec(`
-- Why the nominator thinks the automatic check of the rules is wrong about
-- this question, for the admins to decide.
alter table nominations add column appeal text not null default '';

-- A juror's id on rating.chgk.info, which the check of the rules matches
-- against a tournament's editors; null until an admin enters it.
alter table jurors add column rating_id integer;
`)},
	{Version: 4, Name: "channel posts forwarded to the bot", Up: schema.Exec(`
-- A channel post somebody forwarded to the bot, for a post telegram's web
-- page does not show (the newer formatting): the form loads the post's link
-- from here first.
create table telegram_posts(
  channel text not null collate nocase,
  message_id integer not null,
  text text not null,
  forwarded_by integer not null,
  created_at text not null,
  primary key(channel, message_id)
);
`)},
	{Version: 5, Name: "anonymous jurors, and jurors and admins by telegram id", Up: schema.Exec(`
-- An anonymous juror votes like the others but is named nowhere on the site:
-- not in the rules' list of the jury, not by the nomination check.
alter table jurors add column anonymous integer not null default 0;
-- A handle can change hands; the telegram id cannot. A juror or an admin is
-- entered by handle or by id, and the first login under the handle writes
-- the id here; from then on only the id lets them in.
alter table jurors add column telegram_user_id integer;
alter table admins add column telegram_user_id integer;
update jurors set telegram_user_id = (select u.telegram_user_id from users u
  where u.telegram_username = jurors.telegram_username collate nocase and u.telegram_user_id is not null
  order by u.updated_at desc limit 1);
update admins set telegram_user_id = (select u.telegram_user_id from users u
  where u.telegram_username = admins.telegram_username collate nocase and u.telegram_user_id is not null
  order by u.updated_at desc limit 1);
`)},
	{Version: 6, Name: "nominations from the preliminary sheet", Up: schema.Exec(`
-- A nomination imported from the preliminary sheet (import-sheet), made
-- before the contest opened. Its nominator is a user with a rating ID and no
-- way to log in. It counts only while nobody with that rating ID has
-- nominated through the form.
alter table nominations add column sheet integer not null default 0;
`)},
	{Version: 7, Name: "questions in Ukrainian and Belarusian, translated", Up: schema.Exec(`
-- lang is the language the question is written in, null until the background
-- pass has detected it (domain/lang); an admin may correct it. A question not
-- in Russian gets translation, the clean copy in Russian: the model's at first,
-- then the admin's once translation_edited is set. translation_of is the clean
-- copy it was made from, so a translation whose clean copy has changed since is
-- stale: the pass translates it again unless an admin has edited it.
-- translation_error is the model's failure, which holds the pass off the
-- question until an admin asks for a translation again.
alter table questions add column lang text check (lang in ('ru','uk','be'));
alter table questions add column translation text not null default '{}';
alter table questions add column translation_of text not null default '';
alter table questions add column translation_edited integer not null default 0;
alter table questions add column translation_error text not null default '';
`)},
	// A juror may mark one of the questions they liked as their favourite,
	// which counts for more than a like (tally.FavouritePoints). The server
	// keeps it to one per juror and year.
	{Version: 8, Name: "the favourite question of a juror", Up: schema.Exec(`alter table likes add column favourite integer not null default 0;`)},
	{Version: 9, Name: "portions the admins have read", Up: schema.Exec(`
-- A portion of the first stage an admin has read through and marked checked.
-- The jury reads a portion once its day has come and it and every portion
-- before it are checked.
create table portion_checks(
  year integer not null,
  portion integer not null,
  checked_at text not null,
  primary key(year, portion)
);
`)},
	{Version: 10, Name: "the tie-break round of the shortlist", Up: schema.Exec(`
-- An expert juror's 1–10 mark in the tie-break round: the questions tied at a
-- cut of the shortlist (tally.Tie). It is kept apart from the final's scores,
-- because a tied question may make the shortlist and be marked again there.
create table tiebreak_scores(
  user_id integer not null references users(id) on delete cascade,
  question_id integer not null references questions(id) on delete cascade,
  score integer not null check (score between 1 and 10),
  updated_at text not null,
  primary key(user_id, question_id)
);
`)},
	{Version: 11, Name: "portions a juror read and liked nothing in", Up: schema.Exec(`
-- A juror who read portion k of the first stage and liked nothing in it, told
-- apart from one who has not read it yet. A like in the portion clears it.
create table portion_passes(
  user_id integer not null references users(id) on delete cascade,
  year integer not null references contests(year) on delete cascade,
  portion integer not null,
  created_at text not null,
  primary key(user_id, year, portion)
);
`)},
	// Until the admins publish the factcheck, the jury cannot see it or take a
	// like back, so the likes hold still for the tie-break round.
	{Version: 12, Name: "the moment the factcheck is published", Up: schema.Exec(`alter table contests add column factcheck_published_at text;`)},
	{Version: 13, Name: "the questions the factcheck is about", Up: schema.Exec(`
-- The preliminary shortlist when the factcheck was published: only these can
-- make the shortlist. A rank is the place a question had in the tie-break
-- round at that cut, which closed then; 0 if it was not in it.
create table factcheck_set(
  year integer not null references contests(year) on delete cascade,
  question_id integer not null references questions(id) on delete cascade,
  expert_rank integer not null default 0,
  people_rank integer not null default 0,
  primary key(year, question_id)
);
`)},
	// The expert jury's tie-break round closes before the people's jury's
	// opens, because the people's cut depends on which questions the experts
	// take.
	{Version: 14, Name: "the moment the expert jury's round closes", Up: schema.Exec(`alter table contests add column expert_round_closed_at text;`)},
	// The model's draft factcheck and its verdict, which only the admins read;
	// factcheck is what they write for the jury from it.
	{Version: 15, Name: "a draft factcheck and its verdict", Up: schema.Exec(`
alter table questions add column factcheck_draft text not null default '';
alter table questions add column factcheck_verdict text not null default '' check (factcheck_verdict in ('', 'ok', 'minor', 'serious'));
alter table questions add column factcheck_verdict_why text not null default '';
`)},
}

func Migrate(db *sql.DB) error { return schema.Apply(db, Migrations) }
