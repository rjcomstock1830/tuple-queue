// End-to-end test: real Worker in wrangler dev against a fake GHL. Run: npm test
import { spawn } from "node:child_process";
import { writeFileSync, rmSync } from "node:fs";
import { start, log } from "./fake-ghl.mjs";
import { outcomeOf } from "../src/outcomes.js";
import { rules } from "../src/rules.js";
import { readFileSync } from "node:fs";

const FAKE = 8788;
let PORT = 8790;
let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function runWorker(holdHours, fn) {
  PORT++;
  rmSync(".wrangler/state", { recursive: true, force: true });
  writeFileSync(".dev.vars", [
    `SESSION_SECRET=test-secret-123456`, `OWNER_EMAIL=owner@test.com`, `OWNER_NAME=Rog`, `TEAM_CODE=hog`, `RESEND_API_KEY=re_test`,
    `RESEND_URL_OVERRIDE=http://127.0.0.1:${FAKE}/emails`, `GHL_TOKEN=t`, `GHL_LOCATION_ID=loc1`, `GHL_BASE_OVERRIDE=http://127.0.0.1:${FAKE}`,
    `HOOK_KEY=hookkey`, `QUEUE_WORKFLOW_ID=wf1`, `HOLD_HOURS=${holdHours}`].join("\n"));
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
  for (let i = 0; i < fresh.length; i += 12) r.pushed.push(...(await c("/api/queue/push", { ids: fresh.slice(i, i + 12) })).results);
  return r;
}

