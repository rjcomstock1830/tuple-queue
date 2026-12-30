// End-to-end test: real Worker in wrangler dev against a fake GHL. Run: npm test
import { spawn } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { start, log, contacts, appts } from "./fake-ghl.mjs";
import { outcomeOf } from "../src/outcomes.js";
import { rules } from "../src/rules.js";
import { readFileSync } from "node:fs";

const FAKE = 8788;
let PORT = 8790;
let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runWorker(holdHours, fn, extra = []) {
  PORT++;
  rmSync(".wrangler/state", { recursive: true, force: true });
  writeFileSync(".dev.vars", [
    `SESSION_SECRET=test-secret-123456`, `OWNER_EMAIL=owner@test.com`, `OWNER_NAME=Rog`, `TEAM_CODE=hog`, `RESEND_API_KEY=re_test`,
    `RESEND_URL_OVERRIDE=http://127.0.0.1:${FAKE}/emails`, `GHL_TOKEN=t`, `GHL_LOCATION_ID=loc1`, `GHL_BASE_OVERRIDE=http://127.0.0.1:${FAKE}`,
    `HOOK_KEY=hookkey`, `QUEUE_WORKFLOW_ID=wf1`, `HOLD_HOURS=${holdHours}`, `OUTCOME_CLEANUP_MINUTES=0`, `REDIAL_MINUTES=0`, `HUB_SSO_SECRET=hub-secret`, ...extra].join("\n"));
  const w = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--test-scheduled", "--local"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let out = ""; w.stdout.on("data", d => out += d); w.stderr.on("data", d => out += d);
  for (let i = 0; i < 60 && !/Ready on/.test(out); i++) await sleep(500);
  try { await fn(); } finally { try { process.kill(-w.pid); } catch {} await sleep(500); if (fails) console.log(out.slice(-3000)); }
}

function client() {
  let cookie = "";
  return async (path, data, extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      method: data === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, ...extra },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const sc = res.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
}
async function build(c, opts) {
  const r = await c("/api/queue/build", opts);
  if (r.error) return r;
  if (r.released) for (let i = 0; i < 10; i++) { const x = await c("/api/queue/cleanup", {}); if (!x.ran) break; }
  const fresh = r.leads.filter(l => l.isNew).map(l => l.id);
  r.pushed = [];
  for (let i = 0; i < fresh.length; i += 5) r.pushed.push(...(await c("/api/queue/push", { ids: fresh.slice(i, i + 5) })).results);
  return r;
}

