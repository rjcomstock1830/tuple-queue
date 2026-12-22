// GoHighLevel API v2 calls, with a sub-account Private Integration token.
// Scopes needed: contacts.readonly, contacts.write, opportunities.readonly, locations/customFields.readonly.
const BASE = "https://services.leadconnectorhq.com";
export const ZONES = ["Eastern", "Central", "Mountain", "Pacific"];

export async function ghl(env, path, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch((env.GHL_BASE_OVERRIDE || BASE) + path, {
      ...opts,
      headers: {
        Authorization: `Bearer ${env.GHL_TOKEN}`,
        Version: "2021-07-28",
        Accept: "application/json",
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    // GHL allows 100 calls per 10 seconds. Back off once and retry on a rate limit.
    if ((res.status === 429 || res.status >= 502) && attempt < 3) { await new Promise(r => setTimeout(r, 1200 * (attempt + 1) + Math.random() * 800)); continue; }
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }
}

const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export function stageNames(env) {
  return {
    Eastern: env.STAGE_EASTERN || "Batch List ET",
    Central: env.STAGE_CENTRAL || "Batch List CT",
    Mountain: env.STAGE_MOUNTAIN || "Batch List MT",
    Pacific: env.STAGE_PACIFIC || "Batch List PT",
  };
}

// Finds the pipeline holding the 4 time-zone stages, and the custom field ids. Cached for 10 minutes.
let SETUP = null, SETUP_AT = 0;
export async function loadSetup(env, fresh = false) {
  if (!fresh && SETUP && Date.now() - SETUP_AT < 600000) return SETUP;
  if (!env.GHL_TOKEN || !env.GHL_LOCATION_ID) throw new Error("The GHL token or location ID isn't set yet.");
  const loc = encodeURIComponent(env.GHL_LOCATION_ID);
  const [pipes, fields] = await Promise.all([
    ghl(env, `/opportunities/pipelines?locationId=${loc}`),
    ghl(env, `/locations/${loc}/customFields?model=contact`),
  ]);
  if (!pipes.ok) throw new Error(`GHL pipelines: ${pipes.data?.message || pipes.status}`);
  const names = stageNames(env);
  const all = pipes.data.pipelines || [];
  const wanted = norm(env.GHL_PIPELINE_NAME);
  const hasAll = p => ZONES.every(z => (p.stages || []).some(s => norm(s.name) === norm(names[z])));
  const pipeline = (wanted && all.find(p => norm(p.name) === wanted)) || all.find(hasAll) || null;
  const stages = {};
  for (const z of ZONES) {
    const s = pipeline && (pipeline.stages || []).find(x => norm(x.name) === norm(names[z]));
    stages[z] = s ? { id: s.id, name: s.name } : null;
  }
  const cfs = fields.ok ? (fields.data.customFields || []) : [];
  const field = label => cfs.find(x => norm(x.name) === norm(label))?.id || null;
  // Every other stage of the same pipeline, in board order: "pipeline leads" reps can queue
  // (booked calls, no shows, agreements out...). Batch List and Closed Won stay out.
  const batchIds = new Set(Object.values(stages).filter(Boolean).map(s => s.id));
  const skip = String(env.PIPELINE_SKIP_STAGES || "closed won").toLowerCase().split(",").map(norm).filter(Boolean);
  const followStages = pipeline ? (pipeline.stages || []).filter(s => !batchIds.has(s.id) && !skip.includes(norm(s.name))).map(s => ({ id: s.id, name: s.name })) : [];
  const holdNames = String(env.ON_HOLD_STAGES || "on hold").split(",").map(norm).filter(Boolean);
  const holdStages = pipeline ? (pipeline.stages || []).filter(s => holdNames.includes(norm(s.name))).map(s => ({ id: s.id, name: s.name })) : [];
  SETUP = {
    holdStages,
    pipeline: pipeline ? { id: pipeline.id, name: pipeline.name } : null,
    stages, followStages,
    fields: {
      score: field(env.SCORE_FIELD || "Lead Score"),
      grade: field("Lead Letter Grade") || field("Lead Grade"),
      reviews: field("Review Count"),
      rating: field("Google Rating"),
    },
  };
  SETUP_AT = Date.now();
  return SETUP;
}

function fieldValue(contact, id) {
  if (!id) return null;
  const f = (contact.customFields || []).find(x => x.id === id);
  return f ? (f.value ?? f.field_value ?? null) : null;
}

// Every open, unowned lead sitting in one time zone's Batch List stage.
// Pages of 500 with searchAfter. Stops at maxPages to stay inside Cloudflare's per-request limit.
export async function fetchPool(env, setup, zone, maxPages = 20, ownerId = null, stageOverride = null) {
  const stage = stageOverride || setup.stages[zone];
  if (!setup.pipeline || !stage) throw new Error(`Can't find the "${stageNames(env)[zone]}" stage in GHL.`);
  const out = [];
  let searchAfter = null, pages = 0, total = null, otherOwner = 0;
  const seen = new Set();
  while (pages < maxPages) {
    const body = {
      locationId: env.GHL_LOCATION_ID,
      pageLimit: 500,
      filters: [
        // Unowned leads, plus this rep's own queued leads (so rebuilding keeps the best of them).
        ownerId ? { group: "OR", filters: [{ field: "assignedTo", operator: "not_exists" }, { field: "assignedTo", operator: "eq", value: ownerId }] }
          : { field: "assignedTo", operator: "not_exists" },
        { field: "opportunities", operator: "nested", value: [
          { field: "pipelineId", operator: "eq", value: setup.pipeline.id },
          { field: "pipelineStageId", operator: "eq", value: stage.id },
          { field: "status", operator: "eq", value: "open" },
        ] },
      ],
      sort: [{ field: "dateAdded", direction: "asc" }],
      ...(searchAfter ? { searchAfter } : { page: 1 }),
    };
    const r = await ghl(env, "/contacts/search", { method: "POST", body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`GHL search: ${r.data?.message || r.status}`);
    pages++;
    const list = r.data.contacts || [];
    if (total == null) total = r.data.total ?? null;
    for (const c of list) {
      if (seen.has(c.id)) continue; // GHL can repeat a contact across pages
      seen.add(c.id);
      // Belt and braces: never offer a lead another rep owns, whatever the search filter returned.
      if (c.assignedTo && c.assignedTo !== ownerId) { otherOwner++; continue; }
      out.push(slim(c, setup.fields));
    }
    if (list.length < 500) break;
    searchAfter = list[list.length - 1].searchAfter;
    if (!searchAfter) break;
  }
  return { leads: out, total, otherOwner, truncated: total != null && out.length + otherOwner < total };
}

function slim(c, f) {
  const n = v => (v === null || v === "" || isNaN(Number(v)) ? null : Number(v));
  return {
    id: c.id,
    name: c.companyName || c.businessName || c.contactName || [c.firstName, c.lastName].filter(Boolean).join(" ") || "Unnamed",
    person: [c.firstName, c.lastName].filter(Boolean).join(" "),
    city: c.city || "", state: c.state || "",
    phone: c.phone || "",
    website: c.website || "",
    tags: (c.tags || []).map(t => String(t).toLowerCase()),
    owner: c.assignedTo || null,
    dnd: !!c.dnd,
    score: n(fieldValue(c, f.score)),
    grade: fieldValue(c, f.grade) || "",
    reviews: n(fieldValue(c, f.reviews)),
    rating: n(fieldValue(c, f.rating)),
  };
}

export const queueTag = env => String(env.QUEUE_TAG || "call queue").toLowerCase();

// Tags the GHL email booking sequence uses. "email sequence" = running (the workflow adds it),
// "email sequence done" = finished without a booking (the Queue adds it, and the workflow never re-enrolls it).
export const emailTag = env => String(env.EMAIL_TAG || "email sequence").toLowerCase();
export const emailDoneTag = env => String(env.EMAIL_DONE_TAG || "email sequence done").toLowerCase();

export const addTag = (env, id, tag) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}/tags`, { method: "POST", body: JSON.stringify({ tags: [tag] }) });

export const removeTag = (env, id, tag) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}/tags`, { method: "DELETE", body: JSON.stringify({ tags: [tag] }) });

const addNote = (env, id, body) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}/notes`, { method: "POST", body: JSON.stringify({ body }) });

// Who owns a contact right now (GHL user id), or null.
export async function ownerOf(env, id) {
  const r = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
  return r.ok ? (r.data.contact || {}).assignedTo || null : null;
}

const setOwner = (env, id, userId) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ assignedTo: userId }) });

// Pulls the contact out of the queue workflow, which clears its waiting Manual Call.
export async function leaveWorkflow(env, id) {
  if (!env.QUEUE_WORKFLOW_ID) return { ok: true, skipped: true };
  return ghl(env, `/contacts/${encodeURIComponent(id)}/workflow/${encodeURIComponent(env.QUEUE_WORKFLOW_ID)}`, { method: "DELETE" });
}

// GHL users, matched to Queue accounts by email. Cached 10 minutes.
let USERS = null, USERS_AT = 0;
export async function ghlUsers(env, fresh = false) {
  if (!fresh && USERS && Date.now() - USERS_AT < 600000) return USERS;
  const r = await ghl(env, `/users/?locationId=${encodeURIComponent(env.GHL_LOCATION_ID)}`);
  if (!r.ok) throw new Error(`GHL users: ${r.data?.message || r.status}. The GHL token needs the "View Users" scope.`);
  USERS = (r.data.users || []).filter(u => !u.deleted).map(u => ({ id: u.id, email: String(u.email || "").toLowerCase(), name: u.name || [u.firstName, u.lastName].filter(Boolean).join(" ") }));
  USERS_AT = Date.now();
  return USERS;
}

// Puts a lead in a rep's dialer: the rep becomes the contact owner, then the queue tag starts the
// GHL workflow, whose Manual Call goes to the contact owner. One workflow serves every rep.
// Never takes a lead from another rep (Rog 2026-12-22): the owner is read fresh from GHL first,
// because search results can lag behind a reassignment.
export const TAKEN = "Assigned to another rep";
export async function enqueue(env, id, userId) {
  const c = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
  if (!c.ok) return c;
  const cur = (c.data.contact || {}).assignedTo || null;
  if (cur && cur !== userId) return { ok: false, taken: true, owner: cur, status: 409, data: { message: TAKEN } };
  const o = await setOwner(env, id, userId);
  if (!o.ok) return o;
  return addTag(env, id, queueTag(env));
}

const gone = r => r.ok || r.status === 404 || r.status === 400 || r.status === 422;

// Does the contact have a live appointment? Then it was booked, and its owner stays.
async function hasAppointment(env, id) {
  const r = await ghl(env, `/contacts/${encodeURIComponent(id)}/appointments`);
  if (!r.ok) return false;
  const list = r.data.events || r.data.appointments || [];
  const cutoff = Date.now() - 86400000;
  return list.some(e => !/cancel|invalid|noshow|no_show/i.test(String(e.appointmentStatus || e.status || "")) && Date.parse(e.startTime || e.start_time || 0) > cutoff);
}

const niceDate = (t = Date.now()) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Denver", month: "short", day: "numeric", year: "numeric" }).format(new Date(t));

// Takes a lead out of a rep's dialer. Job flags: removeTag (tag + workflow), clearOwner (only if the
// owner is still that rep and there's no booked appointment), emailDone (the 2-week email sequence
// ended: mark it so nobody restarts it). Returns { ok, booked }.
export async function unqueue(env, id, job) {
  if (job.emailDone) return emailFinished(env, id, job);
  let contact = null;
  if (job.clearOwner || job.redial) {
    const c = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
    if (c.status === 404 || c.status === 400) return { ok: true };
    if (!c.ok) return { ok: false };
    contact = c.data.contact || {};
  }
  let ok = true;
  if (job.removeTag !== false) {
    const [t, w] = await Promise.all([removeTag(env, id, queueTag(env)), leaveWorkflow(env, id)]);
    ok = gone(t) && gone(w);
  }
  // No-answer redial: back in the dialer only if it's still this rep's lead and nothing got booked.
  if (job.redial) {
    if (contact && contact.assignedTo && job.user && contact.assignedTo !== job.user) return { ok, noRedial: true };
    if (await hasAppointment(env, id)) return { ok, booked: true };
    return { ok };
  }
  if (job.clearOwner && contact && job.user && contact.assignedTo === job.user) {
    if (await hasAppointment(env, id)) return { ok, booked: true };
    const o = await setOwner(env, id, null);
    ok = ok && gone(o);
  }
  return { ok };
}

// Re-runs the workflow for a lead (remove + add the tag), owner = holder.
export async function requeue(env, id, userId) {
  await Promise.all([removeTag(env, id, queueTag(env)), leaveWorkflow(env, id)]);
  return enqueue(env, id, userId);
}

// Two weeks of emails ended. Booked in the meantime: leave it alone. Otherwise tag + note it,
// so every rep sees it already had the sequence, and hand it back to the pool.
async function emailFinished(env, id, job) {
  const c = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
  if (c.status === 404 || c.status === 400) return { ok: true };
  if (!c.ok) return { ok: false };
  const contact = c.data.contact || {};
  if (await hasAppointment(env, id)) return { ok: true, booked: true };
  const tags = (contact.tags || []).map(t => String(t).toLowerCase());
  let ok = true;
  if (!tags.includes(emailDoneTag(env))) {
    const [t, n] = await Promise.all([
      addTag(env, id, emailDoneTag(env)),
      addNote(env, id, `Email sequence finished ${niceDate()} with no booking, so this lead is back in the pool. `
        + `It already got the full email sequence: don't collect the email again or restart it. Call and book the visibility check directly.`),
    ]);
    ok = gone(t) && gone(n);
  }
  if (tags.includes(emailTag(env))) ok = gone(await removeTag(env, id, emailTag(env))) && ok;
  if (job.user && contact.assignedTo === job.user) ok = gone(await setOwner(env, id, null)) && ok;
  return { ok };
}

