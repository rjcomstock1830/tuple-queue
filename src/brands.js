// "Whales": national brands, franchises and very large local players. Left out of queues
// unless the rep turns on "Chase a whale". Matched on the business name, plus a review-count
// ceiling for big independents (WHALE_REVIEWS, default 800).
const BRANDS = [
  // Plumbing
  "roto-rooter", "roto rooter", "mr. rooter", "mr rooter", "benjamin franklin plumbing", "rescue rooter", "ars rescue rooter",
  "mister plumber", "plumbing paramedics", "zoom drain", "rooter-man", "rooterman", "rooter man", "the drain group",
  "len the plumber", "michael & son", "michael and son", "wind river environmental",
  // HVAC
  "one hour heating", "one hour air", "aire serv", "service experts", "carrier corporation",
  "goettl", "horizon services", "aaa heating", "parker & sons", "parker and sons", "pv heating", "george brazil",
  "frontier service partners", "wright service", "isaac heating",
  // Roofing
  "baker roofing", "centimark", "tecta america", "power home remodeling", "leafguard", "leaf filter", "leaffilter",
  "erie home", "erie metal roofs", "long roofing", "window nation", "renewal by andersen", "bath fitter", "re-bath",
  "home depot", "lowe's", "sears home",
  // Multi-trade franchises
  "mister sparky", "mr. electric", "mr electric", "mr. handyman", "mr handyman", "neighborly", "ace hardware home services",
  "authority brands", "john moore services", "american residential services",
  "repipe specialists", "enercare", "service champions", "bell brothers", "frank gay services",
];

// Whole-word match, so "Aspen Rooter Man" style names only hit on the full brand.
const RX = new Map(BRANDS.map(b => [b, new RegExp(`(^|[^a-z0-9])${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`)]));

export function isWhale(lead, env = {}) {
  const name = ` ${String(lead.name || "").toLowerCase().replace(/[^a-z0-9&.' -]/g, " ")} `;
  const hit = BRANDS.find(b => RX.get(b).test(name));
  if (hit) return { whale: true, why: "Brand or franchise" };
  const cap = Number(env.WHALE_REVIEWS || 800);
  if (lead.reviews != null && lead.reviews >= cap) return { whale: true, why: `${lead.reviews.toLocaleString()} Google reviews` };
  if (lead.tags?.includes("whale")) return { whale: true, why: "Tagged whale" };
  return { whale: false };
}
