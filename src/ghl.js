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
    if (res.status === 429 && attempt < 2) { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue; }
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
  SETUP = {
    pipeline: pipeline ? { id: pipeline.id, name: pipeline.name } : null,
    stages,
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
export async function fetchPool(env, setup, zone, maxPages = 20) {
  const stage = setup.stages[zone];
  if (!setup.pipeline || !stage) throw new Error(`Can't find the "${stageNames(env)[zone]}" stage in GHL.`);
  const out = [];
  let searchAfter = null, pages = 0, total = null;
  while (pages < maxPages) {
    const body = {
      locationId: env.GHL_LOCATION_ID,
      pageLimit: 500,
      filters: [
        { field: "assignedTo", operator: "not_exists" },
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
    for (const c of list) out.push(slim(c, setup.fields));
    if (list.length < 500) break;
    searchAfter = list[list.length - 1].searchAfter;
    if (!searchAfter) break;
  }
  return { leads: out, total, truncated: total != null && out.length < total };
}

function slim(c, f) {
  const n = v => (v === null || v === "" || isNaN(Number(v)) ? null : Number(v));
  return {
    id: c.id,
    name: c.companyName || c.businessName || c.contactName || [c.firstName, c.lastName].filter(Boolean).join(" ") || "Unnamed",
    city: c.city || "", state: c.state || "",
    phone: c.phone || "",
    website: c.website || "",
    tags: (c.tags || []).map(t => String(t).toLowerCase()),
    dnd: !!c.dnd,
    score: n(fieldValue(c, f.score)),
    grade: fieldValue(c, f.grade) || "",
    reviews: n(fieldValue(c, f.reviews)),
    rating: n(fieldValue(c, f.rating)),
  };
}

export const addTag = (env, id, tag) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}/tags`, { method: "POST", body: JSON.stringify({ tags: [tag] }) });

export const removeTag = (env, id, tag) =>
  ghl(env, `/contacts/${encodeURIComponent(id)}/tags`, { method: "DELETE", body: JSON.stringify({ tags: [tag] }) });

// Pulls the contact out of the queue workflow, which clears its waiting Manual Call.
export async function leaveWorkflow(env, id) {
  if (!env.QUEUE_WORKFLOW_ID) return { ok: true, skipped: true };
  return ghl(env, `/contacts/${encodeURIComponent(id)}/workflow/${encodeURIComponent(env.QUEUE_WORKFLOW_ID)}`, { method: "DELETE" });
}

// Takes a lead out of a rep's dialer: removes the rep's queue tag and pulls it from the workflow.
export async function unqueue(env, id, tag) {
  const [t, w] = await Promise.all([removeTag(env, id, tag), leaveWorkflow(env, id)]);
  // A contact that was deleted in GHL counts as done.
  const gone = r => r.ok || r.status === 404 || r.status === 400;
  return gone(t) && gone(w);
}