// How many open leads in a stage this rep could queue (theirs or unowned). One small search.
export async function stageCount(env, setup, stageId, ownerId) {
  const r = await ghl(env, "/contacts/search", { method: "POST", body: JSON.stringify({
    locationId: env.GHL_LOCATION_ID, pageLimit: 1, page: 1,
    filters: [
      ownerId ? { group: "OR", filters: [{ field: "assignedTo", operator: "not_exists" }, { field: "assignedTo", operator: "eq", value: ownerId }] }
        : { field: "assignedTo", operator: "not_exists" },
      { field: "opportunities", operator: "nested", value: [
        { field: "pipelineId", operator: "eq", value: setup.pipeline.id },
        { field: "pipelineStageId", operator: "eq", value: stageId },
        { field: "status", operator: "eq", value: "open" },
      ] },
    ],
  }) });
  return r.ok ? (r.data.total ?? (r.data.contacts || []).length) : null;
}

// One page of open opportunities in a stage, with when each last changed stage.
export async function stageOpps(env, setup, stageId, page) {
  const q = new URLSearchParams({ location_id: env.GHL_LOCATION_ID, pipeline_id: setup.pipeline.id, pipeline_stage_id: stageId, status: "open", limit: "100", page: String(page) });
  const r = await ghl(env, `/opportunities/search?${q}`);
  if (!r.ok) throw new Error(`GHL opportunities: ${r.data?.message || r.status}`);
  const list = (r.data.opportunities || []).map(o => ({ contactId: o.contactId || o.contact?.id, since: Date.parse(o.lastStageChangeAt || o.updatedAt || 0) || 0 }));
  return { list, more: list.length >= 100 };
}

