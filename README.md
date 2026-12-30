# Tuple Queue

Reps build a call queue from the GHL time-zone Batch List stages, ranked by Lead Score, and it lands in their GHL Manual Actions dialer. Leads stay free for any rep until the business books; a queued lead gets a short soft hold so two reps never dial it at the same time.

Live at queue.tupletools.com (Cloudflare Worker, deploys from `main`). Setup: [SETUP.md](SETUP.md).

## How it works
1. Rep picks a time zone, batch size (10 to 200), trade and whether to include big brands.
2. The Worker searches GHL for open, unowned leads in that zone's Batch List stage, drops anything held by another rep, resting, booked or marked do-not-call, and sorts by Lead Score.
3. Each lead, in rank order, gets the rep as contact owner plus the tag `call queue`. The single GHL "Tuple Call Queue" workflow turns that tag into a Manual Call, which goes to the contact owner. Reps are matched to GHL users by email, so a new rep needs no workflow change.
4. After each call the rep picks an outcome in the GHL dialer. A GHL workflow posts it to `/api/hook/outcome`, which releases the hold and applies the rest period.
5. Every 2 minutes a cron job sends expired holds back to the pool: tag off, out of the workflow, owner cleared. The owner is never cleared on a booked lead, a lead with a live appointment, a Follow Up still on hold, or a lead someone else now owns.

6. **Email Collected** disposition: the lead leaves the dialer but stays with that rep for 14 days while the GHL workflow "Tuple Email Booking Sequence - Claude" emails it (tag `email sequence`). Other call results in that window don't take it away. If it isn't booked by day 14, the Queue tags it `email sequence done`, adds a contact note, clears the owner and it goes back to the pool. The workflow never enrolls a contact tagged `email sequence done`, the Queue shows "Emailed before" on it, and logging Email Collected on it again counts as a Follow Up.

## Rules (wrangler.toml)
| Setting | Default |
| --- | --- |
| HOLD_HOURS | 72 (uncalled new leads go back to the pool after 3 days) |
| PIPELINE_SKIP_STAGES | closed won (pipeline stages reps can't queue) |
| MAX_DIALS | 3 (no answer/voicemail: no rest; the lead goes back to the end of the rep's Manual Actions, up to this many dials per queue, then back to the pool) |
| REDIAL_MINUTES | 2 |
| ON_HOLD_DAYS | 70 (0 = off) |
| ON_HOLD_STAGES | on hold |
| NOT_INTERESTED_DAYS | 90 |
| CALLBACK_DAYS | 2 |
| EMAIL_HOLD_DAYS | 14 |
| WHALE_REVIEWS | 800 |

Big-brand names live in `src/brands.js`.

## Test
`npm install && npm test` runs the Worker against a fake GHL (`test/fake-ghl.mjs`).

## Pipeline leads (2026-12-17)
Besides new Batch List leads, reps can add people already in the pipeline (Appointment Booked, No Show, Agreement Sent, any stage after the Batch Lists except Closed Won) to their queue. Pick a count or All per stage, and mix and match with new leads in one build. Only the rep's own and unassigned leads are offered. Every build adds to the queue; nothing in it is erased. Pipeline leads never expire back to the pool and never lose their owner (release or 3 no-answers just takes them out of the dialer).

## On Hold leads go back to the pool (2026-12-18)
Hourly (cron `17 * * * *`), the Worker walks the open opportunities in the On Hold stage(s). A lead that entered the stage more than ON_HOLD_DAYS ago, still has an owner, isn't in anyone's live queue and has **never** had an appointment (any status) gets its owner cleared, leaves the dialer, and gets a note. Any rep can then pull it from Pipeline leads > On Hold. Leads that ever booked stay with their rep and are remembered so they aren't rechecked. A few leads per run (Cloudflare's per-run call cap); full passes every 6 hours. Owner can force a pass: `POST /api/admin/onhold-sweep`.

## Pick specific pipeline people (2026-12-18)
Each stage row has "Pick people": a sheet lists everyone in the stage the rep can call (theirs first, then score; other reps' queued leads hidden; ones already in their queue greyed). `GET /api/queue/stage-leads?stageId=`; build with `{stageId, ids:[...]}`. Number and All still work.

## Never another rep's lead (2026-12-22)
Three guards: (1) search results owned by anyone but the building rep are dropped (even if GHL's filter lets them through); (2) right before a lead is sent to the dialer, its owner is re-read from GHL and a lead owned by another rep is skipped and left alone ("Assigned to another rep"); (3) every cron run re-reads the owner of 6 queued leads (round robin) and drops any another rep now owns from the holder's queue and dialer, without touching the owner. Owner can run a bigger pass: `POST /api/admin/owner-audit {n}` (max 40).

## Clear my queue and start fresh (2026-12-30)
When a rep already has leads in their queue, the builder shows a choice: "Keep my leads" (default, the build adds on top) or "Clear and start fresh". Fresh asks for confirmation, then calls `POST /api/queue/release {fresh:true}` and clears the dialer before the new build runs. Only queue holds are released (owner cleared; pipeline leads leave the dialer but keep their owner). Follow Ups, email holds and booked leads are untouched. The cleared new leads stay out of that rep's builds for 24 hours (`cleared` on the lead state, CLEARED_HOURS) so the fresh list never pulls them back; other reps can take them right away.
