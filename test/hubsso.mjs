// Tuple Hub one sign-in: tickets are checked for signature, tool, expiry and email.
import assert from "node:assert";
import { readHubTicket, makeHubTicket, safeTo } from "../src/hubsso.js";
const env = { HUB_SSO_SECRET: "s3cret-test" }, host = "tool.tupletools.com";
const t = await makeHubTicket(env.HUB_SSO_SECRET, { email: "Josh@Test.com", name: "Josh Richmond", host });
assert.deepEqual(await readHubTicket(env, t, host), { email: "josh@test.com", name: "Josh Richmond" });
assert.equal(await readHubTicket(env, t, "other.tupletools.com"), null, "a ticket for another tool is refused");
assert.equal(await readHubTicket({ HUB_SSO_SECRET: "wrong" }, t, host), null, "a ticket signed with another secret is refused");
assert.equal(await readHubTicket({}, t, host), null, "off when no secret is set");
assert.equal(await readHubTicket(env, t.slice(0, -2) + "xx", host), null, "a tampered ticket is refused");
const old = await makeHubTicket(env.HUB_SSO_SECRET, { email: "josh@test.com", host, now: Date.now() - 600000 });
assert.equal(await readHubTicket(env, old, host), null, "an expired ticket is refused");
const far = await makeHubTicket(env.HUB_SSO_SECRET, { email: "josh@test.com", host, ttl: 3600000 });
assert.equal(await readHubTicket(env, far, host), null, "a ticket that lives too long is refused");
const bad = await makeHubTicket(env.HUB_SSO_SECRET, { email: "not-an-email", host });
assert.equal(await readHubTicket(env, bad, host), null, "the ticket must carry an email");
assert.equal(safeTo("/#accountability"), "/#accountability");
assert.equal(safeTo("//evil.com"), "/"); assert.equal(safeTo("https://evil.com"), "/"); assert.equal(safeTo(""), "/");
// Private link to the hub: the hub checks the ticket.
const viaHub = { TOOL_HUB: { checkTicket: async (tk, h) => readHubTicket(env, tk, h) } };
assert.deepEqual(await readHubTicket(viaHub, t, host), { email: "josh@test.com", name: "Josh Richmond" }, "checked over the private hub link");
assert.equal(await readHubTicket(viaHub, t, "other.tupletools.com"), null, "hub link: another tool's ticket refused");
assert.equal(await readHubTicket({ TOOL_HUB: { checkTicket: async () => { throw new Error("down"); } } }, t, host), null, "hub down: refused, no crash");
assert.equal(await readHubTicket({ TOOL_HUB: { checkTicket: async () => ({ email: "nope" }) } }, t, host), null, "hub answer must carry an email");
console.log("hub sign-in tests passed");
