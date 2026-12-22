// Maps whatever GHL sends (disposition name, call status) to one of our outcomes.
export function outcomeOf(raw) {
  const s = String(raw || "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  // "Email Collected": the rep got an email; the lead stays theirs while the GHL email sequence runs.
  if (/\bemail\b/.test(s)) return "email";
  // Gatekeeper (Rog 2026-12-18): someone else picked up. Counts as a connection; the rep tries the owner again later.
  if (/gate ?keeper|receptionist|front desk|secretary|not the owner|owner not in|owner unavailable/.test(s)) return "gatekeeper";
  if (/book|appointment|appt|meeting set|set meeting/.test(s)) return "booked";
  if (/do not call|dont call|don t call|dnc|remove me|stop calling|opt ?out/.test(s)) return "dnc";
  // Not a Fit (Rog 2026-12-22): someone picked up but the business can't be a client (supply house,
  // wholesaler, not a contractor). Out for good like a bad number, but it counts as a connection.
  if (/not a fit|not fit|no fit|bad fit|wrong business|not a contractor/.test(s)) return "not_fit";
  if (/wrong number|bad number|incorrect number|disconnected|not in service|invalid/.test(s)) return "bad";
  if (/not interested|no interest|hung up|uninterested/.test(s)) return "not_interested";
  if (/call ?back|callback|follow ?up|try later|call later/.test(s)) return "callback";
  if (/voice ?mail|^vm$|left message|left vm/.test(s)) return "voicemail";
  if (/no answer|unanswered|not answered|busy|missed|failed|ring/.test(s)) return "no_answer";
  if (/connected|answered|talked|spoke|conversation|completed/.test(s)) return "connected";
  return "no_answer";
}

export const OUTCOME_LABELS = {
  booked: "Booked", dnc: "Do not call", bad: "Bad number", not_interested: "Not interested",
  callback: "Callback", voicemail: "Voicemail", no_answer: "No answer", connected: "Talked, no result", not_fit: "Not a fit", email: "Email collected", gatekeeper: "Gatekeeper",
};