const srv = await start(FAKE);
await runWorker(12, async () => {
  const a = client(), b = client(), o = client();
  let r = await a("/api/signup", { code: "hog", name: "Josh Richmond", email: "josh@test.com", password: "password1234" });
  ok(r.name === "Josh Richmond", "rep A signs up with team code");
  r = await b("/api/signup", { code: "nope", name: "Josh Smith", email: "js@test.com", password: "password1234" });
  ok(r.status === 400, "wrong team code refused");
  await b("/api/signup", { code: "hog", name: "Josh Smith", email: "js@test.com", password: "password1234" });
  const meA = await a("/api/me"), meB = await b("/api/me");
  const raw = await fetch(`http://127.0.0.1:${PORT}/api/me`, { headers: { Cookie: (await (async () => { const r = await fetch(`http://127.0.0.1:${PORT}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "josh@test.com", password: "password1234" }) }); return r.headers.get("set-cookie").split(";")[0]; })()) } });
  ok(/Max-Age=2592000/.test(raw.headers.get("set-cookie") || ""), "opening the app renews the 30-day session");
  const shortLogin = await fetch(`http://127.0.0.1:${PORT}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "josh@test.com", password: "password1234", remember: false }) });
  const sc = shortLogin.headers.get("set-cookie") || "";
  const raw2 = await fetch(`http://127.0.0.1:${PORT}/api/me`, { headers: { Cookie: sc.split(";")[0] } });
  ok(!/Max-Age/.test(sc) && !/Max-Age/.test(raw2.headers.get("set-cookie") || ""), "unchecked: short session stays short when renewed");
  ok(meA.tag === "queue josh" && meB.tag === "queue josh s", `unique queue tags (${meA.tag}, ${meB.tag})`);

  const A = await build(a, { zone: "Eastern", size: 60, whales: "skip" });
  ok(A.found === 60, `A gets 60 Eastern leads (found ${A.found})`);
  const scores = A.leads.map(l => l.score);
  ok(scores.every((s, i) => i === 0 || (scores[i - 1] ?? -1) >= (s ?? -1)), "ranked by Lead Score, best first");
  const ids = new Set(A.leads.map(l => l.id));
  ok(!["et0", "et1", "et2", "et10", "et11", "et13", "et14"].some(x => ids.has(x)), "skips brands, no phone, do not call, 2000-review whale, owned");
  const tagOrder = log.tags.filter(t => t.tags[0] === "queue josh").map(t => t.id);
  ok(tagOrder.join() === A.leads.filter(l => l.id !== "et50").map(l => l.id).join(), "GHL tags sent in rank order");
  ok(A.pushed.some(p => p.id === "et50" && !p.ok) || !ids.has("et50"), "failed tag reported");

  const B = await build(b, { zone: "Eastern", size: 60 });
  const overlap = B.leads.filter(l => ids.has(l.id) && l.id !== "et50");
  ok(B.found === 60 && overlap.length === 0, `B gets 60 different leads (overlap ${overlap.length})`);
  ok(B.blocked.held >= 59, `B's build saw A's holds (${B.blocked.held})`);

  // A shrinks the queue: 40 released, cleared from the dialer.
  const before = log.untags.length;
  const A2 = await build(a, { zone: "Eastern", size: 20 });
  ok(A2.released === 40 || A2.released === 39, `A's smaller queue released ${A2.released}`);
  ok(A2.leads.every(l => !l.isNew || l.id === "et50") , "kept leads aren't re-tagged");
  ok(log.untags.length - before >= 39 && log.workflow.length >= 39, `released leads untagged + removed from workflow (${log.untags.length - before})`);

  // Call outcomes
  // GHL disposition names in the Tuple sub-account
  ok(rules({}).callbackDays === 2, "Follow Up hold defaults to 2 days");
  ok(/CALLBACK_DAYS = "2"/.test(readFileSync("wrangler.toml", "utf8")), "wrangler.toml sets CALLBACK_DAYS to 2");
  for (const [name, want] of [["No Answer","no_answer"],["Voicemail","voicemail"],["Follow Up","callback"],["Requested Appointment","booked"],["Not Interested","not_interested"],["Incorrect Number","bad"],["Do Not Call","dnc"]]) ok(outcomeOf(name) === want, `disposition "${name}" maps to ${want}`);
  const target = B.leads[0].id;
  r = await a("/api/hook/outcome?key=wrong", { contact_id: target, customData: { outcome: "No Answer" } });
  ok(r.status === 403, "webhook with wrong key refused");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: target, customData: { outcome: "No Answer" } });
  ok(r.ok && r.outcome === "no_answer" && r.rep === "js@test.com", "no-answer outcome logged to the rep holding it");
  ok(log.untags.some(u => u.id === target && u.tags[0] === "queue josh s"), "called lead leaves B's dialer");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[1].id, disposition: "Booked Appointment" });
  ok(r.outcome === "booked", "booked outcome");
  r = await a("/api/hook/outcome?key=hookkey", { contact_id: B.leads[2].id, customData: { outcome: "Not Interested" } });
  const relA = await build(a, { zone: "Eastern", size: 200 });
  const got = new Set(relA.leads.map(l => l.id));
  ok(![target, B.leads[1].id, B.leads[2].id].some(x => got.has(x)), "resting, booked and not-interested leads stay out");

  const st = await b("/api/queue/status");
  ok(st.today.calls === 3 && st.today.booked === 1, `B's stats today (${st.today.calls} calls, ${st.today.booked} booked)`);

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
  for (let i = 0; i < 10; i++) { const x = await a("/api/queue/cleanup", {}); if (!x.ran) break; }
  ok(r.released === 30 && (await a("/api/queue/status")).held === 0, `release my queue (${r.released})`);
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
  ok(s.reps.length >= 1 && s.pool.booked === 1, "owner team stats");
  const ck = await o("/api/admin/check");
  ok(ck.pipeline === "Sales Pipeline" && ck.scoreField && ck.stages.Pacific === "Batch List PT", "setup check finds pipeline, stages, Lead Score");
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
  const u0 = log.untags.length, t0 = log.tags.length;
  const B = await build(b, { zone: "Central", size: 10 });
  const macOff = log.untags.slice(u0).filter(u => u.tags[0] === "queue mac").length;
  const ortOn = log.tags.slice(t0).filter(u => u.tags[0] === "queue ort").length;
  ok(B.found === 10 && macOff === 10 && ortOn === 10, `expired leads move from Mac's dialer to Ort's (${macOff} off, ${ortOn} on)`);
  await sleep(2500);
  const before = log.untags.length;
  await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/10+*+*+*+*`);
  await sleep(800);
  ok(log.untags.length - before === 10, `cron returned expired leads to the pool (${log.untags.length - before})`);
  ok((await b("/api/queue/status")).held === 0, "status shows empty queue");
});
srv.close();
rmSync(".dev.vars", { force: true });
console.log(fails ? `\n${fails} FAILED` : "\nAll passed");
process.exit(fails ? 1 : 0);
