# Tuple Queue

Reps build a call queue from the GHL time-zone Batch List stages, ranked by Lead Score, and it lands in their GHL Manual Actions dialer. Leads stay free for any rep until the business books; a queued lead gets a short soft hold so two reps never dial it at the same time.

Live at queue.tupletools.com (Cloudflare Worker, deploys from `main`). Setup: [SETUP.md](SETUP.md).

## How it works
1. Rep picks a time zone, batch size (10 to 200), trade and whether to include big brands.
2. The Worker searches GHL for open, unowned leads in that zone's Batch List stage, drops anything held by another rep, resting, booked or marked do-not-call, and sorts by Lead Score.
3. Each lead gets the rep's queue tag (for example `queue josh`) in rank order. The GHL "Tuple Call Queue" workflow turns that tag into a Manual Call for that rep.
4. After each call the rep picks an outcome in the GHL dialer. A GHL workflow posts it to `/api/hook/outcome`, which releases the hold and applies the rest period.
5. Every 10 minutes a cron job sends expired holds back to the pool and pulls them out of the rep's dialer.

## Rules (wrangler.toml)
| Setting | Default |
| --- | --- |
| HOLD_HOURS | 12 |
| NO_ANSWER_DAYS | 3 |
| MAX_TRIES / TRIES_REST_DAYS | 5 / 30 |
| NOT_INTERESTED_DAYS | 90 |
| CALLBACK_DAYS | 7 |
| WHALE_REVIEWS | 800 |

Big-brand names live in `src/brands.js`.

## Test
`npm install && npm test` runs the Worker against a fake GHL (`test/fake-ghl.mjs`).
