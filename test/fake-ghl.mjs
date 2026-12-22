// Fake GHL + Resend for local tests. Holds 600 Eastern leads, 30 Central.
import http from "node:http";
const STAGES = { Eastern: "st-et", Central: "st-ct", Mountain: "st-mt", Pacific: "st-pt" };
export const log = { tags: [], untags: [], workflow: [], emails: [], searches: [], owners: [], notes: [] };
export const appts = {}; // contactId -> [{ startTime, appointmentStatus }]
export const USERS = [{ id: "u-josh", email: "josh@test.com", name: "Josh Richmond" }, { id: "u-js", email: "js@test.com", name: "Josh Smith" }, { id: "u-mac", email: "mac@test.com", name: "Mac Tapia" }, { id: "u-ort", email: "ort@test.com", name: "Ort Kelley" }, { id: "u-rog", email: "owner@test.com", name: "Roger" }];
export const contacts = [];
const brands = ["Roto-Rooter Plumbing", "Mr. Rooter of Akron", "One Hour Heating & Air"];
for (let i = 0; i < 600; i++) contacts.push({ id: `et${i}`, companyName: i < 3 ? brands[i] : `Eastern Biz ${i}${i % 3 === 0 ? " Roofing" : i % 3 === 1 ? " Plumbing" : " HVAC"}`,
  phone: i === 10 ? "" : `+1555000${String(i).padStart(4, "0")}`, city: "Akron", state: "OH",
  tags: ["lead builder", i % 3 === 0 ? "roofers" : i % 3 === 1 ? "plumbers" : "hvac", ...(i === 11 ? ["do not call"] : [])],
  customFields: [{ id: "cf-score", value: i === 12 ? "" : String(100 - (i % 97)) }, { id: "cf-rev", value: i === 13 ? 2000 : i % 50 }],
  assignedTo: i === 14 ? "user1" : undefined, stage: STAGES.Eastern });
for (let i = 0; i < 30; i++) contacts.push({ id: `ct${i}`, companyName: `Central Biz ${i} Roofing`, phone: `+1666000${i}`, tags: ["roofers"], customFields: [{ id: "cf-score", value: 50 + i }], stage: STAGES.Central });

// Pipeline leads: No Show (some owned by reps, one DNC) and Agreement Sent.
for (let i = 0; i < 6; i++) contacts.push({ id: `ns${i}`, companyName: `No Show Co ${i}`, phone: `+1777000${i}`, tags: i === 4 ? ["booked", "do not call"] : ["booked"], customFields: [{ id: "cf-score", value: 80 - i }],
  assignedTo: i < 2 ? "u-js" : i === 3 ? "u-josh" : undefined, stage: "st-ns" });
for (let i = 0; i < 12; i++) contacts.push({ id: `as${i}`, companyName: `Agreement Co ${i}`, phone: `+1888000${i}`, tags: ["booked", "client"], customFields: [{ id: "cf-score", value: 70 }], assignedTo: i < 3 ? "u-js" : undefined, stage: "st-as" });

// On Hold leads (sinceDays = days since they entered the stage).
const OH = [["u-js", 80, false], ["u-js", 80, true], ["u-js", 30, false], [undefined, 80, false], ["u-josh", 75, false]];
OH.forEach(([who, d, booked], i) => {
  contacts.push({ id: `oh${i}`, companyName: `Hold Co ${i}`, phone: `+1999000${i}`, tags: i === 4 ? ["call queue"] : [], customFields: [{ id: "cf-score", value: 60 }], assignedTo: who, stage: "st-oh", sinceDays: d });
  if (booked) appts[`oh${i}`] = [{ startTime: new Date(Date.now() - 40 * 86400000).toISOString(), appointmentStatus: "cancelled" }];
});

function send(res, code, data) { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); }
export function start(port) {
  return new Promise(r => {
    const srv = http.createServer((req, res) => {
      let b = ""; req.on("data", c => b += c); req.on("end", () => {
        const body = b ? JSON.parse(b) : {};
        const u = new URL(req.url, "http://x");
        if (u.pathname === "/emails") { log.emails.push(body); return send(res, 200, { id: "e1" }); }
        if (u.pathname === "/opportunities/pipelines") return send(res, 200, { pipelines: [{ id: "p1", name: "Sales Pipeline", stages: [
          { id: "st-et", name: "Batch List ET" }, { id: "st-ct", name: "Batch List CT" }, { id: "st-mt", name: "Batch List MT" }, { id: "st-pt", name: "Batch List PT" },
          { id: "st-ns", name: "No Show" }, { id: "st-oh", name: "On Hold" }, { id: "st-as", name: "Agreement Sent" }, { id: "st-cw", name: "Closed Won" }] }] });
        if (/\/locations\/.+\/customFields/.test(u.pathname)) return send(res, 200, { customFields: [{ id: "cf-score", name: "Lead Score" }, { id: "cf-rev", name: "Review Count" }] });
        if (u.pathname === "/users/") return send(res, 200, { users: USERS });
        if (u.pathname === "/contacts/search") {
          log.searches.push(body);
          const nested = body.filters.find(f => f.field === "opportunities").value;
          const stage = nested.find(f => f.field === "pipelineStageId").value;
          const own = body.filters.find(f => f.group === "OR");
          const allowed = c => c.leak || !c.assignedTo || (own && own.filters.some(f => f.operator === "eq" && f.value === c.assignedTo));
          let list = contacts.filter(c => c.stage === stage && allowed(c));
          const start = body.searchAfter ? Number(body.searchAfter[0]) + 1 : 0;
          const page = list.slice(start, start + body.pageLimit).map((c, k) => ({ ...c, searchAfter: [start + k] }));
          return send(res, 200, { contacts: page, total: list.length });
        }
        if (u.pathname === "/opportunities/search") {
          const st = u.searchParams.get("pipeline_stage_id"), page = Number(u.searchParams.get("page") || 1), lim = Number(u.searchParams.get("limit") || 20);
          const list = contacts.filter(c => c.stage === st).slice((page - 1) * lim, page * lim);
          return send(res, 200, { opportunities: list.map(c => ({ id: "op-" + c.id, contactId: c.id, lastStageChangeAt: new Date(Date.now() - (c.sinceDays || 1) * 86400000).toISOString() })) });
        }
        let m;
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/notes$/)) && req.method === "POST") { log.notes.push({ id: m[1], body: body.body }); return send(res, 201, { note: { id: "n1" } }); }
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/appointments$/))) return send(res, 200, { events: appts[m[1]] || [] });
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)$/))) {
          const c = contacts.find(x => x.id === m[1]);
          if (!c) return send(res, 404, { message: "not found" });
          if (req.method === "PUT") { c.assignedTo = body.assignedTo ?? undefined; log.owners.push({ id: c.id, to: body.assignedTo }); }
          return send(res, 200, { contact: c });
        }
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/tags$/))) {
          if (m[1] === "et50") return send(res, 422, { message: "Contact locked" });
          (req.method === "POST" ? log.tags : log.untags).push({ id: m[1], tags: body.tags });
          const c = contacts.find(x => x.id === m[1]);
          if (c) c.tags = req.method === "POST" ? [...new Set([...c.tags, ...body.tags])] : c.tags.filter(t => !body.tags.includes(t));
          return send(res, 200, { tags: body.tags });
        }
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/workflow\/([^/]+)$/))) { log.workflow.push(m[1]); return send(res, 200, { succeded: true }); }
        send(res, 404, { message: "nope " + u.pathname });
      });
    });
    srv.listen(port, () => r(srv));
  });
}