const owner = id => contacts.find(c => c.id === id)?.assignedTo;
const srv = await start(FAKE);
await runWorker(12, async () => {
  const a = client(), b = client(), o = client();
  let r = await a("/api/signup", { code: "hog", name: "Josh Richmond", email: "josh@test.com", password: "password1234" });
  ok(r.name === "Josh Richmond", "rep A signs up with team code");
  r = await b("/api/signup", { code: "nope", name: "Josh Smith", email: "js@test.com", password: "password1234" });
  ok(r.status === 400, "wrong team code refused");
  await b("/api/signup", { code: "hog", name: "Josh Smith", email: "js@test.com", password: "password1234" });
  // One sign-in from the Tuple Hub: a new rep gets an account with a queue tag; a bad ticket is refused.
  {
    const { makeHubTicket } = await import("../src/hubsso.js");
    const t = await makeHubTicket("hub-secret", { email: "nia@test.com", name: "Nia Roof", host: "127.0.0.1" });
    const res = await fetch(`http://127.0.0.1:${PORT}/sso?t=${encodeURIComponent(t)}&to=/`, { redirect: "manual" });
    const ck = (res.headers.get("set-cookie") || "").split(";")[0];
    const me = await (await fetch(`http://127.0.0.1:${PORT}/api/me`, { headers: { Cookie: ck } })).json();
    ok(res.status === 302 && res.headers.get("location") === "/" && me.email === "nia@test.com" && /frame-ancestors .*hub\.tupletools\.com/.test(res.headers.get("content-security-policy") || ""), "hub sign-in: ticket signs a new rep in, page may show in the hub");
    const bad = await fetch(`http://127.0.0.1:${PORT}/sso?t=nope`, { redirect: "manual" });
    ok(bad.status === 403, "hub sign-in: a bad ticket is refused");
    const page = await fetch(`http://127.0.0.1:${PORT}/`);
    ok(!page.headers.get("x-frame-options") && /hub\.tupletools\.com/.test(page.headers.get("content-security-policy") || ""), "hub sign-in: the app page may be framed by the hub only");
  }
  const meA = await a("/api/me"), meB = await b("/api/me");
  const raw = await fetch(`http://127.0.0.1:${PORT}/api/me`, { headers: { Cookie: (await (async () => { const r = await fetch(`http://127.0.0.1:${PORT}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "josh@test.com", password: "password1234" }) }); return r.headers.get("set-cookie").split(";")[0]; })()) } });
  ok(/Max-Age=2592000/.test(raw.headers.get("set-cookie") || ""), "opening the app renews the 30-day session");
  ok(meA.manualActionsUrl === "https://app.cheddarcrm.com/v2/location/loc1/conversations/manual_actions?type=workflow&workflow=&campaign=&assignee=u-josh", `Go to queue opens Manual Actions filtered to the rep only (${meA.manualActionsUrl})`);
  ok(/assignee=u-js$/.test(meB.manualActionsUrl), "each rep's Go to queue is filtered to their own GHL user");
  const shortLogin = await fetch(`http://127.0.0.1:${PORT}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "josh@test.com", password: "password1234", remember: false }) });
  const sc = shortLogin.headers.get("set-cookie") || "";
  const raw2 = await fetch(`http://127.0.0.1:${PORT}/api/me`, { headers: { Cookie: sc.split(";")[0] } });
  ok(!/Max-Age/.test(sc) && !/Max-Age/.test(raw2.headers.get("set-cookie") || ""), "unchecked: short session stays short when renewed");
  const drain = async c => { for (let i = 0; i < 120; i++) { const x = await c("/api/queue/cleanup", {}); if (!x.ran) break; } };

  const A = await build(a, { zone: "Eastern", size: 60, whales: "skip" });
  ok(A.found === 60, `A gets 60 Eastern leads (found ${A.found})`);
  const scores = A.leads.map(l => l.score);
  ok(scores.every((s, i) => i === 0 || (scores[i - 1] ?? -1) >= (s ?? -1)), "ranked by Lead Score, best first");
  const ids = new Set(A.leads.map(l => l.id));
  ok(!["et0", "et1", "et2", "et10", "et11", "et13", "et14"].some(x => ids.has(x)), "skips brands, no phone, do not call, 2000-review whale, owned");
  const tagOrder = log.tags.filter(t => t.tags[0] === "call queue").map(t => t.id);
  ok(tagOrder.join() === A.leads.filter(l => l.id !== "et50").map(l => l.id).join(), "one shared 'call queue' tag, sent in rank order");
  ok(A.leads.filter(l => l.id !== "et50").every(l => owner(l.id) === "u-josh"), "rep A (matched by email) owns every queued lead");
  ok(!ids.has("et50") || (A.pushed.some(p => p.id === "et50" && !p.ok) && !owner("et50")), "a failed send is reported and its owner rolled back");

  const B = await build(b, { zone: "Eastern", size: 60 });
  const overlap = B.leads.filter(l => ids.has(l.id) && l.id !== "et50");
  ok(B.found === 60 && overlap.length === 0, `B gets 60 different leads (overlap ${overlap.length})`);
  ok(B.poolTotal <= 600 - 59, `A's queued leads (owned by A) aren't even offered to B (pool ${B.poolTotal})`);

  // Adding more never erases (Rog 2026-12-17): A adds 20 more on top of the first 60.
  const A2 = await build(a, { zone: "Eastern", size: 20 });
  ok(A2.released === 0 && A2.found === 20 && A2.leads.every(l => !ids.has(l.id)), `adding 20 more keeps the first 60 and adds 20 different ones (released ${A2.released}, found ${A2.found})`);
  ok(A.leads.filter(l => l.id !== "et50").every(l => owner(l.id) === "u-josh") && A2.leads.every(l => owner(l.id) === "u-josh"), "all 80 are A's");
  ok((await a("/api/queue/status")).held >= 79, "A's status shows the whole queue");

  // Call outcomes
  // GHL disposition names in the Tuple sub-account
  ok(rules({}).callbackDays === 2, "Follow Up hold defaults to 2 days");
  ok(/CALLBACK_DAYS = "2"/.test(readFileSync("wrangler.toml", "utf8")), "wrangler.toml sets CALLBACK_DAYS to 2");
  for (const [name, want] of [["No Answer","no_answer"],["Voicemail","voicemail"],["Follow Up","callback"],["Requested Appointment","booked"],["Not Interested","not_interested"],["Incorrect Number","bad"],["Do Not Call","dnc"],["Email Collected","email"],["voicemail","voicemail"],["Gatekeeper","gatekeeper"],["Not a Fit","not_fit"],["Spoke to receptionist","gatekeeper"]]) ok(outcomeOf(name) === want, `disposition "${name}" maps to ${want}`);
  const target = B.leads[0].id;
  r = await a("/api/hook/outcome?key=wrong", { contact_id: target, customData: { outcome: "No Answer" } });
  ok(r.status === 403, "webhook with wrong key refused");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: target, customData: { outcome: "No Answer" } });
  ok(r.ok && r.outcome === "no_answer" && r.rep === "js@test.com", "no-answer outcome logged to the rep holding it");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: target, customData: { outcome: "No Answer" } });
  ok(r.duplicate, "a repeated webhook is ignored");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[1].id, disposition: "Requested Appointment" });
  ok(r.outcome === "booked", "booked outcome");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[2].id, customData: { "Phone Call Disposition": "Not Interested" } });
  ok(r.outcome === "not_interested", "disposition under any 'dispo' key is read");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[3].id, customData: { outcome: "Follow Up" } });
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[4].id, customData: { outcome: "Do Not Call" } });
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[5].id, customData: { outcome: "Incorrect Number" } });
  // Lead 6: rep logged Voicemail but actually booked on the calendar (appointment exists): owner must stay.
  appts[B.leads[6].id] = [{ startTime: new Date(Date.now() + 86400000).toISOString(), appointmentStatus: "confirmed" }];
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[6].id, customData: { outcome: "Voicemail" } });
  // Lead 7: booked on a DIFFERENT rep's calendar; GHL made Josh A the owner. Our cleanup must not clear it.
  contacts.find(c => c.id === B.leads[7].id).assignedTo = "u-josh";
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[7].id, customData: { outcome: "No Answer" } });
  // Lead 8: a gatekeeper picked up. B keeps it; it comes back to the dialer later (2 hours), not right away.
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[8].id, customData: { outcome: "Gatekeeper" } });
  // Lead 9: Not a Fit (a supply house): out for good, owner cleared.
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[9].id, customData: { outcome: "Not a Fit" } });
  const gk = B.leads[8].id, gkUntagsBefore = log.untags.filter(x => x.id === gk).length;
  await drain(b);
  ok(!owner(B.leads[9].id) && !contacts.find(c => c.id === B.leads[9].id).tags.includes("call queue"), "Not a Fit: out of the dialer, owner cleared");
  ok(owner(gk) === "u-js" && log.untags.filter(x => x.id === gk).length === gkUntagsBefore, "Gatekeeper: B keeps the lead, no instant redial (comes back after 2 hours)");
  const L = i => B.leads[i].id;
  ok(owner(L(0)) === "u-js" && contacts.find(c => c.id === L(0)).tags.includes("call queue"), "No Answer: no rest, lead stays B's and goes back in B's dialer");
  ok(owner(L(1)) === "u-js", "Booked: B stays owner");
  ok(!owner(L(2)), "Not Interested: owner cleared");
  ok(owner(L(3)) === "u-js" && !contacts.find(c => c.id === L(3)).tags.includes("call queue"), "Follow Up: out of dialer, B stays owner during the 2-day hold");
  ok(!owner(L(4)) && !owner(L(5)), "Do Not Call / Incorrect Number: owner cleared");
  ok(owner(L(6)) === "u-js" && !contacts.find(c => c.id === L(6)).tags.includes("call queue"), "has a booked appointment: owner kept and no redial even though rep logged Voicemail");
  ok(owner(L(7)) === "u-josh" && !contacts.find(c => c.id === L(7)).tags.includes("call queue"), "booked with another rep: their ownership is left alone, no redial");
  // Two more no-answers on lead 0: the 3rd dial sends it back to the pool, still with no rest.
  for (const o of ["Voicemail", "No Answer"]) { await a("/api/hook/outcome?key=hookkey", { contact_id: L(0), customData: { outcome: o } }); await drain(b); }
  ok(!owner(L(0)) && !contacts.find(c => c.id === L(0)).tags.includes("call queue"), "3rd no-answer: out of B's dialer and back to the pool");
  const relA = await build(a, { zone: "Eastern", size: 200 });
  const got = new Set(relA.leads.map(l => l.id));
  ok(![1, 2, 3, 4, 5, 6, 7].some(i => got.has(L(i))), "booked, not-interested, follow-up, DNC and bad-number leads stay out");
  ok(got.has(L(0)), "a no-answer lead is not rested: another rep can take it right away");
  const allIds = relA.leads.map(l => l.id);
  ok(new Set(allIds).size === allIds.length, "no duplicates in a queue");

  const st = await b("/api/queue/status");
  ok(st.today.calls === 12 && st.today.booked === 1, `B's stats today (${st.today.calls} calls, ${st.today.booked} booked)`);

  const C = await build(a, { zone: "Central", size: 50 });
  ok(C.found === 30 && C.asked === 50, `short list reported: found ${C.found} of ${C.asked}`);
  const W = await build(b, { zone: "Eastern", size: 10, whales: "only" });
  ok(W.found === 4 && W.leads.every(l => l.whale), `whales only (${W.found}: ${W.leads.map(l => l.name).join(", ")})`);
  const P = await build(b, { zone: "Eastern", size: 10, trade: "roofing" });
  ok(P.leads.every(l => /Roofing/.test(l.name)), "trade filter");
  const O = await build(b, { zone: "Eastern", size: 10, trade: "other", otherTrade: "roofers" });
  ok(O.found === 10 && O.leads.every(l => /Roofing/.test(l.name)), "Other: typed trade matches tag/name");
  r = await b("/api/queue/build", { zone: "Eastern", size: 10, trade: "other", otherTrade: " " });
  ok(r.status === 500 && /Type the trade/.test(r.error), "Other with nothing typed asks for a trade");

  r = await a("/api/queue/release", {});
  await drain(a);
  ok(r.released >= 100 && (await a("/api/queue/status")).held === 0, `release my queue (${r.released})`);
  ok(contacts.filter(c => c.stage === "st-ct").every(c => !c.assignedTo), "released leads have no owner");
  { // "Clear and start fresh" (Rog 2026-12-30): old queue released early, fresh list never pulls it back.
    const X = await build(a, { zone: "Eastern", size: 10 });
    const xs = new Set(X.leads.map(l => l.id));
    r = await a("/api/queue/release", { fresh: true }); await drain(a);
    ok(r.released === 10 && [...xs].every(id => !owner(id) && !contacts.find(c => c.id === id).tags.includes("call queue")), `start fresh: old queue released, owners cleared (${r.released})`);
    const Y = await build(a, { zone: "Eastern", size: 10 });
    ok(Y.found === 10 && Y.leads.every(l => !xs.has(l.id)) && (await a("/api/queue/status")).held === 10, "start fresh: new list has none of the cleared leads");
    const Z = await build(b, { zone: "Eastern", size: 400 });
    ok([...xs].every(id => Z.leads.some(l => l.id === id)), "start fresh: cleared leads are open to other reps");
    await a("/api/queue/release", {}); await drain(a); await b("/api/queue/release", {}); await drain(b);
  }
  // Pipeline leads (Rog 2026-12-17): any later stage, the rep's own + unowned, mix and match, owners kept.
  const stg = await b("/api/queue/stages");
  const ns = stg.stages.find(x => x.name === "No Show"), ag = stg.stages.find(x => x.name === "Agreement Sent");
  ok(ns && ag && !stg.stages.some(x => /Batch List|Closed Won/.test(x.name)), "pipeline stages listed (no Batch Lists, no Closed Won)");
  ok(ns.count === 5 && ag.count === 12, `stage counts are the rep's own + unowned (${ns.count}, ${ag.count})`);
  const heldBefore = (await b("/api/queue/status")).held;
  const N = await build(b, { stageId: ns.id, size: "all" });
  const nIds = N.leads.map(l => l.id).sort().join();
  ok(N.found === 4 && nIds === "ns0,ns1,ns2,ns5", `All No Shows: own + unowned, no DNC, not another rep's (${nIds})`);
  ok(["ns0", "ns1", "ns2", "ns5"].every(x => owner(x) === "u-js" && contacts.find(c => c.id === x).tags.includes("call queue")) && owner("ns3") === "u-josh", "No Shows in B's dialer; another rep's No Show untouched");
  const G = await build(b, { stageId: ag.id, size: 5 });
  ok(G.found === 5 && G.released === 0, "mix and match: 5 Agreement Sent added on top");
  const stB = await b("/api/queue/status");
  ok(stB.held === heldBefore + 9 && stB.pipeline === 9, `nothing erased: queue grew by 9 (${heldBefore} -> ${stB.held}, pipeline ${stB.pipeline})`);
  for (const o of ["No Answer", "Voicemail", "No Answer"]) { await b("/api/hook/outcome?key=hookkey", { contact_id: "ns2", customData: { outcome: o } }); await drain(b); }
  ok(owner("ns2") === "u-js" && !contacts.find(c => c.id === "ns2").tags.includes("call queue"), "pipeline lead after 3 no-answers: out of the dialer but still B's");
  await b("/api/queue/release", {}); await drain(b);
  ok(["ns0", "ns1", "ns5"].every(x => owner(x) === "u-js" && !contacts.find(c => c.id === x).tags.includes("call queue")), "release: pipeline leads leave the dialer and stay B's");
  // Drill into a stage and pick specific people (Rog 2026-12-18).
  let SL = await b(`/api/queue/stage-leads?stageId=${ag.id}`);
  ok(SL.leads.length === 12 && SL.leads.slice(0, 3).every(l => l.mine) && !SL.leads.some(l => l.queued), "stage list: everyone callable, rep's own first");
  const H = await build(b, { stageId: ag.id, ids: ["as7", "as9", "as9"] });
  ok(H.found === 2 && H.leads.map(l => l.id).sort().join() === "as7,as9" && H.handPicked, "hand-picked people: exactly those go in the queue");
  ok(owner("as7") === "u-js" && contacts.find(c => c.id === "as9").tags.includes("call queue"), "hand-picked leads land in the rep's dialer");
  SL = await b(`/api/queue/stage-leads?stageId=${ag.id}`);
  ok(SL.leads.filter(l => l.queued).map(l => l.id).sort().join() === "as7,as9", "stage list marks who's already in your queue");
  r = await b("/api/queue/build", { stageId: ag.id, ids: ["et5"] });
  ok(r.found === 0, "picking someone from another stage adds nobody");
  await b("/api/queue/release", {}); await drain(b);
  r = await b("/api/queue/build", { stageId: "nope", size: 5 });
  ok(r.status === 500 && /stage/.test(r.error), "unknown stage refused");

  // A rep whose email isn't a GHL user gets a clear message
  const z = client();
  await z("/api/signup", { code: "hog", name: "Zed New", email: "zed@test.com", password: "password1234" });
  r = await z("/api/queue/build", { zone: "Eastern", size: 10 });
  ok(r.status === 500 && /no GHL user/.test(r.error), "rep without a GHL user gets a clear message");
  ok((await a("/api/admin/stats")).status === 403, "reps can't see admin");

  // Owner tries to sign up first: gets a set-password email instead of an error (and isn't signed in)
  r = await o("/api/signup", { code: "hog", name: "Rog", email: "owner@test.com", password: "password1234" });
  ok(r.emailed && /reset=/.test(log.emails.at(-1)?.text || "") && (await o("/api/me")).status === 401, "owner sign-up sends a set-password link instead of 'already has an account'");
  // Owner signs in via emailed link
  await o("/api/forgot", { email: "owner@test.com" });
  const link = log.emails.at(-1)?.text.match(/reset=([0-9a-f]{64})/)?.[1];
  r = await o("/api/reset", { token: link, password: "ownerpass123" });
  ok(r.name === "Rog", "owner sets password from emailed link");
  const s = await o("/api/admin/stats");
  ok(s.reps.length >= 1 && s.pool.booked === 2, `owner team stats (booked ${s.pool.booked}: logged + found by appointment)`);
  const ck = await o("/api/admin/check");
  ok(ck.pipeline === "Sales Pipeline" && ck.scoreField && ck.stages.Pacific === "Batch List PT", "setup check finds pipeline, stages, Lead Score");
  // Rog 2026-12-22: nothing assigned to another rep ever lands in a rep's queue.
  const leak = contacts.find(c => c.id === "et599"); leak.assignedTo = "u-mac"; leak.leak = true; // search wrongly returns it
  const PQ = await b("/api/queue/build", { zone: "Eastern", size: 400 });
  ok(!PQ.leads.some(l => l.id === "et599"), "a lead another rep owns is never offered, even if GHL search returns it");
  const pickedIds = PQ.leads.filter(l => l.isNew).map(l => l.id);
  const late = contacts.find(c => c.id === pickedIds[0]); late.assignedTo = "u-mac"; // reassigned after the search, before the send
  const pr = await b("/api/queue/push", { ids: pickedIds.slice(0, 5) });
  ok(pr.results[0].taken && owner(late.id) === "u-mac" && !late.tags.includes("call queue"), "reassigned between search and send: skipped, other rep keeps it, not tagged");
  ok(pr.results.slice(1).every(x => x.ok), "the rest of the batch still goes in");
  const sent = pickedIds[1], victim = contacts.find(c => c.id === sent);
  victim.assignedTo = "u-mac"; // booked with another rep while sitting in B's queue
  const au = { dropped: 0 };
  for (let i = 0; i < 20 && !au.dropped; i++) au.dropped += (await o("/api/admin/owner-audit", { n: 40 })).dropped || 0;
  ok(au.dropped >= 1, `owner audit drops queued leads another rep now owns (${au.dropped})`);
  await drain(b);
  ok(owner(sent) === "u-mac" && !victim.tags.includes("call queue"), "dropped lead leaves B's dialer; the other rep stays owner");
  // Owner removes leads for good (supply houses): a held one leaves the rep's dialer and owner is cleared.
  const heldId = pickedIds[2], freeId = "et598";
  const statsBefore = (await b("/api/queue/status")).today.calls;
  const rm = await o("/api/admin/remove-leads", { ids: [heldId, freeId] });
  ok(rm.removed === 2 && rm.held >= 1, `owner remove-leads takes leads out (${rm.held} held by a rep)`);
  await drain(b);
  ok(!owner(heldId) && !contacts.find(c => c.id === heldId).tags.includes("call queue"), "removed lead leaves the rep's dialer, owner cleared");
  ok((await b("/api/queue/status")).today.calls === statsBefore, "removing leads doesn't count as calls");
  ok((await a("/api/admin/remove-leads", { ids: [freeId] })).status === 403, "reps can't remove leads");
  { const q = await a("/api/queue/build", { zone: "Eastern", size: 400 }); ok(!q.leads.some(l => l.id === heldId || l.id === freeId), "removed leads are never offered again"); await a("/api/queue/release", {}); await drain(a); }
  await b("/api/queue/release", {}); await drain(b);
  ok(owner("et599") === "u-mac" && owner(late.id) === "u-mac" && owner(sent) === "u-mac", "release never clears another rep's ownership");

  // On Hold for 70+ days and never booked: back to the pool.
  r = await o("/api/admin/onhold-sweep", { checks: 20 });
  ok(r.freed === 2 && r.kept === 1, `On Hold sweep frees 2, keeps 1 (freed ${r.freed}, kept ${r.kept})`);
  ok(!owner("oh0") && !owner("oh4"), "on hold 70+ days, never booked: owner cleared");
  ok(owner("oh1") === "u-js", "on hold 70+ days but booked once: stays with the rep");
  ok(owner("oh2") === "u-js", "on hold 30 days: stays with the rep");
  ok(!contacts.find(c => c.id === "oh4").tags.includes("call queue"), "freed lead leaves the dialer too");
  ok(log.notes.some(n => n.id === "oh0" && /Back in the pool/.test(n.body)), "freed lead gets a note");
  contacts.find(c => c.id === "oh1").assignedTo = "u-js";
  r = await o("/api/admin/onhold-sweep", { checks: 20 });
  ok(r.freed === 0 && log.notes.filter(n => n.id === "oh1").length === 0, "second pass: nothing new, booked lead never rechecked");
  const page = await fetch(`http://127.0.0.1:${PORT}/`); ok(page.status === 200, "page loads");
  const mf = await fetch(`http://127.0.0.1:${PORT}/manifest.webmanifest`); ok(mf.status === 200, "PWA manifest");
});

