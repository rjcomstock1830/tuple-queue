// Queue rules. Defaults here, overridden by wrangler.toml vars.
export function rules(env) {
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
  return {
    holdHours: n(env.HOLD_HOURS, 72),
    maxDials: n(env.MAX_DIALS, 3),          // no answer/voicemail: dials per lead per queue before it goes back to the pool
    redialMinutes: n(env.REDIAL_MINUTES, 2), // no answer/voicemail: back in the rep's Manual Actions after this
    gatekeeperMinutes: n(env.GATEKEEPER_REDIAL_MINUTES, 120), // gatekeeper: back in the rep's Manual Actions after this (try the owner at another time)
    notInterestedDays: n(env.NOT_INTERESTED_DAYS, 90),
    callbackDays: n(env.CALLBACK_DAYS, 2),
    emailDays: n(env.EMAIL_HOLD_DAYS, 14),
    onHoldDays: n(env.ON_HOLD_DAYS, 70),   // On Hold + never booked: back to the pool after this (0 = off)
    outcomeCleanupMinutes: n(env.OUTCOME_CLEANUP_MINUTES, 15),
  };
}
