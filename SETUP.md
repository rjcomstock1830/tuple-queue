# Tuple Queue setup

About 30 minutes. Do the GHL steps first, then Cloudflare.

## 1. GHL token
1. GHL sub-account > Settings > Private Integrations > Create new integration. Name it "Tuple Queue".
2. Scopes: View Contacts, Edit Contacts, View Opportunities, View Custom Fields, View Users.
3. Copy the token (GHL_TOKEN). Your Location ID is under Settings > Business Profile (GHL_LOCATION_ID, same as the lead builder's).

## 2. Call outcomes (dispositions)
Settings > Phone System > Voice > Custom Dispositions. The Tuple sub-account uses these seven (names matter, case doesn't):
No Answer · Voicemail · Follow Up (callback) · Email Collected (14-day email sequence, see README) · Requested Appointment (booked) · Not Interested · Incorrect Number (bad number) · Do Not Call

Follow Up keeps the lead with that rep for 2 days (CALLBACK_DAYS), then anyone can call it. Real follow-up should be a booked appointment.

## 3. Queue workflow: "Tuple Call Queue" (one for every rep, never edited per rep)
How it works: when a rep queues a lead, Tuple Queue makes that rep the contact owner and adds the tag `call queue`. A Manual Call with no "Assign To" goes to the contact owner. When the lead leaves the queue without a booking, the owner is cleared again.
1. Automation > Workflows > Create from scratch. Name it "Tuple Call Queue".
2. One trigger: Contact Tag > Tag Added > tag is `call queue`.
3. One action: Manual Action (Call). Leave Assign To EMPTY (it then goes to the contact owner).
4. Settings (gear): turn ON "Allow re-entry". Save and Publish.
6. Copy the workflow ID from the browser address bar (the long id after /workflow/). That's QUEUE_WORKFLOW_ID.

## 4. Outcome workflow: "Tuple Call Outcomes"
1. New workflow. Trigger: Call Status (or Call Details), filter Custom Disposition is any of the seven.
2. Action: If/Else on Custom Disposition, one branch per outcome.
3. In each branch: Webhook, method POST, URL `https://queue.tupletools.com/api/hook/outcome?key=YOUR_HOOK_KEY`.
   Custom Data: `contact_id` = `{{contact.id}}`, `outcome` = the branch's outcome name (for example `No Answer`).
4. In the Do Not Call branch, also add Enable DND (all channels).
5. Publish.

## 5. Booked: set the owner
"Tuple Team Booked": Trigger Customer Booked Appointment, calendar group "Tuple Team". Action Assign To User = Appointment > Assigned User > ID. Turn OFF "Only apply to unassigned contacts", so a queued lead that books on another rep's calendar goes to the rep it booked with. Tuple Queue never clears an owner on a lead with a booked appointment.

## New rep (no workflow changes)
1. Add them as a user in GHL.
2. They sign up at queue.tupletools.com with the team code, using the same email as their GHL user.
3. Add their calendar to the "Tuple Team" calendar group so bookings make them owner.
If their GHL email is different, link them in Tuple Queue > Account (pick their GHL user).

## 6. Rep permissions
Settings > My Staff > each rep > Roles & Permissions: turn OFF "Only assigned data", so reps can dial leads that aren't theirs yet.

## 7. Cloudflare
1. Workers & Pages > Create > Import a repository > rjcomstock1830/tuple-queue. Deploy command stays `npx wrangler deploy`.
2. Worker > Settings > Domains & Routes > Add Custom Domain: `queue.tupletools.com`.
3. Settings > Variables and Secrets, type Secret:
   SESSION_SECRET, OWNER_EMAIL, OWNER_NAME, TEAM_CODE, RESEND_API_KEY, GHL_TOKEN, GHL_LOCATION_ID, HOOK_KEY, QUEUE_WORKFLOW_ID
4. Open https://queue.tupletools.com/api/health. Every line should say true.
5. Sign in as the owner (Forgot password with OWNER_EMAIL), click Team, and check the Setup check is all green.

## 8. Test with 10 leads
Build a 10-lead queue for yourself, open Conversations > Manual Actions, and confirm:
- the 10 calls are there, best Lead Score first
- logging "No Answer" removes the lead and Tuple Queue shows 1 call today
- Release my queue clears the rest out of Manual Actions
