// Small counters for sign-in lockouts and email-link limits.
import { DurableObject } from "cloudflare:workers";

export class UsageCounter extends DurableObject {
  // Reserves `n` searches for `day`. Returns ok:false once the cap would be passed.
  async reserve(day, n, cap) {
    const used = (await this.ctx.storage.get(day)) || 0;
    if (used + n > cap) return { ok: false, used, cap };
    await this.ctx.storage.put(day, used + n);
    return { ok: true, used: used + n, cap };
  }
  // Gives back searches that were reserved but not used.
  async refund(day, n) {
    const used = (await this.ctx.storage.get(day)) || 0;
    await this.ctx.storage.put(day, Math.max(0, used - n));
  }
  async used(day) {
    return (await this.ctx.storage.get(day)) || 0;
  }
}

function stub(env) {
  return env.USAGE.get(env.USAGE.idFromName("limits"));
}

// Wrong-password lockout: 8 misses from one address in 15 minutes locks it for the rest of that window.
const LOCK_MAX = 8, LOCK_WINDOW = 15 * 60 * 1000;
const lockKey = ip => `fail:${ip}:${Math.floor(Date.now() / LOCK_WINDOW)}`;

export async function isLocked(env, ip) {
  return (await stub(env).used(lockKey(ip))) >= LOCK_MAX;
}
export async function noteFailure(env, ip) {
  await stub(env).reserve(lockKey(ip), 1, Number.MAX_SAFE_INTEGER);
}

// Limits "email me a link" requests: 5 per address per 15 minutes.
export async function tooManyLinks(env, ip) {
  const key = `link:${ip}:${Math.floor(Date.now() / LOCK_WINDOW)}`;
  const r = await stub(env).reserve(key, 1, 5);
  return !r.ok;
}
