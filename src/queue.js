// Who is holding which lead, call outcomes, rest periods and per-rep stats.
// One Durable Object holds it all, so two reps building at the same moment can never
// grab the same lead: each build runs start to finish before the next one starts.
import { DurableObject } from "cloudflare:workers";

const DAY = 86400000, HOUR = 3600000;

export function rules(env) {
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
  return {
    holdHours: n(env.HOLD_HOURS, 12),
    noAnswerDays: n(env.NO_ANSWER_DAYS, 3),
    maxTries: n(env.MAX_TRIES, 5),
    triesRestDays: n(env.TRIES_REST_DAYS, 30),
    notInterestedDays: n(env.NOT_INTERESTED_DAYS, 90),
    callbackDays: n(env.CALLBACK_DAYS, 7),
  };
}

// Maps whatever GHL sends (disposition name, call status) to one of our outcomes.
export function outcomeOf(raw) {
  const s = String(raw || "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (/book|appointment|appt|meeting set|set meeting/.test(s)) return "booked";
  if (/do not call|dont call|don t call|dnc|remove me|stop calling|opt ?out/.test(s)) return "dnc";
  if (/wrong number|bad number|disconnected|not in service|invalid/.test(s)) return "bad";
  if (/not interested|no interest|hung up|uninterested/.test(s)) return "not_interested";
  if (/call ?back|callback|follow ?up|try later|call later/.test(s)) return "callback";
  if (/voice ?mail|^vm$|left message|left vm/.test(s)) return "voicemail";
  if (/no answer|unanswered|not answered|busy|missed|failed|ring/.test(s)) return "no_answer";
  if (/connected|answered|talked|spoke|conversation|completed/.test(s)) return "connected";
  return "no_answer";
}

export const OUTCOME_LABELS = {
  booked: "Booked", dnc: "Do not call", bad: "Bad number", not_interested: "Not interested",
  callback: "Callback", voicemail: "Voicemail", no_answer: "No answer", connected: "Talked, no result",
};

const today = (t = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date(t));

export class QueueState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.leads = new Map();   // contactId -> state
    this.jobs = new Map();    // contactId -> { tag, at }  (tag to remove in GHL)
    ctx.blockConcurrencyWhile(async () => {
      for (const [k, v] of await ctx.storage.list({ prefix: "l:" })) this.leads.set(k.slice(2), v);
      for (const [k, v] of await ctx.storage.list({ prefix: "j:" })) this.jobs.set(k.slice(2), v);
    });
  }

  _save(id) {
    const s = this.leads.get(id);
    if (s) this.ctx.storage.put("l:" + id, s); else this.ctx.storage.delete("l:" + id);
  }
  _job(id, tag) {
    if (tag) { this.jobs.set(id, { tag, at: Date.now() }); this.ctx.storage.put("j:" + id, { tag, at: Date.now() }); }
  }
  _unjob(id) { this.jobs.delete(id); this.ctx.storage.delete("j:" + id); }

  // Why a lead can't go in this rep's queue right now (null = free).
  _blocked(id, email, now) {
    const s = this.leads.get(id);
    if (!s) return null;
    if (s.done) return s.done;
    if (s.restUntil && s.restUntil > now) return "resting";
    if (s.hold && s.hold.until > now) {
      if (s.hold.kind === "callback") return "callback";
      if (s.hold.rep !== email) return "held";
    }
    return null;
  }

  // Builds a rep's queue from candidates already sorted best first.
  // Old leads of theirs that didn't make the new list are released.
  async claim(rep, candidateIds, n, cfg) {
    const now = Date.now();
    const picked = [], counts = { held: 0, resting: 0, callback: 0, booked: 0, dnc: 0, bad: 0 };
    for (const id of candidateIds) {
      const why = this._blocked(id, rep.email, now);
      if (why) { counts[why] = (counts[why] || 0) + 1; continue; }
      if (picked.length < n) picked.push(id);
    }
    const pickedSet = new Set(picked);
    // This rep's current queue (unexpired queue holds).
    const mine = [];
    for (const [id, s] of this.leads) if (s.hold?.kind === "queue" && s.hold.rep === rep.email && s.hold.until > now) mine.push(id);
    let released = 0;
    for (const id of mine) {
      if (pickedSet.has(id)) continue;
      const s = this.leads.get(id);
      s.hold = null; this._save(id); this._job(id, rep.tag); released++;
    }
    const fresh = [];
    picked.forEach((id, i) => {
      const s = this.leads.get(id) || { tries: 0 };
      const already = s.hold?.kind === "queue" && s.hold.rep === rep.email && s.hold.until > now;
      // A lead still waiting on a tag removal for this same rep keeps its tag: nothing to re-add.
      let pendingSameTag = this.jobs.get(id)?.tag === rep.tag;
      if (pendingSameTag) this._unjob(id);
      // An expired hold the cleanup job hasn't reached yet: the old tag is still on the lead.
      const prev = s.hold;
      if (prev?.kind === "queue" && prev.until <= now) {
        if (prev.tag === rep.tag) pendingSameTag = true; else this._job(id, prev.tag);
      }
      s.hold = { kind: "queue", rep: rep.email, name: rep.name, tag: rep.tag, at: now, until: now + cfg.holdHours * HOUR, rank: i + 1 };
      this.leads.set(id, s); this._save(id);
      if (!already && !pendingSameTag) fresh.push(id);
    });
    await this.ctx.storage.put("rep:" + rep.email, { zone: rep.zone, builtAt: now, size: picked.length, until: now + cfg.holdHours * HOUR });
    return { picked, fresh, released, counts };
  }

  // Undo for leads that couldn't be tagged in GHL, so they go straight back to the pool.
  async unclaim(email, ids) {
    for (const id of ids) {
      const s = this.leads.get(id);
      if (s?.hold?.rep === email && s.hold.kind === "queue") { s.hold = null; this._save(id); }
    }
  }

  // Rep empties their queue now.
  async releaseRep(email) {
    const now = Date.now();
    let n = 0;
    for (const [id, s] of this.leads) {
      if (s.hold?.kind === "queue" && s.hold.rep === email && s.hold.until > now) {
        this._job(id, s.hold.tag); s.hold = null; this._save(id); n++;
      }
    }
    await this.ctx.storage.delete("rep:" + email);
    return n;
  }

  // A call outcome from GHL. Returns the tag to remove (if any) and what happened.
  async outcome(id, outcome, cfg, meta = {}) {
    const now = Date.now();
    const s = this.leads.get(id) || { tries: 0 };
    const holder = s.hold?.rep || meta.repEmail || null;
    const holderName = s.hold?.name || meta.repName || null;
    const tag = s.hold?.tag || meta.tag || null;
    s.last = { outcome, at: now, rep: holder, name: holderName };
    s.hold = null;
    switch (outcome) {
      case "booked": s.done = "booked"; break;
      case "dnc": s.done = "dnc"; break;
      case "bad": s.done = "bad"; break;
      case "not_interested": s.restUntil = now + cfg.notInterestedDays * DAY; s.tries = 0; break;
      case "callback":
        s.hold = { kind: "callback", rep: holder, name: holderName, at: now, until: now + cfg.callbackDays * DAY };
        break;
      default: // no answer, voicemail, talked with no result
        s.tries = (s.tries || 0) + 1;
        if (s.tries >= cfg.maxTries) { s.restUntil = now + cfg.triesRestDays * DAY; s.tries = 0; }
        else s.restUntil = now + cfg.noAnswerDays * DAY;
    }
    this.leads.set(id, s); this._save(id);
    if (tag) this._job(id, tag);
    // Per-rep daily stats.
    const key = `stat:${today(now)}:${holder || "unknown"}`;
    const st = (await this.ctx.storage.get(key)) || { name: holderName, calls: 0 };
    st.calls++; st[outcome] = (st[outcome] || 0) + 1; if (holderName) st.name = holderName;
    await this.ctx.storage.put(key, st);
    return { tag, rep: holder, state: s };
  }

  // Owner reset for one lead (for example a booking that fell through).
  async resetLead(id) { this.leads.delete(id); this._save(id); }

  // Expired queue holds go back to the pool; their tags join the removal list.
  async expire() {
    const now = Date.now();
    let n = 0;
    for (const [id, s] of this.leads) {
      if (s.hold && s.hold.until <= now) {
        if (s.hold.kind === "queue") { this._job(id, s.hold.tag); n++; }
        s.hold = null; this._save(id);
      }
    }
    return n;
  }

  // Tag removals waiting to run in GHL. Optionally only one rep's.
  async pendingJobs(limit, tag = null) {
    const out = [];
    for (const [id, j] of this.jobs) { if (!tag || j.tag === tag) out.push({ id, tag: j.tag }); if (out.length >= limit) break; }
    return out;
  }
  async jobsDone(list) {
    for (const { id, tag } of list) if (this.jobs.get(id)?.tag === tag) this._unjob(id);
  }
  async jobCount() { return this.jobs.size; }
  // Pending removals of OTHER reps' tags on these leads (must run before the new rep's tag goes on).
  async jobsFor(ids, tag) {
    return ids.filter(id => this.jobs.has(id) && this.jobs.get(id).tag !== tag).map(id => ({ id, tag: this.jobs.get(id).tag }));
  }

  // A rep's current queue and today's numbers.
  async repStatus(email) {
    const now = Date.now();
    const held = [];
    for (const [id, s] of this.leads) if (s.hold?.kind === "queue" && s.hold.rep === email && s.hold.until > now) held.push({ id, rank: s.hold.rank, until: s.hold.until });
    held.sort((a, b) => a.rank - b.rank);
    const callbacks = [...this.leads.values()].filter(s => s.hold?.kind === "callback" && s.hold.rep === email && s.hold.until > now).length;
    const meta = (await this.ctx.storage.get("rep:" + email)) || null;
    const stats = (await this.ctx.storage.get(`stat:${today(now)}:${email}`)) || { calls: 0 };
    return { held: held.length, until: held.length ? Math.max(...held.map(h => h.until)) : null, zone: meta?.zone || null, builtAt: meta?.builtAt || null, callbacks, today: stats };
  }

  // Owner view: today's (or a given day's) numbers for every rep, plus pool health.
  async teamStats(day) {
    const d = day || today();
    const rows = [];
    for (const [k, v] of await this.ctx.storage.list({ prefix: `stat:${d}:` })) rows.push({ email: k.split(":").slice(2).join(":"), ...v });
    const now = Date.now();
    let held = 0, resting = 0, callbacks = 0, booked = 0, dnc = 0;
    for (const s of this.leads.values()) {
      if (s.done === "booked") booked++;
      else if (s.done) dnc++;
      else if (s.hold?.kind === "queue" && s.hold.until > now) held++;
      else if (s.hold?.kind === "callback" && s.hold.until > now) callbacks++;
      else if (s.restUntil > now) resting++;
    }
    return { day: d, reps: rows, pool: { held, resting, callbacks, booked, removed: dnc, tracked: this.leads.size, tagRemovalsWaiting: this.jobs.size } };
  }
}

const stub = env => env.QUEUE.get(env.QUEUE.idFromName("queue"));
export const queueStore = stub;
