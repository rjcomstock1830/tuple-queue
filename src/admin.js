// Private admin calls for the Tuple Onboard tool (offboarding a rep). Reachable ONLY through a
// Cloudflare service binding from another Worker in this account, never from the internet.
import { WorkerEntrypoint } from "cloudflare:workers";
import { getUser, removeUser, listUsers, normEmail } from "./accounts.js";
import { queueStore } from "./queue.js";

export class Admin extends WorkerEntrypoint {
  async findUser(email) {
    const u = await getUser(this.env, email);
    return u ? { email: u.email, name: u.name || "", role: u.role || "" } : null;
  }
  // Every login except the owner's, so Onboard can match a rep by name when their tool email differs.
  async listLogins() {
    const owner = normEmail(this.env.OWNER_EMAIL);
    return (await listUsers(this.env)).filter(u => u.role !== "admin" && normEmail(u.email) !== owner)
      .map(u => ({ email: u.email, name: u.name || "" }));
  }
  // Deletes their account; their next request is signed out (sessions are checked against the account list).
  async offboard(email) {
    email = normEmail(email);
    if (!email) return { removed: false, note: "No email." };
    if (email === normEmail(this.env.OWNER_EMAIL)) return { removed: false, note: "Owner account, kept." };
    const u = await getUser(this.env, email);
    if (!u) return { removed: false, note: "Had no account." };
    if (u.role === "admin") return { removed: false, note: "Owner account, kept." };
    // Their queue goes back to the pool; Follow Up / Email Collected leads come back as hot.
    const q = await queueStore(this.env).offboardRep(email).catch(() => ({ released: 0, hot: [] }));
    await removeUser(this.env, email);
    return { removed: true, note: `Account removed, ${q.released} queued lead${q.released === 1 ? "" : "s"} released.`, hot: q.hot };
  }
}