// Has this contact ever had an appointment (any status, past or future)?
export async function everBooked(env, id) {
  const r = await ghl(env, `/contacts/${encodeURIComponent(id)}/appointments`);
  if (!r.ok) return null;
  return (r.data.events || r.data.appointments || []).length > 0;
}

export async function getContact(env, id) {
  const c = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
  if (c.status === 404 || c.status === 400) return { gone: true };
  return c.ok ? { contact: c.data.contact || {} } : { error: true };
}

// On hold too long with no appointment ever: back to the pool. Owner cleared, out of any dialer, note left.
export async function toPool(env, id, contact, days) {
  const tagged = (contact.tags || []).map(t => String(t).toLowerCase()).includes(queueTag(env));
  const calls = [setOwner(env, id, null), addNote(env, id, `Back in the pool ${niceDate()}: on hold ${days}+ days and never booked an appointment, so any rep can call it now.`)];
  if (tagged) calls.push(removeTag(env, id, queueTag(env)), leaveWorkflow(env, id));
  const out = await Promise.all(calls);
  return { ok: out.every(gone) };
}

// Who owns a contact now. { gone } when it was deleted, { error } on a failed read.
export async function ownerNow(env, id) {
  const c = await ghl(env, `/contacts/${encodeURIComponent(id)}`);
  if (c.status === 404 || c.status === 400) return { gone: true };
  if (!c.ok) return { error: true };
  return { owner: (c.data.contact || {}).assignedTo || null };
}