// Expiry: 2-second holds, then the cron job clears them.
await runWorker(0.0005, async () => {
  const a = client();
  await a("/api/signup", { code: "hog", name: "Mac Tapia", email: "mac@test.com", password: "password1234" });
  const A = await build(a, { zone: "Central", size: 10 });
  ok(A.found === 10, "short-hold queue built");
  await sleep(2500);
  // Another rep takes the expired leads before the cleanup job runs.
  const b = client();
  await b("/api/signup", { code: "hog", name: "Ort Kelley", email: "ort@test.com", password: "password1234" });
  const macIds = A.leads.map(l => l.id);
  ok(macIds.every(x => owner(x) === "u-mac"), "Mac owns his queued leads");
  for (let i = 0; i < 4; i++) { await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300); }
  ok(macIds.every(x => !owner(x)), "cron: expired leads lose Mac as owner and leave his dialer");
  const B = await build(b, { zone: "Central", size: 30 });
  ok(B.found === 30 && macIds.every(x => B.leads.some(l => l.id === x)), "Ort can take the expired leads");
  ok(macIds.every(x => owner(x) === "u-ort"), "and they're Ort's while queued");
  const fu = B.leads[0].id;
  await b("/api/hook/outcome?key=hookkey", { contact_id: fu, customData: { outcome: "Follow Up" } });
  await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300);
  ok(owner(fu) === "u-ort", "Follow Up: Ort stays owner during the hold");
  await sleep(2500);
  for (let i = 0; i < 8; i++) { await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300); }
  ok(contacts.filter(c => c.stage === "st-ct").every(c => !c.assignedTo), "after Ort's hold ends, all owners cleared");
  ok((await b("/api/queue/status")).held === 0, "status shows empty queue");
  ok(!owner(fu), "Follow Up hold ended: owner cleared, lead back in the pool");
  // Email Collected: the lead stays with the rep for the (shortened) 2-week sequence, then gets tagged and goes back.
  const E = await build(b, { zone: "Central", size: 10 });
  const em = E.leads[0].id, emBooked = E.leads[1].id;
  const tagsOf = id => contacts.find(c => c.id === id).tags;
  let r;
  for (const id of [em, emBooked]) {
    contacts.find(c => c.id === id).tags.push("email sequence"); // the GHL workflow adds this
    r = await b("/api/hook/outcome?key=hookkey", { contact_id: id, customData: { disposition: "Email Collected" } });
  }
  ok(r.outcome === "email", "Email Collected disposition logged");
  // A rep's own lead that was never in a queue.
  const own = contacts.find(c => c.stage === "st-ct" && !c.assignedTo && !E.leads.some(l => l.id === c.id)); own.assignedTo = "u-js";
  await b("/api/hook/outcome?key=hookkey", { contact_id: own.id, customData: { disposition: "Email Collected" } });
  for (let i = 0; i < 3; i++) { await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300); }
  ok(owner(em) === "u-ort" && !tagsOf(em).includes("call queue"), "Email Collected: out of the dialer, rep stays owner");
  await b("/api/hook/outcome?key=hookkey", { contact_id: em, customData: { outcome: "No Answer" } });
  await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300);
  ok(owner(em) === "u-ort", "another call result during the sequence keeps the rep as owner");
  r = await b("/api/queue/release", {});
  const mac = client(); await mac("/api/login", { email: "mac@test.com", password: "password1234" });
  const M = await build(mac, { zone: "Central", size: 30 });
  ok(!M.leads.some(l => [em, emBooked, own.id].includes(l.id)), "leads in an email sequence stay out of other reps' queues");
  await mac("/api/queue/release", {});
  appts[emBooked] = [{ startTime: new Date(Date.now() + 86400000).toISOString(), appointmentStatus: "confirmed" }];
  await sleep(2800);
  for (let i = 0; i < 8; i++) { await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/2+*+*+*+*`); await sleep(300); }
  ok(!owner(em) && tagsOf(em).includes("email sequence done") && !tagsOf(em).includes("email sequence"), "sequence ended: tagged done, owner cleared, back in the pool");
  ok(log.notes.some(n => n.id === em && /already got the full email sequence/.test(n.body)), "a note on the contact tells future reps");
  ok(!owner(own.id) && tagsOf(own.id).includes("email sequence done"), "rep's own lead: same handoff after the sequence");
  ok(owner(emBooked) === "u-ort" && !tagsOf(emBooked).includes("email sequence done"), "booked during the sequence: owner kept, not marked done");
  const M2 = await build(mac, { zone: "Central", size: 30 });
  ok(M2.leads.find(l => l.id === own.id)?.emailed === true, "queue shows 'Emailed before' on that lead");
  r = await mac("/api/hook/outcome?key=hookkey", { contact_id: em, customData: { disposition: "Email Collected" } });
  ok(r.alreadyEmailed === true, "collecting the email again doesn't start a second sequence (treated as Follow Up)");
  await mac("/api/queue/release", {});
  r = await mac("/api/queue/build", { zone: "Eastern", size: 7 });
  ok(r.found === 7, `any number of new leads works, like 7 (got ${r.found})`);
  r = await mac("/api/queue/build", { zone: "Eastern", size: 401 });
  ok(/1 to 400/.test(r.error || ""), "new leads cap at 400");
  r = await mac("/api/queue/build", { zone: "Eastern", size: 400 });
  ok(!r.error && r.found >= 300, `400 new leads in one build (got ${r.found})`);
  await mac("/api/queue/release", {});
  for (let i = 0; i < 120; i++) { const x = await mac("/api/queue/cleanup", {}); if (!x.ran) break; }
  // Two reps build at the same moment
  const c1 = client(), c2 = client();
  await c1("/api/signup", { code: "hog", name: "Josh Richmond", email: "josh@test.com", password: "password1234" });
  await c2("/api/signup", { code: "hog", name: "Josh Smith", email: "js@test.com", password: "password1234" });
  const [X, Y] = await Promise.all([build(c1, { zone: "Eastern", size: 100 }), build(c2, { zone: "Eastern", size: 100 })]);
  const xs = new Set(X.leads.map(l => l.id));
  ok(X.found === 100 && Y.found === 100 && !Y.leads.some(l => xs.has(l.id)), "two reps building at once never share a lead");
}, ["CALLBACK_DAYS=0.00003", "EMAIL_HOLD_DAYS=0.00004"]);
srv.close();
rmSync(".dev.vars", { force: true });
console.log(fails ? `\n${fails} FAILED` : "\nAll passed");
process.exit(fails ? 1 : 0);
