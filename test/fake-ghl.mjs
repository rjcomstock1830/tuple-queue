// Fake GHL + Resend for local tests. Holds 600 Eastern leads, 30 Central.
import http from "node:http";
const STAGES = { Eastern: "st-et", Central: "st-ct", Mountain: "st-mt", Pacific: "st-pt" };
export const log = { tags: [], untags: [], workflow: [], emails: [], searches: [] };
const contacts = [];
const brands = ["Roto-Rooter Plumbing", "Mr. Rooter of Akron", "One Hour Heating & Air"];
for (let i = 0; i < 600; i++) contacts.push({ id: `et${i}`, companyName: i < 3 ? brands[i] : `Eastern Biz ${i}${i % 3 === 0 ? " Roofing" : i % 3 === 1 ? " Plumbing" : " HVAC"}`,
  phone: i === 10 ? "" : `+1555000${String(i).padStart(4, "0")}`, city: "Akron", state: "OH",
  tags: ["lead builder", i % 3 === 0 ? "roofers" : i % 3 === 1 ? "plumbers" : "hvac", ...(i === 11 ? ["do not call"] : [])],
  customFields: [{ id: "cf-score", value: i === 12 ? "" : String(100 - (i % 97)) }, { id: "cf-rev", value: i === 13 ? 2000 : i % 50 }],
  assignedTo: i === 14 ? "user1" : undefined, stage: STAGES.Eastern });
for (let i = 0; i < 30; i++) contacts.push({ id: `ct${i}`, companyName: `Central Biz ${i} Roofing`, phone: `+1666000${i}`, tags: ["roofers"], customFields: [{ id: "cf-score", value: 50 + i }], stage: STAGES.Central });

function send(res, code, data) { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); }
export function start(port) {
  return new Promise(r => {
    const srv = http.createServer((req, res) => {
      let b = ""; req.on("data", c => b += c); req.on("end", () => {
        const body = b ? JSON.parse(b) : {};
        const u = new URL(req.url, "http://x");
        if (u.pathname === "/emails") { log.emails.push(body); return send(res, 200, { id: "e1" }); }
        if (u.pathname === "/opportunities/pipelines") return send(res, 200, { pipelines: [{ id: "p1", name: "Sales Pipeline", stages: [
          { id: "st-et", name: "Batch List ET" }, { id: "st-ct", name: "Batch List CT" }, { id: "st-mt", name: "Batch List MT" }, { id: "st-pt", name: "Batch List PT" }] }] });
        if (/\/locations\/.+\/customFields/.test(u.pathname)) return send(res, 200, { customFields: [{ id: "cf-score", name: "Lead Score" }, { id: "cf-rev", name: "Review Count" }] });
        if (u.pathname === "/contacts/search") {
          log.searches.push(body);
          const nested = body.filters.find(f => f.field === "opportunities").value;
          const stage = nested.find(f => f.field === "pipelineStageId").value;
          let list = contacts.filter(c => c.stage === stage && !c.assignedTo);
          const start = body.searchAfter ? Number(body.searchAfter[0]) + 1 : 0;
          const page = list.slice(start, start + body.pageLimit).map((c, k) => ({ ...c, searchAfter: [start + k] }));
          return send(res, 200, { contacts: page, total: list.length });
        }
        let m;
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/tags$/))) {
          if (m[1] === "et50") return send(res, 422, { message: "Contact locked" });
          (req.method === "POST" ? log.tags : log.untags).push({ id: m[1], tags: body.tags });
          return send(res, 200, { tags: body.tags });
        }
        if ((m = u.pathname.match(/^\/contacts\/([^/]+)\/workflow\/([^/]+)$/))) { log.workflow.push(m[1]); return send(res, 200, { succeded: true }); }
        send(res, 404, { message: "nope " + u.pathname });
      });
    });
    srv.listen(port, () => r(srv));
  });
}
