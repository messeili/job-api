# AI usage log

I used Claude (Claude Code, in the terminal) for most of this take-home.
Here is what I used it for, where I said no to it, and one place where I
went a different way than it suggested.

## What I used AI for

- **Talking through the design.** Before writing code I discussed the queue
  design with the AI — how claiming works, leases, retries, the reaper. I
  wrote the result down in ARCHITECTURE.md and locked it. After that the AI's
  job was to build it, not to redesign it.
- **Writing the code and tests.** The TDD approach was my call — I made it a
  project rule that every feature starts with a failing test, at every level:
  unit, integration, and end-to-end. The AI then worked milestone by
  milestone: failing test first, then the implementation. I read every diff
  before committing.
- **Finding edge cases.** It was good at listing cases I might have missed:
  the reaper dead-lettering a crashed job at max attempts, idempotency under
  concurrent submits, the 413 path.
- **First drafts of docs.** ARCHITECTURE.md, the diagrams, the README, and
  the demo script all started as AI drafts. I reworked all of them.

## Where I pushed back or threw AI output away

- **Progress write per CSV row.** The first import handler updated the
  database once per row. I asked what each row actually costs; a big file
  would mean thousands of pointless writes. It moved to one write per percent
  first, and later I replaced it with a checkpoint every N rows — see the
  last section.
- **`z.coerce.number()` for CSV cells.** The first validation draft used
  Zod's coerce. In JavaScript `Number('')` is `0`, so an empty price cell
  would quietly become a free product. Replaced with a digits-only check.
- **Too many comments.** AI code came with comments explaining what the next
  line does. I had them all removed, kept only comments that explain *why*,
  and made that a written project rule so it didn't creep back.
- **Diagrams.** I asked the AI to draw Mermaid diagrams to explain the flows
  (the state machine, the happy path, retries, crash recovery). Its first
  versions were nested and confusing, so I rejected them and pushed through
  several rounds — flat layout, straight arrows, plain labels — until someone
  new to the system could follow them.
- **SQL placement.** The AI suggested keeping simple queries inlined and using
  domain-specific query modules next to each file. I wanted all SQL in one
  place, so I had it move every production query into a single `src/queries/`
  directory. Test helpers stayed inline because they read better next to their
  assertions.

## One decision where I went against the AI

The AI suggested splitting the queue into buckets, with each worker assigned
its own bucket, so workers would not compete for the same rows.

We actually use distributed buckets at Careem, so I know what they really cost:
buckets need their own heartbeat, rebalancing when workers join or leave, and
a lot of code to get right. That's worth paying when you're spreading load
across many databases. Here there is one Postgres table, and
`FOR UPDATE SKIP LOCKED` already handles the competition — each worker locks
only the single row it is taking, not the table, and everyone else just skips
past it. So the problem buckets solve doesn't really exist at this scale.

One table, polling, and `SKIP LOCKED` does the job for now. If the load ever
outgrows it, buckets can be added behind the same claim query later.

## Something I first skipped, then came back and built

The import job tracks its progress while it walks the CSV rows. Early on we
discussed going further: save the exact row it reached, so if a worker is
killed mid-import, the retry resumes from that row instead of starting from
the top. We had exactly this at Careem — we saved the row we reached and
resumed from it after a crash — so I knew it works, and I also knew it takes
care to get right. At first I skipped it: rows are upserted by sku, so
re-running the whole file lands on the same end state anyway, and a restart
only costs repeated work.

Reviewing the design later, I noticed the stored progress percent was pulling
no weight — we wrote it on every update but never read it for anything. So I
had the AI replace it with something useful: the jobs row now stores a
`checkpoint` (rows done) and a `total`, and the API computes the percent from
them, so the outside contract didn't change. The import writes the bookmark
every N rows (`CHECKPOINT_EVERY_ROWS`, configurable — sized so a batch always
finishes well inside the lease) and only *after* those rows are committed, so
a retry can trust it and skip straight to the first unwritten row. The sales
report still recomputes on retry — its totals live in memory, there is
nothing to resume.

One more thing from production experience: in a real system the CSV would not
travel inside the job payload at all. At Careem we upload the file to S3 and
the worker streams it from there — memory stays flat no matter the file size,
and resume becomes a seek into the stream. That's noted in ARCHITECTURE.md as
the production path; carrying the CSV in the payload is a deliberate
simplification for this exercise.
