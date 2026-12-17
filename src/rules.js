// Queue rules. Defaults here, overridden by wrangler.toml vars.
export function rules(env) {
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
  return {
    holdHours: n(env.HOLD_HOURS, 24),
    maxDials: n(env.MAX_DIALS, 3),          // no answer/voicemail: dials per lead per queue before it goes back to the pool
    redialMinutes: n(env.REDIAL_MINUTES, 2), // no answer/voicemail: back in the rep's Manual Actions after this
    notInterestedDays: n(env.NOT_INTERESTED_DAYS, 90),
    callbackDays: n(env.CALLBACK_DAYS, 2),
    emailDays: n(env.EMAIL_HOLD_DAYS, 14),
    outcomeCleanupMinutes: n(env.OUTCOME_CLEANUP_MINUTES, 15),
  };
}
