// Queue rules. Defaults here, overridden by wrangler.toml vars.
export function rules(env) {
  const n = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);
  return {
    holdHours: n(env.HOLD_HOURS, 24),
    noAnswerDays: n(env.NO_ANSWER_DAYS, 3),
    maxTries: n(env.MAX_TRIES, 5),
    triesRestDays: n(env.TRIES_REST_DAYS, 30),
    notInterestedDays: n(env.NOT_INTERESTED_DAYS, 90),
    callbackDays: n(env.CALLBACK_DAYS, 2),
    emailDays: n(env.EMAIL_HOLD_DAYS, 14),
    outcomeCleanupMinutes: n(env.OUTCOME_CLEANUP_MINUTES, 15),
  };
}
