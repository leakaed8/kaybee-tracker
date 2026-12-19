const path = require("path");
const crypto = require("crypto");
const express = require("express");
const webpush = require("web-push");
const { S3Client, HeadObjectCommand, GetObjectCommand, PutObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const multer = require("multer");
const db = require("./sheetsDb");
const telegram = require("./telegram");
const { beirutDateStr, beirutWeekday, beirutHour, todayBeirutStr, beirutDateParts, daysUntilFromToday, addDaysToTodayStr, beirutMonthKeyOfInstant, beirutWallClockToInstantMs } = require("./dateUtils");
const { importedInventory, defaultTemplates } = require("./seedData");
const { DAHIYEH_REFERENCE_PHARMACIES } = require("./dahiyehReference");
const { MOUNT_LEBANON_REFERENCE_NAMES } = require("./mountLebanonReferenceNames");
const { buildMedicalPromotionSummary, MIN_DOCTORS_FOR_DISCLOSURE } = require("./medicalPromotion");
const { computeFullRetailValue, hasPromotionalItems, computeEffectiveDiscountPct, evaluatePromotionalCap, MAX_PROMOTIONAL_EFFECTIVE_DISCOUNT_PCT } = require("./effectiveDiscount");
const { offerRequiresApproval, orderNeedsOfferApproval } = require("./offerEligibility");
const { isPromotionallyEligible } = require("./discountEligibility");
const { computeNotesSummary, computeItemsSummary, attachVisitSummaryColumns } = require("./visitSummaries");

const app = express();
// Render sits in front of this app behind a proxy/load balancer — without
// this, req.ip (and anything derived from it, like the login rate limiter
// below) reports Render's proxy IP for every single request, which
// collapses every visitor into one shared bucket and makes per-IP limits
// meaningless. "1" trusts exactly one hop (Render's own proxy), not an
// arbitrary chain, so a client can't spoof X-Forwarded-For to fake a
// different IP and dodge the limiter.
app.set("trust proxy", 1);
app.use(express.json({ limit: "25mb" }));

// console.error(e) alone truncates a Google Sheets API error to "[Object]"
// in Render's logs — Node's default inspect depth (2) doesn't reach
// err.response.data.error, where the real message actually lives.
function logErr(e) {
  console.error(e && e.response && e.response.data ? JSON.stringify(e.response.data) : e);
}

// Regenerated on every boot and handed to Telegram via setWebhook — Telegram
// echoes it back on every webhook call so we can reject anything that isn't
// genuinely from Telegram, without needing to persist a secret anywhere.
const TELEGRAM_WEBHOOK_SECRET = crypto.randomUUID();
let telegramBotUsername = "";

const FOLLOWUP_PRESETS = {
  "2d": { label: "in 2 days", days: 2 },
  "3d": { label: "in 3 days", days: 3 },
  "1w": { label: "in 1 week", days: 7 },
  "2w": { label: "in 2 weeks", days: 14 },
  "1m": { label: "in 1 month", days: 30 },
};

const PORT = process.env.PORT || 3001;
const IS_PROD = process.env.NODE_ENV === "production";
// Every login session (manager or rep) is just an HMAC of a short payload
// ("manager", "rep|...") under this secret — anyone who knows it can mint
// their own valid session and skip the passcode screen entirely. A fixed,
// source-visible fallback here would mean exactly that: this used to default
// to a hardcoded string when SESSION_SECRET wasn't set, which is public in
// this repo's history, so production MUST have a real secret configured —
// refusing to boot without one is safer than silently running on a known
// value. Local dev gets a random one each start (sessions just don't
// survive a restart, which is fine for dev).
const SESSION_SECRET = process.env.SESSION_SECRET || (IS_PROD ? null : crypto.randomBytes(32).toString("hex"));
if (IS_PROD && !SESSION_SECRET) {
  console.error(
    "FATAL: SESSION_SECRET is not set. Generate one (e.g. `node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"`) "
    + "and set it as an environment variable before starting in production — refusing to boot on an insecure default."
  );
  process.exit(1);
}
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails("mailto:kaybee-tracker@example.com", VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

async function sendPushToSubscriptions(subs, payload) {
  const results = await Promise.allSettled(subs.map((s) =>
    webpush.sendNotification(
      { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
      JSON.stringify(payload)
    )
  ));
  results.forEach((r, i) => {
    if (r.status === "rejected" && (r.reason?.statusCode === 410 || r.reason?.statusCode === 404)) {
      db.deleteRowById("PushSubscriptions", subs[i].id).catch(() => {});
    }
  });
}

// `subs`, when passed in, skips the PushSubscriptions read — callers looping
// over many items (e.g. the overdue-clients check) should fetch it once and
// pass it to every call instead of re-reading the sheet per item.
async function notifyManagers(payload, subs) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    const allSubs = subs || (await db.getAllRows("PushSubscriptions"));
    await sendPushToSubscriptions(allSubs.filter((s) => s.role === "manager"), payload);
  } catch (e) {
    console.error("notifyManagers failed", e);
  }
}

async function notifyRep(repName, payload, subs) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !repName) return;
  try {
    const allSubs = subs || (await db.getAllRows("PushSubscriptions"));
    await sendPushToSubscriptions(allSubs.filter((s) => s.role === "rep" && s.repName === repName), payload);
  } catch (e) {
    console.error("notifyRep failed", e);
  }
}

// Every rep with push enabled, regardless of name — used for broadcasts
// like "a new training study was added" where there's no single rep to
// target.
async function notifyAllReps(payload, subs) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    const allSubs = subs || (await db.getAllRows("PushSubscriptions"));
    await sendPushToSubscriptions(allSubs.filter((s) => s.role === "rep"), payload);
  } catch (e) {
    console.error("notifyAllReps failed", e);
  }
}

function signPayload(payload) {
  const hmac = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  return `${payload}.${hmac}`;
}

function verifySessionToken(token) {
  if (!token) return null;
  const dotIndex = token.lastIndexOf(".");
  if (dotIndex === -1) return null;
  const payload = token.slice(0, dotIndex);
  const hmac = token.slice(dotIndex + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  const a = Buffer.from(hmac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(";").forEach((pair) => {
    const idx = pair.indexOf("=");
    if (idx === -1) return;
    out[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

function setSessionCookie(res, token, maxAgeSeconds) {
  const parts = [`kb_session=${encodeURIComponent(token)}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${maxAgeSeconds}`];
  if (IS_PROD) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function requireAuth(req, res, next) {
  const payload = verifySessionToken(parseCookies(req).kb_session);
  if (!payload) return res.status(401).json({ error: "Please log in." });
  if (payload === "manager") {
    req.role = "manager";
    req.repName = null;
    req.isSupervisor = false;
    req.isSalesRep = false;
    req.isMedRep = false;
  } else if (payload.startsWith("rep|")) {
    // A supervisor is a normal rep account with an extra flag set in
    // Settings — full rep experience (Check-In, Route, punch in/out, own
    // history) plus team-wide Locations/Performance visibility and the
    // ability to comment on any rep's visit. Both flags are baked into the
    // signed session at login time (not looked up per-request, to avoid an
    // extra Sheets read on every single API call) — toggling either in
    // Settings takes effect the next time that rep logs in. Flags are a
    // comma-separated list so more can be added later without breaking
    // older sessions (an old cookie with no third segment just parses to
    // no flags at all — same as before this field existed).
    const [encodedName, flagsStr] = payload.slice(4).split("|");
    const flags = (flagsStr || "").split(",").filter(Boolean);
    req.role = "rep";
    req.repName = decodeURIComponent(encodedName);
    req.isSupervisor = flags.includes("sup");
    // Sales rep — visits Pharmacies + Supplement Stores — and med rep —
    // visits Doctors + Nutritionists/Dietitians — are independent flags, not
    // mutually exclusive: a rep can be both at once. Cookie flag codes
    // ("ssonly"/"docsonly") are unchanged from before this app had the full
    // combinable model (they used to mean "ONLY this one category"); only
    // what they're interpreted to grant has changed, so no re-login or data
    // migration was needed when this model shipped. Neither flag set means
    // this rep hasn't been categorized yet — treated as full access to every
    // category below, same as every rep's default before this split existed.
    req.isSalesRep = flags.includes("ssonly");
    req.isMedRep = flags.includes("docsonly");
  } else {
    return res.status(401).json({ error: "Please log in." });
  }
  next();
}

function requireManager(req, res, next) {
  if (req.role !== "manager") return res.status(403).json({ error: "Managers only." });
  next();
}

// Narrower than opening up the whole Settings tab (which stays
// manager-only in the nav/UI) — lets the Head of Sales use ONE specific
// manager capability (currently just the Stock import) without exposing
// every other manager-only control. Same "manager or Head of Sales"
// convention already used elsewhere (e.g. POST /api/orders/:id/approve-offer).
function requireManagerOrSupervisor(req, res, next) {
  if (req.role !== "manager" && !req.isSupervisor) return res.status(403).json({ error: "Managers or Head of Sales only." });
  next();
}

// /api/login had no attempt limit at all — a script could try passcodes
// back-to-back with no delay or lockout. This is a simple in-memory, per-IP
// sliding-window limiter: good enough for a small team app on a single
// Render instance (an in-memory store wouldn't survive multiple instances
// or restarts, which is fine here — restarting just resets everyone's
// count to zero, it doesn't open a hole). Only failed attempts count
// against the limit; a successful login clears it immediately so a
// legitimate user who mistyped once isn't penalized on their next visit.
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_MAX = 10;
const loginAttemptsByIp = new Map();

function pruneExpiredLoginAttempts(entry, now) {
  while (entry.length && now - entry[0] > LOGIN_ATTEMPT_WINDOW_MS) entry.shift();
  return entry;
}

function isLoginRateLimited(ip) {
  const now = Date.now();
  const entry = pruneExpiredLoginAttempts(loginAttemptsByIp.get(ip) || [], now);
  return entry.length >= LOGIN_ATTEMPT_MAX;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = pruneExpiredLoginAttempts(loginAttemptsByIp.get(ip) || [], now);
  entry.push(now);
  loginAttemptsByIp.set(ip, entry);
}

function clearLoginAttempts(ip) {
  loginAttemptsByIp.delete(ip);
}

// Manager-configurable per-role nav visibility (Settings → Tab visibility on
// the client) — the ONLY thing that decides which roles see which tab.
// Nothing overrides it (there used to be a hardcoded Product Expert
// allowlist stacked on top of this; removed per the manager's explicit
// request that this toggle be the sole authority). Dashboard/Check-In/
// Settings aren't here — see the identical comment on client/src/App.jsx's
// copy of this object for why. Sales Rep and Med Rep are independent
// columns, not a single "Rep" bucket — a rep who's both sees a tab if
// either column is checked (see isTabVisibleFor). Keep this object, and
// isTabVisibleFor below, byte-for-byte in sync with App.jsx's copy: one
// gates the nav button, the other gates the API route, and a mismatch
// between them would show a tab that 403s or hide one that works.
const DEFAULT_TAB_VISIBILITY = {
  performance: { manager: true, salesRep: false, medRep: false, supervisor: false },
  stock: { manager: true, salesRep: false, medRep: false, supervisor: false },
  expiry: { manager: true, salesRep: false, medRep: false, supervisor: false },
  orders: { manager: true, salesRep: false, medRep: false, supervisor: true },
  locations: { manager: true, salesRep: false, medRep: false, supervisor: true },
  cadence: { manager: true, salesRep: true, medRep: true, supervisor: true },
  knowledge: { manager: true, salesRep: false, medRep: false, supervisor: false },
  recall: { manager: true, salesRep: false, medRep: false, supervisor: false },
  training: { manager: true, salesRep: false, medRep: false, supervisor: false },
  samples: { manager: true, salesRep: false, medRep: true, supervisor: false },
  // Read-only aggregate report (see GET /api/medical-promotion-summary) —
  // open to the whole sales team by default, same as cadence.
  medicalPromotion: { manager: true, salesRep: true, medRep: true, supervisor: true },
};
// Reps.supplementStoresOnly/medRepOnly keep their original (now misleading)
// column names — they're really just "is a sales rep" / "is a med rep" tags
// (see the isSalesRep/isMedRep derivation near requireAuth), and neither set
// means uncategorized = counts as both. A rep who's ONLY a sales rep
// (supplementStoresOnly true, medRepOnly not) is excluded; supervisors don't
// do field visits themselves, so they're excluded regardless of either flag.
function isMedRepRow(r) {
  return r.isSupervisor !== "true" && (r.medRepOnly === "true" || r.supplementStoresOnly !== "true");
}

function isTabVisibleFor(tabVisibility, tabKey, role, isSupervisor, isSalesRep, isMedRep) {
  const v = (tabVisibility && tabVisibility[tabKey]) || DEFAULT_TAB_VISIBILITY[tabKey];
  if (!v) return false;
  if (role === "manager") return !!v.manager;
  if (isSupervisor) return !!v.supervisor;
  // Neither sales nor med flag set means this rep hasn't been categorized
  // yet — treated as full access, same convention as the customer-category
  // split (see requireAuth's comment on isSalesRep/isMedRep).
  if (!isSalesRep && !isMedRep) return !!v.salesRep || !!v.medRep;
  return (!!isSalesRep && !!v.salesRep) || (!!isMedRep && !!v.medRep);
}

// Settings reads go through db's own read cache (see getAllRowsRaw in
// sheetsDb.js), so calling this per-request to check live tab-visibility
// settings doesn't add real Sheets API load.
function requireTabAccess(tabKey) {
  return async (req, res, next) => {
    if (req.role === "manager") return next();
    try {
      const settings = parseSettings(await db.getSettings());
      if (isTabVisibleFor(settings.tabVisibility, tabKey, req.role, req.isSupervisor, req.isSalesRep, req.isMedRep)) return next();
    } catch (e) {
      logErr(e); // fail closed below on a settings-read error
    }
    res.status(403).json({ error: "Not available for your role." });
  };
}

const DEFAULT_SETTINGS = {
  slowThreshold: 15,
  repPhone: "",
  dailyTarget: 3,
  monthlyVisitTarget: 60,
  monthlyRevenueTarget: 10000,
  templates: defaultTemplates,
  // Manager Performance Management redesign — both manager-configurable,
  // never hard-coded in the math that reads them. qualityCallRequiredFields
  // names which Visits columns must be non-empty on a doctor visit for it to
  // count as a "Quality Call"; tierVisitFrequency is the expected in-person
  // visits/month per customer priority tier (A/B/C), used only by the new
  // Territory Coverage / frequency-compliance features — deliberately kept
  // separate from the existing day-based TIER_CADENCE (client/src/helpers.js)
  // so the already-shipped overdue-badge feature can't regress.
  qualityCallRequiredFields: ["reaction", "commitment", "callOutcome"],
  tierVisitFrequency: { A: { perMonth: 2 }, B: { perMonth: 1 }, C: { perMonth: 0.4 } },
  tabVisibility: DEFAULT_TAB_VISIBILITY,
  // Who last ran the Stock (Excel) import under Settings and when — the
  // import itself is now open to the manager or the Head of Sales (see
  // requireManagerOrSupervisor), so this is the audit trail that lets
  // either of them see who touched it last without granting the Head of
  // Sales any other Settings access.
  stockImportLastBy: "",
  stockImportLastAt: "",
  // Two doctor records can legitimately share an exact name (different real
  // people, different hospitals) — the duplicate finder would otherwise
  // nag about these forever, since it can't tell "entered twice by mistake"
  // apart from "two different doctors who happen to share a name" on its
  // own. Lowercase+trimmed names a manager has explicitly confirmed are the
  // SECOND kind — dismissed from that warning, nothing merged/removed.
  dismissedDuplicateDoctorNames: [],
};

// A saved tabVisibility JSON might predate a tab added to
// DEFAULT_TAB_VISIBILITY later — merge per-tab against the defaults instead
// of trusting the saved object to have every key, so a new tab defaults to
// its intended visibility instead of silently vanishing for everyone. Also
// migrates a tab saved under the old single "rep" column (from before Sales
// Rep/Med Rep were split apart) into both new columns at that same value,
// preserving whatever a manager had already explicitly configured.
function mergeTabVisibility(saved) {
  const merged = {};
  for (const tabKey of Object.keys(DEFAULT_TAB_VISIBILITY)) {
    const savedTab = saved && saved[tabKey];
    const migrated = savedTab && savedTab.rep !== undefined && savedTab.salesRep === undefined && savedTab.medRep === undefined
      ? { ...savedTab, salesRep: savedTab.rep, medRep: savedTab.rep }
      : savedTab;
    merged[tabKey] = { ...DEFAULT_TAB_VISIBILITY[tabKey], ...migrated };
  }
  return merged;
}

function parseSettings(raw) {
  return {
    slowThreshold: raw.slowThreshold !== undefined ? Number(raw.slowThreshold) : DEFAULT_SETTINGS.slowThreshold,
    repPhone: raw.repPhone !== undefined ? raw.repPhone : DEFAULT_SETTINGS.repPhone,
    dailyTarget: raw.dailyTarget !== undefined ? Number(raw.dailyTarget) : DEFAULT_SETTINGS.dailyTarget,
    monthlyVisitTarget:
      raw.monthlyVisitTarget !== undefined ? Number(raw.monthlyVisitTarget) : DEFAULT_SETTINGS.monthlyVisitTarget,
    monthlyRevenueTarget:
      raw.monthlyRevenueTarget !== undefined ? Number(raw.monthlyRevenueTarget) : DEFAULT_SETTINGS.monthlyRevenueTarget,
    templates: raw.templates ? JSON.parse(raw.templates) : DEFAULT_SETTINGS.templates,
    qualityCallRequiredFields: raw.qualityCallRequiredFields
      ? JSON.parse(raw.qualityCallRequiredFields) : DEFAULT_SETTINGS.qualityCallRequiredFields,
    tierVisitFrequency: raw.tierVisitFrequency
      ? JSON.parse(raw.tierVisitFrequency) : DEFAULT_SETTINGS.tierVisitFrequency,
    tabVisibility: raw.tabVisibility ? mergeTabVisibility(JSON.parse(raw.tabVisibility)) : DEFAULT_SETTINGS.tabVisibility,
    // The only year a manager can currently add/edit Stock Movement rows
    // for (see POST /api/stock-movement below) — every earlier year is
    // implicitly locked forever once this has moved past it. Not in
    // DEFAULT_SETTINGS (a static object computed once at module load) since
    // its correct fallback is "whichever year it actually is right now,"
    // not whatever year the server happened to boot in.
    stockMovementActiveYear: raw.stockMovementActiveYear !== undefined ? Number(raw.stockMovementActiveYear) : beirutDateParts(new Date()).year,
    stockImportLastBy: raw.stockImportLastBy !== undefined ? raw.stockImportLastBy : DEFAULT_SETTINGS.stockImportLastBy,
    stockImportLastAt: raw.stockImportLastAt !== undefined ? raw.stockImportLastAt : DEFAULT_SETTINGS.stockImportLastAt,
    dismissedDuplicateDoctorNames: raw.dismissedDuplicateDoctorNames
      ? JSON.parse(raw.dismissedDuplicateDoctorNames) : DEFAULT_SETTINGS.dismissedDuplicateDoctorNames,
  };
}

// Lightweight keyword tagger for visit notes — no external API, runs at save
// time so the manager's objection-themes chart has real data instead of a
// placeholder. First matching theme wins; empty string means no match.
const OBJECTION_KEYWORDS = [
  { tag: "Price / margin", words: ["price", "expensive", "cost", "margin", "discount", "cheaper", "afford"] },
  { tag: "Slow delivery", words: ["delivery", "late", "delay", "shipment", "arrived late", "backorder"] },
  { tag: "Competitor stocking", words: ["competitor", "already stocks", "other brand", "other supplier", "switched to"] },
  { tag: "Shelf space", words: ["shelf space", "no space", "shelf", "display space"] },
  { tag: "Payment terms", words: ["payment", "credit", "invoice", "payment terms", "due date", "overdue payment"] },
  { tag: "Side effects", words: ["side effect", "tolerability", "adverse"] },
  { tag: "Efficacy concerns", words: ["efficacy", "not effective", "doesn't work", "not working", "bioequivalence"] },
];

function classifyObjection(notes) {
  if (!notes) return "";
  const text = notes.toLowerCase();
  const hit = OBJECTION_KEYWORDS.find(({ words }) => words.some((w) => text.includes(w)));
  return hit ? hit.tag : "";
}
// A rep can now pick the objection tag explicitly (Check-In's "Objection (if
// any)" dropdown) instead of relying solely on the auto-classifier above.
// Resolve it to one of the exact same tag strings the classifier already
// produces — no separate taxonomy — so manually and auto-tagged visits
// aggregate together identically in the Performance tab.
const KNOWN_OBJECTION_TAGS = new Set(OBJECTION_KEYWORDS.map((o) => o.tag));
function resolveObjectionTag(manualTag, notes) {
  const trimmed = typeof manualTag === "string" ? manualTag.trim() : "";
  if (trimmed && KNOWN_OBJECTION_TAGS.has(trimmed)) return trimmed;
  return classifyObjection(notes);
}
const OBJECTION_RESOLUTION_VALUES = new Set(["Resolved", "Partially addressed", "Unresolved"]);
function sanitizeObjectionResolution(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return OBJECTION_RESOLUTION_VALUES.has(trimmed) ? trimmed : "";
}

// ---------- Doctor-visit redesign: structured field allow-lists ----------
// Mirrors the option lists the client offers a rep — an unrecognized code
// (a stale client build, a hand-crafted request) is silently dropped to ""
// rather than rejecting the save, same tone as everywhere else in this file
// that a field is "never forced."
const DOCTOR_VISIT_OBJECTIVE_CODES = new Set([
  "introduce_product", "identify_needs", "address_price_objection", "secure_trial", "follow_up_commitment", "other",
]);
const DOCTOR_NEED_CODES = new Set([
  "patient_compliance", "efficacy", "tolerability", "convenience", "price", "availability", "patient_acceptance", "other",
]);
const DOCTOR_REACTION_CODES = new Set(["interested", "neutral", "concerned", "no_discussion"]);
const DOCTOR_CONCERN_CODES = new Set([
  "price", "evidence", "competitor", "availability", "patient_acceptance", "safety", "other",
]);
const DOCTOR_COMMITMENT_CODES = new Set([
  "will_try", "will_consider", "will_review", "requested_follow_up", "no_commitment", "other",
]);
const DOCTOR_CALL_OUTCOME_CODES = new Set(["positive", "neutral", "difficult"]);
const DOCTOR_NEXT_ACTION_CODES = new Set([
  "follow_up", "send_info", "resolve_objection", "check_pharmacy_stock", "discuss_another_product", "no_followup_needed",
]);
const TODAYS_OBJECTIVE_LABELS = {
  introduce_product: "Introduce a product", identify_needs: "Identify needs",
  address_price_objection: "Address price objection", secure_trial: "Secure patient trial",
  follow_up_commitment: "Follow up on previous commitment", other: "Other",
};
const DOCTOR_COMMITMENT_LABELS = {
  will_try: "Will try with appropriate patients", will_consider: "Will consider prescribing",
  will_review: "Will review information", requested_follow_up: "Requested follow-up",
  no_commitment: "No commitment", other: "Other",
};
const DOCTOR_NEXT_ACTION_LABELS = {
  follow_up: "Follow up with doctor", send_info: "Send information", resolve_objection: "Resolve objection",
  check_pharmacy_stock: "Check pharmacy stock", discuss_another_product: "Discuss another product",
  no_followup_needed: "No follow-up needed",
};

// Extracts the doctor-visit structured fields from a request body, coercing
// every enum-like field against its allow-list and never throwing — used by
// both POST /api/visits and PATCH /api/visits/:id so the two routes can't
// drift on what's accepted.
function sanitizeDoctorVisitFields(body) {
  const objective = DOCTOR_VISIT_OBJECTIVE_CODES.has(body.objective) ? body.objective : "";
  const doctorNeeds = Array.isArray(body.doctorNeeds) ? body.doctorNeeds.filter((n) => DOCTOR_NEED_CODES.has(n)) : [];
  const reaction = DOCTOR_REACTION_CODES.has(body.reaction) ? body.reaction : "";
  const concern = reaction === "concerned" && DOCTOR_CONCERN_CODES.has(body.concern) ? body.concern : "";
  const doctorInsight = typeof body.doctorInsight === "string" ? body.doctorInsight.trim() : "";
  const commitment = DOCTOR_COMMITMENT_CODES.has(body.commitment) ? body.commitment : "";
  const patientsToTryNum = Number(body.patientsToTry);
  const patientsToTry = commitment === "will_try" && Number.isInteger(patientsToTryNum) && patientsToTryNum >= 0 ? patientsToTryNum : "";
  const callOutcome = DOCTOR_CALL_OUTCOME_CODES.has(body.callOutcome) ? body.callOutcome : "";
  const keyLearning = typeof body.keyLearning === "string" ? body.keyLearning.trim() : "";
  const nextAction = DOCTOR_NEXT_ACTION_CODES.has(body.nextAction) ? body.nextAction : "";
  // Manager Performance Management redesign — quality-call planning fields.
  // All free text, all optional; only trimmed, never validated against an
  // allow-list (there's no fixed vocabulary for a treatment goal or a key
  // message the way there is for reaction/commitment/etc.).
  const treatmentGoal = typeof body.treatmentGoal === "string" ? body.treatmentGoal.trim() : "";
  const keyMessage = typeof body.keyMessage === "string" ? body.keyMessage.trim() : "";
  const plannedObjectionHandling = typeof body.plannedObjectionHandling === "string" ? body.plannedObjectionHandling.trim() : "";
  const plannedClose = typeof body.plannedClose === "string" ? body.plannedClose.trim() : "";
  const buyingMotive = typeof body.buyingMotive === "string" ? body.buyingMotive.trim() : "";
  const customerComments = typeof body.customerComments === "string" ? body.customerComments.trim() : "";
  return {
    objective, doctorNeeds, reaction, concern, doctorInsight, commitment, patientsToTry, callOutcome, keyLearning, nextAction,
    treatmentGoal, keyMessage, plannedObjectionHandling, plannedClose, buyingMotive, customerComments,
  };
}
const DOCTOR_VISIT_FIELD_NAMES = [
  "objective", "doctorNeeds", "reaction", "concern", "doctorInsight", "commitment", "patientsToTry",
  "callOutcome", "keyLearning", "nextAction",
  "treatmentGoal", "keyMessage", "plannedObjectionHandling", "plannedClose", "buyingMotive", "customerComments",
];

// Interaction Type — required on every new visit going forward (Manager
// Performance Management redesign). A visit row with "" for this column
// predates the field entirely and is always treated as "in_person" for KPI
// math, since that's the only kind of visit the app could log before this.
const INTERACTION_TYPE_CODES = new Set(["in_person", "phone", "whatsapp", "video", "other"]);
const INTERACTION_TYPE_LABELS = {
  in_person: "In-person visit", phone: "Phone call", whatsapp: "WhatsApp / Message",
  video: "Video call", other: "Other", "": "Legacy / Not specified",
};
function effectiveInteractionType(visit) {
  // "" (legacy, pre-dates the field) counts as in_person for KPI purposes —
  // it always was one. Display code should still show the raw stored value
  // (via INTERACTION_TYPE_LABELS) so a legacy row reads "Legacy / Not
  // specified" rather than being silently relabeled "In-person visit."
  return visit.interactionType || "in_person";
}

// Generic, append-only audit-trail writer (Manager Performance Management
// redesign) — reused by every "record who changed what" requirement in the
// spec (rep targets, interaction-type corrections, customer reassignment,
// follow-up edits, manager notes). Never updates or deletes a prior row.
async function writeAuditLog({ entityType, entityId, field, oldValue, newValue, changedBy, reason, comments }) {
  await db.appendRow("AuditLog", {
    id: `al${crypto.randomUUID()}`,
    entityType, entityId, field,
    oldValue: oldValue === undefined || oldValue === null ? "" : String(oldValue),
    newValue: newValue === undefined || newValue === null ? "" : String(newValue),
    changedBy: changedBy || "",
    changedAt: new Date().toISOString(),
    reason: reason || "",
    comments: comments || "",
  });
}

function parseProduct(p) {
  return { ...p, qty: Number(p.qty) || 0, sold90: Number(p.sold90) || 0, price: Number(p.price) || 0 };
}

// Maps a normalized product name to both its lifetime movement total (every
// year ever uploaded) and its current-calendar-year-only total, so
// avgMonthlyMovementFor below can prefer the current year's own pace over a
// multi-year blend. Missing years just mean fewer months in the lifetime
// average, not zero — a product with only 2023+2025 data still gets a real
// average across those 24 months, it just doesn't include 2022/2024.
function buildMovementIndex(rows) {
  const currentYear = beirutDateParts(new Date()).year;
  const index = new Map();
  rows.forEach((r) => {
    const key = String(r.productName || "").trim().toLowerCase();
    if (!key) return;
    const entry = index.get(key) || { total: 0, count: 0, thisYearTotal: 0, thisYearCount: 0 };
    const qty = Number(r.qty) || 0;
    entry.total += qty;
    entry.count += 1;
    if (Number(r.year) === currentYear) {
      entry.thisYearTotal += qty;
      entry.thisYearCount += 1;
    }
    index.set(key, entry);
  });
  return index;
}

// This year's own uploaded months win whenever any exist for this product —
// even a single month in, it reflects how the product is actually moving
// right now, which a multi-year blend can mask (a product that sold well in
// 2023-2024 but has clearly slowed down in 2026 would otherwise still look
// "fine" because the older good years pull the average up). Only falls back
// to the full multi-year lifetime average when nothing has been uploaded
// for the current year yet, and to null (caller falls back to sold90) when
// this product has no Stock Movement history at all.
function avgMonthlyMovementFor(name, movementIndex) {
  const entry = movementIndex.get(String(name || "").trim().toLowerCase());
  if (!entry) return null;
  if (entry.thisYearCount > 0) return entry.thisYearTotal / entry.thisYearCount;
  if (entry.count > 0) return entry.total / entry.count;
  return null;
}

// Raw year-to-date figures (not an average, not blended with prior years) —
// "how many units have actually sold since Jan 1 of this year, and how many
// months of this year have been uploaded so far." Surfaced separately from
// avgMonthlyMovementFor so a manager can see the real sum behind the
// slow-mover/at-risk verdict, not just a derived percentage.
function ytdMovementFor(name, movementIndex) {
  const entry = movementIndex.get(String(name || "").trim().toLowerCase());
  if (!entry) return { ytdSold: 0, ytdMonthsReported: 0 };
  return { ytdSold: entry.thisYearTotal, ytdMonthsReported: entry.thisYearCount };
}

function parseOrder(o) {
  const total = Number(o.total) || 0;
  const items = JSON.parse(o.items || "[]");
  // Orders placed before this field existed have no netTotal stored —
  // treat their collected amount as the list total rather than 0.
  const netTotal = o.netTotal !== "" && o.netTotal !== undefined ? Number(o.netTotal) : total;
  // fullRetailValue/effectiveDiscountPct are NEVER stored — always derived
  // live from this order's own items + netTotal (see effectiveDiscount.js),
  // so every order (including every historical one, which this never
  // rewrites) reports a correct effective discount with no stored/derived
  // value to ever drift out of sync.
  const fullRetailValue = computeFullRetailValue(items);
  return {
    id: o.id,
    clientName: o.clientName,
    visitId: o.visitId || "",
    repName: o.repName || "",
    date: o.date,
    items,
    total,
    status: o.status || "confirmed",
    discountRate: o.discountRate !== "" && o.discountRate !== undefined ? Number(o.discountRate) : 0,
    netTotal,
    posEntered: o.posEntered === "true",
    posEnteredAt: o.posEnteredAt || "",
    posEnteredBy: o.posEnteredBy || "",
    offerApprovalDecidedBy: o.offerApprovalDecidedBy || "",
    offerApprovalDecidedAt: o.offerApprovalDecidedAt || "",
    fullRetailValue,
    // Rounded to 2 decimals for display — the 35% cap itself is always
    // enforced at order-save time against the full-precision value, never
    // this rounded one (see evaluatePromotionalCap).
    effectiveDiscountPct: Math.round(computeEffectiveDiscountPct(fullRetailValue, netTotal) * 100) / 100,
    hasPromotionalItems: hasPromotionalItems(items),
  };
}

function buildCleanOrderItems(items) {
  return (items || []).map((it) => ({
    productId: it.productId || "",
    name: String(it.name || "").trim(),
    qty: Number(it.qty) || 0,
    unitPrice: Number(it.unitPrice) || 0,
    isFree: !!it.isFree,
    originalPrice: Number(it.originalPrice) || 0,
    expiry: it.expiry || "",
    offerId: it.offerId || "",
    // Which independent offer INSTANCE this item belongs to on this order —
    // distinct from offerId (which promotion TYPE it is). Two separate
    // "BUY 7 GET 1 FREE" selections on the same order share one offerId but
    // get two different groupId values, so they validate independently
    // instead of being summed into one combined requirement. Items saved
    // before this field existed have no groupId; validateOfferGroups falls
    // back to one group per offerId for those, matching the only grouping
    // that ever existed for them.
    groupId: it.groupId || "",
  }));
}

// An order can carry several independent offers at once (e.g. 8 units under
// 7+1 plus 14 units under 12+2 plus plain items), so each item is tagged
// client-side with which offer group it belongs to ("" for regular/no-offer).
// Groups referencing an offer that isn't currently active are rejected
// outright (fail closed) rather than silently skipped. Returns an error
// string, or null if every group is valid. Shared by order creation and
// order editing so the two can never drift apart.
//
// This used to check ONLY the group's total submitted quantity against
// buyQty+getQty — which confirms the right number of PHYSICAL units are
// present, but says nothing about how many of them are priced as free. A
// client-side miscalculation (or a hand-crafted payload) could satisfy that
// check while marking every unit in the group isFree, undercharging the
// whole group instead of just its getQty units — exactly what "everything
// was too free" on a 12+2/14+2 order looks like from a rep's side. The
// checks below close that gap: every unit marked free must actually be
// priced at 0 (never trusting the client's isFree/unitPrice pair beyond
// that), and the free COUNT is right.
//
// Grouping key for the QUANTITY check is groupId (one specific offer
// INSTANCE on this order) — two independent instances of the same
// promotion must each independently total exactly buyQty+getQty; one
// instance can never borrow units from another to "complete" itself. Items
// with no groupId (saved before it existed) fall back to one group per
// offerId, exactly matching the only grouping those older orders ever had.
//
// The free-COUNT check, though, is done per offerId (the promotion type),
// not per groupId — when the SAME promotion is picked 2+ times, the client
// pools those instances' free-item selection together (picking whichever
// product across the combined pool is closest to the combined average
// price — see applyOfferToItems/promotionFamilies client-side), so one
// instance can legitimately end up with 0 free units while another carries
// more than its own getQty. What must always be exactly right is the TOTAL
// free count for that promotion across every instance of it on this order.
async function validateOfferGroups(cleanItems) {
  const offerRows = await db.getAllRows("Offers");
  // Looked up by id across ALL offers, not just currently-active ones — an
  // offer being deactivated/expired doesn't change its buy/get requirement,
  // it just hides it from NEW selection. Editing an order that still
  // contains items from that offer must keep enforcing the same rule the
  // order was originally saved under, not silently stop checking. Only a
  // fully DELETED offer row has nothing left to validate against.
  const offerById = new Map(offerRows.map(parseOffer).map((o) => [o.id, o]));
  const itemsWithOffers = cleanItems.filter((it) => it.offerId);
  const groupKeyOf = (it) => it.groupId || `legacy-${it.offerId}`;
  const groupKeys = [...new Set(itemsWithOffers.map(groupKeyOf))];

  for (const groupKey of groupKeys) {
    const groupItems = itemsWithOffers.filter((it) => groupKeyOf(it) === groupKey);
    const offer = offerById.get(groupItems[0].offerId);
    if (!offer) continue; // offer row was deleted entirely — nothing to validate against
    const groupQty = groupItems.reduce((sum, it) => sum + it.qty, 0);
    const required = offer.buyQty + offer.getQty;
    if (groupQty !== required) {
      return `${offer.label} requires exactly ${required} units. This order currently has ${groupQty} units assigned to it. Please adjust the quantities to ${required} units to continue.`;
    }
    const mispricedFreeItem = groupItems.find((it) => it.isFree && it.unitPrice !== 0);
    if (mispricedFreeItem) {
      return `${offer.label}: "${mispricedFreeItem.name}" is marked free but isn't priced at 0. Please re-add this offer's items so pricing is recalculated correctly.`;
    }
  }

  const offerIds = [...new Set(itemsWithOffers.map((it) => it.offerId))];
  for (const offerId of offerIds) {
    const offer = offerById.get(offerId);
    if (!offer) continue;
    const familyItems = itemsWithOffers.filter((it) => it.offerId === offerId);
    const instanceCount = new Set(familyItems.map(groupKeyOf)).size;
    const expectedFree = offer.getQty * instanceCount;
    const actualFree = familyItems.filter((it) => it.isFree).reduce((sum, it) => sum + it.qty, 0);
    if (actualFree !== expectedFree) {
      return `${offer.label} should give exactly ${expectedFree} free unit${expectedFree === 1 ? "" : "s"} across its ${instanceCount} instance${instanceCount === 1 ? "" : "s"} on this order — this order has ${actualFree} marked free. Please re-add this offer's items so the free quantity is recalculated correctly.`;
    }
  }
  return null;
}

function posEntryButtons(orderId) {
  return {
    inline_keyboard: [[
      { text: "✅ Entered in POS", callback_data: `posenter:${orderId}` },
      { text: "⏳ Not yet", callback_data: `posnotyet:${orderId}` },
    ]],
  };
}

// The Head of Sales doesn't use the in-app "Pending POS" list, so every
// order (new or edited) is pushed to his Telegram with the figures he needs
// plus one-tap buttons — this is his only real workflow for confirming POS
// entry. Fire-and-forget: a missing/unlinked supervisor or a Telegram outage
// should never block the order itself.
function notifySupervisorOrderTelegram(order, cleanItems, total, discountRate, netTotal, headline) {
  db.getAllRows("Reps").then((reps) => {
    const supervisor = reps.find((r) => r.isSupervisor === "true" && r.telegramChatId);
    if (!supervisor) return;
    const itemLines = cleanItems.map((it) => `• ${escapeHtml(it.name)} × ${it.qty}${it.isFree ? " (free)" : ""}`).join("\n");
    const msg = `${headline} <b>${escapeHtml(order.clientName)}</b>\nRep: ${escapeHtml(order.repName || "")}\n${itemLines}\n\nList total: ${total.toFixed(2)}\nDiscount: ${discountRate}%\nCollected: <b>${netTotal.toFixed(2)}</b>`;
    telegram.sendMessage(supervisor.telegramChatId, msg, posEntryButtons(order.id)).catch((e) => console.error("order telegram notify failed", e));
  }).catch((e) => console.error("order telegram notify failed", e));
}

function offerApprovalButtons(orderId) {
  return {
    inline_keyboard: [[
      { text: "✅ Accept offer", callback_data: `offerappr:${orderId}` },
      { text: "🚫 Reject", callback_data: `offerrej:${orderId}` },
    ]],
  };
}

// An order using an offer more generous than the "7+1" ceiling (see
// offerEligibility.js) is saved as "pending_offer_approval", never
// rejected outright — the Head of Sales gets an actionable Telegram
// message (the only real workflow he uses, same as
// notifySupervisorOrderTelegram above); the manager gets a separate,
// purely informational heads-up (push + Telegram) at the same moment,
// since this is about keeping them aware, not asking them to act —
// that's the Head of Sales's job here. Purchase history is surfaced so
// whoever decides has real context, never as an automatic threshold.
async function notifyOfferApprovalNeeded(order, cleanItems, total, discountRate, netTotal, offerById) {
  try {
    const [reps, settings, allOrders] = await Promise.all([db.getAllRows("Reps"), db.getSettings(), db.getAllRows("Orders")]);
    const pastOrders = allOrders.filter((o) =>
      o.id !== order.id && o.status === "confirmed" &&
      String(o.clientName || "").toLowerCase().trim() === String(order.clientName || "").toLowerCase().trim());
    const pastOrderCount = pastOrders.length;
    const pastTotalCollected = pastOrders.reduce((sum, o) => sum + (Number(o.netTotal) || 0), 0);
    const historyLine = pastOrderCount > 0
      ? `History: ${pastOrderCount} past order${pastOrderCount === 1 ? "" : "s"}, ${pastTotalCollected.toFixed(2)} total collected.`
      : "History: no past orders — a new customer.";
    const flaggedOfferLabels = [...new Set(
      cleanItems.filter((it) => it.offerId && offerById.has(it.offerId) && offerRequiresApproval(offerById.get(it.offerId)))
        .map((it) => offerById.get(it.offerId).label)
    )].join(", ") || "A promotional offer";
    const itemLines = cleanItems.map((it) => `• ${escapeHtml(it.name)} × ${it.qty}${it.isFree ? " (free)" : ""}`).join("\n");
    const msg = `🔔 <b>${escapeHtml(flaggedOfferLabels)}</b> on an order for <b>${escapeHtml(order.clientName)}</b> is more generous than the standard ceiling — needs your sign-off.\nRep: ${escapeHtml(order.repName || "")}\n${itemLines}\n\nList total: ${total.toFixed(2)}\nAdditional discount: ${discountRate}%\nCollected: <b>${netTotal.toFixed(2)}</b>\n${historyLine}`;

    const supervisor = reps.find((r) => r.isSupervisor === "true" && r.telegramChatId);
    if (supervisor) {
      await telegram.sendMessage(supervisor.telegramChatId, msg, offerApprovalButtons(order.id)).catch((e) => console.error("offer approval telegram (supervisor) failed", e));
    }
    if (settings.managerTelegramChatId) {
      await telegram.sendMessage(settings.managerTelegramChatId, `ℹ️ FYI, awaiting Head of Sales sign-off:\n${msg}`).catch((e) => console.error("offer approval telegram (manager) failed", e));
    }
    notifyManagers({ title: "High-discount offer needs sign-off", body: `${order.clientName} — ${flaggedOfferLabels}, awaiting Head of Sales approval`, url: "/" }).catch(() => {});
  } catch (e) {
    console.error("notifyOfferApprovalNeeded failed", e);
  }
}

// Shared resolution path for the Head of Sales's decision, whether made
// in-app (approve-offer/reject-offer endpoints) or via the Telegram
// Accept/Reject buttons — same status transition and side effects either
// way. Idempotent: a second decision on an already-resolved order is a
// no-op, same pattern as the existing deletion-request flow.
async function resolveOfferApproval(orderId, decision, decidedBy) {
  const orders = await db.getAllRows("Orders");
  const order = orders.find((o) => o.id === orderId);
  if (!order) return { ok: false, notFound: true };
  if (order.status !== "pending_offer_approval") return { ok: false, alreadyHandled: true, order };

  const patch = {
    status: decision === "approve" ? "confirmed" : "offer_rejected",
    offerApprovalDecidedBy: decidedBy || "",
    offerApprovalDecidedAt: new Date().toISOString(),
  };
  await db.updateRowById("Orders", orderId, patch);
  const updated = { ...order, ...patch };

  const cleanItems = JSON.parse(order.items || "[]");
  const total = Number(order.total) || 0;
  const discountRate = order.discountRate !== "" && order.discountRate !== undefined ? Number(order.discountRate) : 0;
  const netTotal = order.netTotal !== "" && order.netTotal !== undefined ? Number(order.netTotal) : total;

  if (decision === "approve") {
    notifyManagers({ title: "Offer approved", body: `${order.clientName} — order confirmed by Head of Sales`, url: "/" }).catch(() => {});
    notifySupervisorOrderTelegram(updated, cleanItems, total, discountRate, netTotal, "✅ Offer approved — new order:");
  } else {
    notifyManagers({ title: "Offer rejected", body: `${order.clientName} — offer rejected by Head of Sales`, url: "/" }).catch(() => {});
  }
  if (order.repName) {
    notifyRep(order.repName, {
      title: decision === "approve" ? "Offer approved" : "Offer rejected",
      body: decision === "approve"
        ? `Your order for ${order.clientName} was approved and is now confirmed.`
        : `Your order for ${order.clientName} was rejected — the offer needs revising.`,
      url: "/",
    }).catch(() => {});
  }
  return { ok: true, order: updated };
}

function parseOffer(o) {
  return {
    id: o.id,
    label: o.label,
    buyQty: Number(o.buyQty) || 0,
    getQty: Number(o.getQty) || 0,
    expiresAt: o.expiresAt || "",
    active: o.active !== "false",
  };
}

// --- Training videos (Cloudflare R2) --------------------------------------
// The video files themselves live only in a private Cloudflare R2 bucket —
// never in GitHub, Render, or this app's own database. Only the object's
// key (its filename/path in the bucket) is stored. R2 is S3-compatible, so
// signed URLs are generated with the standard AWS SDK against Cloudflare's
// R2 endpoint — no Cloudflare Stream subscription needed.
const R2_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME;
// A playback URL is only ever handed to a logged-in employee's own browser
// for one sitting, never persisted or shared — 4 hours comfortably covers
// watching a short video plus the quiz without being a standing, reusable
// link. Reopening the tab later just signs a fresh one.
const TRAINING_PLAYBACK_TOKEN_TTL_SECONDS = 4 * 60 * 60;

let r2Client = null;
function getR2Client() {
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
    throw new Error("R2 isn't configured — set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.");
  }
  if (!r2Client) {
    r2Client = new S3Client({
      region: "auto",
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    });
  }
  return r2Client;
}

// Confirms the pasted object key is real before saving it — catches a typo
// in the admin form immediately instead of only surfacing it the first time
// an employee tries to watch.
async function verifyR2ObjectExists(key) {
  if (!R2_BUCKET_NAME) throw new Error("R2 isn't configured — set R2_BUCKET_NAME.");
  const client = getR2Client();
  try {
    await client.send(new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
  } catch (e) {
    if (e.name === "NotFound" || e.$metadata?.httpStatusCode === 404) {
      throw new Error(`No object named "${key}" was found in the R2 bucket. Check the file name matches exactly what you uploaded.`);
    }
    throw e;
  }
}

// Presigned R2 URLs are computed locally (AWS SigV4 over the object key +
// expiry) — no network round-trip to Cloudflare needed to mint one, unlike
// Stream's token API.
async function createTrainingPlaybackUrl(video) {
  if (!R2_BUCKET_NAME) throw new Error("R2 isn't configured — set R2_BUCKET_NAME.");
  const client = getR2Client();
  const command = new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: video.r2ObjectKey });
  const url = await getSignedUrl(client, command, { expiresIn: TRAINING_PLAYBACK_TOKEN_TTL_SECONDS });
  return { url, expiresAt: Date.now() + TRAINING_PLAYBACK_TOKEN_TTL_SECONDS * 1000 };
}

// --- Product Expert: Certifications + Rep Q&A document storage -----------
// Unlike Training Videos (which requires a manager to paste an already-
// uploaded R2 key), Certifications and Rep Q&A answer attachments are
// uploaded directly from the app, so this is the first genuinely new
// write-path into R2 in this codebase. Kept deliberately small: one memory-
// buffered multer instance (files never touch disk) feeding one generic
// PutObjectCommand helper, reused by both features rather than duplicated.
const uploadDocument = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === "application/pdf" || file.mimetype.startsWith("image/")) return cb(null, true);
    cb(new Error("Only PDF or image files are allowed."));
  },
});

async function uploadObjectToR2(buffer, key, contentType) {
  if (!R2_BUCKET_NAME) throw new Error("R2 isn't configured — set R2_BUCKET_NAME.");
  const client = getR2Client();
  await client.send(new PutObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key, Body: buffer, ContentType: contentType }));
}

// Short-TTL, inline-disposition presigned URL — the ONLY way a document's
// bytes are ever reachable. ResponseContentDisposition: "inline" stops the
// browser from auto-downloading it (vs. Training's video playback URL,
// which needs no such header since a <video> tag never triggers a save).
// 15 minutes is enough to open and read one document in the in-app viewer;
// reopening it fetches a fresh URL rather than reusing a long-lived one.
const DOCUMENT_VIEW_TOKEN_TTL_SECONDS = 15 * 60;
async function createDocumentViewUrl(key) {
  if (!R2_BUCKET_NAME) throw new Error("R2 isn't configured — set R2_BUCKET_NAME.");
  const client = getR2Client();
  const command = new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key, ResponseContentDisposition: "inline" });
  const url = await getSignedUrl(client, command, { expiresIn: DOCUMENT_VIEW_TOKEN_TTL_SECONDS });
  return { url, expiresAt: Date.now() + DOCUMENT_VIEW_TOKEN_TTL_SECONDS * 1000 };
}

// For client code that needs the actual pixel bytes (jsPDF.addImage, the
// Mobile Card canvas composite, "Download images") rather than just
// displaying the picture — a plain <img src="presignedUrl"> renders fine
// with no CORS involved, but a cross-origin fetch() of that same URL
// (the only way to pull it into a data URL or canvas) can be silently
// blocked by the R2 bucket's own CORS policy, which this app has no way to
// configure from here. Fetching the object server-side and streaming the
// bytes back same-origin sidesteps that: a server-to-R2 read is never
// subject to a browser's CORS rules at all.
async function fetchR2ObjectBuffer(key) {
  if (!R2_BUCKET_NAME) throw new Error("R2 isn't configured — set R2_BUCKET_NAME.");
  const client = getR2Client();
  const result = await client.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key }));
  const chunks = [];
  for await (const chunk of result.Body) chunks.push(chunk);
  return { buffer: Buffer.concat(chunks), contentType: result.ContentType || "application/octet-stream" };
}

function sanitizeFilename(name) {
  return String(name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 150);
}

function parseCertification(c) {
  return {
    id: c.id, brand: c.brand, level: c.level, certificationType: c.certificationType,
    productId: c.productId || "", productName: c.productName || "",
    documentName: c.documentName || "", documentMimeType: c.documentMimeType || "",
    title: c.title, description: c.description || "",
    issueDate: c.issueDate || "", expiryDate: c.expiryDate || "",
    createdBy: c.createdBy, createdAt: c.createdAt,
  };
}

function parseRepQuestion(q) {
  return {
    id: q.id, question: q.question, productName: q.productName || "", brand: q.brand || "", category: q.category || "",
    askedBy: q.askedBy, askedAt: q.askedAt, status: q.status,
    answer: q.answer || "", answerDocumentName: q.answerDocumentName || "", answerDocumentMimeType: q.answerDocumentMimeType || "",
    answeredBy: q.answeredBy || "", answeredAt: q.answeredAt || "",
  };
}

// imageKey is left out of every response — same "raw R2 key never reaches
// the client" rule as parseCertification/parseRepQuestion. A viewer only
// ever gets a presigned image-url.
function parseRecallFeature(f) {
  return {
    id: f.id, categoryId: f.categoryId, productId: f.productId || "", productName: f.productName || "",
    title: f.title, description: f.description || "",
    hasImage: !!f.imageKey, imageName: f.imageName || "", imageMimeType: f.imageMimeType || "",
    isKeyDifferentiator: f.isKeyDifferentiator === "true",
    createdBy: f.createdBy, createdAt: f.createdAt, updatedBy: f.updatedBy || "", updatedAt: f.updatedAt || "",
  };
}

function parseRecallBenefit(b) {
  return {
    id: b.id, categoryId: b.categoryId, productId: b.productId || "", productName: b.productName || "",
    featureIds: b.featureIds ? b.featureIds.split(",").map((s) => s.trim()).filter(Boolean) : [],
    title: b.title, description: b.description || "",
    isKeyDifferentiator: b.isKeyDifferentiator === "true",
    createdBy: b.createdBy, createdAt: b.createdAt, updatedBy: b.updatedBy || "", updatedAt: b.updatedAt || "",
  };
}

function parseRecallUsp(u) {
  if (!u) return null;
  return {
    id: u.id, categoryId: u.categoryId, text: u.text, status: u.status,
    suggestedBy: u.suggestedBy || "", suggestedAt: u.suggestedAt || "",
    approvedBy: u.approvedBy || "", approvedAt: u.approvedAt || "",
  };
}

function parseRecallProductAdvantage(a) {
  return {
    id: a.id, categoryId: a.categoryId, feature: a.feature || "", benefit: a.benefit || "",
    productIds: a.productIds ? a.productIds.split(",").map((s) => s.trim()).filter(Boolean) : [],
    isKeyDifferentiator: a.isKeyDifferentiator === "true",
    createdBy: a.createdBy, createdAt: a.createdAt, updatedBy: a.updatedBy || "", updatedAt: a.updatedAt || "",
  };
}

// Pure transform (no I/O) so it's directly trace-testable: converts a
// category's old Feature/Benefit rows into the new unified Advantage shape.
// A Benefit that links one or more Features produces ONE Advantage per
// linked feature — materializing each real edge of that many-to-many as its
// own row, which preserves every real relationship without inventing one.
// A Benefit with no linked feature, or a Feature no Benefit ever linked to,
// becomes its own standalone Advantage. Old title+description fields join
// into the new single feature/benefit text fields — nothing is dropped.
function buildMigratedAdvantages(categoryId, categoryFeatures, categoryBenefits) {
  const now = new Date().toISOString();
  const combineText = (title, description) => [title, description].filter(Boolean).join(": ");
  const featureById = new Map(categoryFeatures.map((f) => [f.id, f]));
  const consumedFeatureIds = new Set();
  const advantages = [];

  categoryBenefits.forEach((b) => {
    const featureIds = b.featureIds ? b.featureIds.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const linkedFeatures = featureIds.map((id) => featureById.get(id)).filter(Boolean);
    if (linkedFeatures.length > 0) {
      linkedFeatures.forEach((f) => {
        consumedFeatureIds.add(f.id);
        const productIds = [...new Set([f.productId, b.productId].filter(Boolean))];
        advantages.push({
          id: `rpa${crypto.randomUUID()}`, categoryId,
          feature: combineText(f.title, f.description), benefit: combineText(b.title, b.description),
          productIds: productIds.join(","),
          isKeyDifferentiator: (f.isKeyDifferentiator === "true" || b.isKeyDifferentiator === "true") ? "true" : "",
          createdBy: b.createdBy || f.createdBy || "Migration", createdAt: now, updatedBy: "", updatedAt: "",
        });
      });
    } else {
      advantages.push({
        id: `rpa${crypto.randomUUID()}`, categoryId,
        feature: "", benefit: combineText(b.title, b.description),
        productIds: b.productId || "",
        isKeyDifferentiator: b.isKeyDifferentiator === "true" ? "true" : "",
        createdBy: b.createdBy || "Migration", createdAt: now, updatedBy: "", updatedAt: "",
      });
    }
  });

  categoryFeatures.forEach((f) => {
    if (consumedFeatureIds.has(f.id)) return;
    advantages.push({
      id: `rpa${crypto.randomUUID()}`, categoryId,
      feature: combineText(f.title, f.description), benefit: "",
      productIds: f.productId || "",
      isKeyDifferentiator: f.isKeyDifferentiator === "true" ? "true" : "",
      createdBy: f.createdBy || "Migration", createdAt: now, updatedBy: "", updatedAt: "",
    });
  });

  return advantages;
}

// Runs once per category, ever — guarded by whether any RecallProductAdvantages
// row already exists for it. RecallProductFeatures/RecallProductBenefits are
// never written to or deleted by this; they stay as permanent, inspectable
// history in Google Sheets.
async function ensureProductAdvantagesMigrated(categoryId, categoryFeatures, categoryBenefits, existingAdvantagesForCategory) {
  if (existingAdvantagesForCategory.length > 0) return existingAdvantagesForCategory;
  if (categoryFeatures.length === 0 && categoryBenefits.length === 0) return [];
  const migrated = buildMigratedAdvantages(categoryId, categoryFeatures, categoryBenefits);
  for (const row of migrated) {
    await db.appendRow("RecallProductAdvantages", row);
  }
  return migrated;
}

function validateTrainingQuiz(quiz) {
  if (!Array.isArray(quiz) || quiz.length === 0) return "quiz must be a non-empty array";
  for (let i = 0; i < quiz.length; i++) {
    const q = quiz[i];
    if (!q || typeof q !== "object") return `quiz[${i}] must be an object`;
    if (!q.question || typeof q.question !== "string") return `quiz[${i}] is missing a question`;
    if (q.type === "scenario") {
      if (!q.model_answer || typeof q.model_answer !== "string") return `quiz[${i}] (scenario) is missing model_answer`;
    } else if (q.type === "multiple_choice") {
      if (!Array.isArray(q.options) || q.options.length < 2) return `quiz[${i}] (multiple_choice) needs at least 2 options`;
      if (!Number.isInteger(q.correct_answer) || q.correct_answer < 0 || q.correct_answer >= q.options.length) {
        return `quiz[${i}] (multiple_choice) correct_answer must be a valid index into options`;
      }
    } else {
      return `quiz[${i}] has an unknown type "${q.type}" — expected "scenario" or "multiple_choice"`;
    }
  }
  return null;
}

// r2ObjectKey is left out of every response by default — reps only ever
// get a short-lived signed playback URL, never the raw bucket key. A
// manager editing a video is the one exception (includeR2Key), since they
// need to see/change which file a video points to.
function parseTrainingVideo(v, { includeQuiz = false, includeR2Key = false } = {}) {
  const out = { id: v.id, title: v.title, createdAt: v.createdAt };
  if (includeQuiz) {
    try { out.quiz = JSON.parse(v.quiz || "[]"); } catch { out.quiz = []; }
  }
  if (includeR2Key) out.r2ObjectKey = v.r2ObjectKey;
  return out;
}

function parseTrainingProgress(p) {
  let quizResponses = [];
  try { quizResponses = JSON.parse(p.quizResponses || "[]"); } catch { quizResponses = []; }
  return { id: p.id, employeeId: p.employeeId, videoId: p.videoId, completedAt: p.completedAt, quizResponses };
}

function parseTrainingStudy(s) {
  return { id: s.id, title: s.title, url: s.url, notes: s.notes || "", createdAt: s.createdAt, nutrient: s.nutrient || "", createdBy: s.createdBy || "", ingredientId: s.ingredientId || "" };
}

function parsePunch(p) {
  const coords = p.coordsLat && p.coordsLng ? { lat: p.coordsLat, lng: p.coordsLng } : null;
  return {
    id: p.id, repName: p.repName, type: p.type, time: p.time, coords,
    auto: p.auto === "true",
    confirmed: p.confirmed === "true",
  };
}

function parseVisit(v) {
  const coords = v.coordsLat && v.coordsLng ? { lat: v.coordsLat, lng: v.coordsLng } : null;
  let mentionedItems = [];
  if (v.itemsMentioned) {
    try { mentionedItems = JSON.parse(v.itemsMentioned); } catch { mentionedItems = []; }
  }
  let doctorNeeds = [];
  if (v.doctorNeeds) {
    try { doctorNeeds = JSON.parse(v.doctorNeeds); } catch { doctorNeeds = []; }
  }
  return {
    id: v.id, client: v.client, notes: v.notes, coords, time: v.time, repName: v.repName || "",
    mentionedItems, objectionTag: v.objectionTag || "",
    // Doctor-visit redesign fields — always "" / [] / null on a pharmacy
    // visit or any visit that predates this change.
    objective: v.objective || "", doctorNeeds, reaction: v.reaction || "", concern: v.concern || "",
    doctorInsight: v.doctorInsight || "", commitment: v.commitment || "",
    patientsToTry: v.patientsToTry !== "" && v.patientsToTry != null && !Number.isNaN(Number(v.patientsToTry)) ? Number(v.patientsToTry) : null,
    callOutcome: v.callOutcome || "", keyLearning: v.keyLearning || "", nextAction: v.nextAction || "",
    // Manager Performance Management redesign fields — "" on any visit that
    // predates this change (see effectiveInteractionType for the KPI
    // fallback rule on interactionType specifically).
    interactionType: v.interactionType || "",
    locationVerified: v.locationVerified === "true" ? true : v.locationVerified === "false" ? false : null,
    distanceFromCustomerKm: v.distanceFromCustomerKm !== "" && v.distanceFromCustomerKm != null && !Number.isNaN(Number(v.distanceFromCustomerKm)) ? Number(v.distanceFromCustomerKm) : null,
    treatmentGoal: v.treatmentGoal || "", keyMessage: v.keyMessage || "",
    plannedObjectionHandling: v.plannedObjectionHandling || "", plannedClose: v.plannedClose || "",
    buyingMotive: v.buyingMotive || "", customerComments: v.customerComments || "",
    objectionResolution: v.objectionResolution || "", objectionNotes: v.objectionNotes || "",
    specialty: v.specialty || "", area: v.area || "",
    notesSummary: v.notesSummary || "", itemsSummary: v.itemsSummary || "",
  };
}
// Same formula as haversineKm in client/src/helpers.js — used here to check
// a check-in's GPS against the pharmacy's own saved location, so a mismatch
// gets flagged to the manager immediately instead of only being visible if
// someone happens to look at the Locations tab later.
function haversineKmServer(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const LOCATION_MISMATCH_KM = 1;

async function geocodeAddress(address) {
  if (!address || !process.env.GOOGLE_MAPS_SERVER_KEY) return null;
  try {
    const query = encodeURIComponent(`${address}, Lebanon`);
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${query}&key=${process.env.GOOGLE_MAPS_SERVER_KEY}`;
    const res = await fetch(url);
    const data = await res.json();
    if (data.status === "OK" && data.results[0]) {
      const { lat, lng } = data.results[0].geometry.location;
      return { lat, lng };
    }
    console.warn(`Geocoding failed for "${address}": ${data.status}`);
    return null;
  } catch (e) {
    console.error("geocodeAddress error", e.message);
    return null;
  }
}
function visitToRow(v) {
  return {
    id: v.id,
    client: v.client,
    notes: v.notes || "",
    coordsLat: v.coords ? v.coords.lat : "",
    coordsLng: v.coords ? v.coords.lng : "",
    time: v.time,
    repName: v.repName || "",
    itemsMentioned: v.mentionedItems && v.mentionedItems.length ? JSON.stringify(v.mentionedItems) : "",
    objectionTag: v.objectionTag || "",
    objective: v.objective || "",
    doctorNeeds: v.doctorNeeds && v.doctorNeeds.length ? JSON.stringify(v.doctorNeeds) : "",
    reaction: v.reaction || "", concern: v.concern || "", doctorInsight: v.doctorInsight || "",
    commitment: v.commitment || "", patientsToTry: v.patientsToTry ?? "",
    callOutcome: v.callOutcome || "", keyLearning: v.keyLearning || "", nextAction: v.nextAction || "",
    interactionType: v.interactionType || "",
    locationVerified: v.locationVerified === true ? "true" : v.locationVerified === false ? "false" : "",
    distanceFromCustomerKm: v.distanceFromCustomerKm ?? "",
    treatmentGoal: v.treatmentGoal || "", keyMessage: v.keyMessage || "",
    plannedObjectionHandling: v.plannedObjectionHandling || "", plannedClose: v.plannedClose || "",
    buyingMotive: v.buyingMotive || "", customerComments: v.customerComments || "",
    objectionResolution: v.objectionResolution || "", objectionNotes: v.objectionNotes || "",
    specialty: v.specialty || "", area: v.area || "",
    // Filled in by attachVisitSummaryColumns right before the row is
    // written — left blank here since they're derived from the fields
    // above, never independent inputs of their own.
    notesSummary: "", itemsSummary: "",
  };
}

app.get("/api/health", (req, res) => res.json({ ok: true }));

app.post("/api/login", async (req, res) => {
  try {
    const ip = req.ip;
    if (isLoginRateLimited(ip)) {
      return res.status(429).json({ error: "Too many attempts. Try again later." });
    }

    const { passcode } = req.body || {};
    const managerCode = process.env.MANAGER_PASSCODE;
    const legacyRepCode = process.env.REP_PASSCODE;

    if (managerCode && passcode === managerCode) {
      clearLoginAttempts(ip);
      setSessionCookie(res, signPayload("manager"), 60 * 60 * 24 * 30);
      return res.json({ ok: true, role: "manager" });
    }
    if (legacyRepCode && passcode === legacyRepCode) {
      clearLoginAttempts(ip);
      setSessionCookie(res, signPayload("rep|"), 60 * 60 * 24 * 30);
      return res.json({ ok: true, role: "rep", repName: "" });
    }

    const reps = await db.getAllRows("Reps");
    const matched = reps.find((r) => r.passcode === passcode);
    if (matched) {
      const isSupervisor = matched.isSupervisor === "true";
      // Stored Reps sheet columns keep their original names (supplementStoresOnly/
      // medRepOnly) — only what they mean to the rest of the app changed, from
      // "restricted to ONLY this one category" to "has this category" (combinable).
      // See requireAuth's comment for the full explanation.
      const isSalesRep = matched.supplementStoresOnly === "true";
      const isMedRep = matched.medRepOnly === "true";
      const flags = [isSupervisor ? "sup" : "", isSalesRep ? "ssonly" : "", isMedRep ? "docsonly" : ""].filter(Boolean).join(",");
      clearLoginAttempts(ip);
      setSessionCookie(res, signPayload(`rep|${encodeURIComponent(matched.name)}|${flags}`), 60 * 60 * 24 * 30);
      return res.json({ ok: true, role: "rep", repName: matched.name, isSupervisor, isSalesRep, isMedRep });
    }

    recordFailedLogin(ip);
    res.status(401).json({ error: "Incorrect passcode." });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/logout", (req, res) => {
  setSessionCookie(res, "", 0);
  res.json({ ok: true });
});

// Telegram calls this directly (no session cookie), so it must sit before the
// auth gate below. The secret-token header is how we confirm a request is
// genuinely from Telegram and not someone guessing the URL.
app.post("/api/telegram/webhook", async (req, res) => {
  res.sendStatus(200); // ack immediately; Telegram retries on anything else
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== TELEGRAM_WEBHOOK_SECRET) return;
  try {
    const update = req.body || {};
    if (update.message?.text?.startsWith("/start")) {
      const code = update.message.text.split(" ")[1];
      const chatId = String(update.message.chat.id);
      if (!code) return;
      const reps = await db.getAllRows("Reps");
      const rep = reps.find((r) => r.telegramLinkCode === code);
      if (rep) {
        await db.updateRowById("Reps", rep.id, { telegramChatId: chatId });
        await telegram.sendMessage(chatId, `You're linked, ${rep.name}! You'll get your monthly focus list here.`);
        return;
      }
      const settings = await db.getSettings();
      if (settings.managerTelegramLinkCode === code) {
        await db.setSettings({ managerTelegramChatId: chatId });
        await telegram.sendMessage(chatId, "Manager account linked! You'll get the monthly digest here for approval before it goes to reps.");
        return;
      }
      await telegram.sendMessage(chatId, "That link code wasn't recognized — generate a new one and try again.");
    } else if (update.message?.text) {
      await handleFollowUpTextReply(update.message);
    } else if (update.callback_query) {
      const data = update.callback_query.data || "";
      if (data.startsWith("fu")) {
        await handleFollowUpCallback(update.callback_query);
      } else if (data.startsWith("orddel") || data.startsWith("ordkeep")) {
        await handleOrderDeleteCallback(update.callback_query);
      } else if (data.startsWith("posenter") || data.startsWith("posnotyet")) {
        await handlePosEntryCallback(update.callback_query);
      } else if (data.startsWith("offerappr") || data.startsWith("offerrej")) {
        await handleOfferApprovalCallback(update.callback_query);
      } else if (data.startsWith("keeprep") || data.startsWith("changerep")) {
        await handleReassignmentCallback(update.callback_query);
      } else {
        await handleDigestCallback(update.callback_query);
      }
    }
  } catch (e) {
    console.error("telegram webhook error", e);
  }
});

app.use("/api", requireAuth);

// ---- Generic "anything changed" activity log (-> once-a-day digest) ----
// Used to send a Telegram message immediately on every mutating request;
// the manager asked for one 10pm rollup instead of being pinged all day
// (see checkDailyActivityDigest below), so this now just appends a row to
// ActivityLog and the digest job reads it back once. Covers every mutating
// request EXCEPT check-ins (Visits — explicitly requested) and the handful
// of flows that already send their own, better-tailored Telegram message
// (orders, punch in/out, sample requests via FollowUps, discount-audit
// results) so the manager never gets the same event twice. Deliberately
// prefix-based rather than an explicit per-route allowlist — a brand-new
// route added later is covered automatically, without anyone having to
// remember to wire it in here. Manager-initiated changes are never logged
// at all — the manager only wants to hear about what REPS changed.
const CHANGE_ALERT_EXCLUDED_PREFIXES = [
  "/api/visits",                  // check-ins — explicitly excluded
  "/api/followups",               // part of the check-in post-call flow; sample requests already notify directly
  "/api/punch",                   // already has its own punch-in/auto-close Telegram message
  "/api/orders",                  // already has its own new/updated/deleted order Telegram messages
  "/api/discount-audit/results",  // already notifies directly
  "/api/login",                   // auth, not a data change
  "/api/telegram/webhook",        // bot plumbing, not a rep/manager action
  "/api/push/",                   // push-subscription registration, not a data change
];
const CHANGE_ALERT_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Best-effort human-readable detail pulled from the request body — first
// match wins. Only ever reads a short allowlist of common naming fields,
// never the whole body, so nothing sensitive can leak into the message.
const CHANGE_ALERT_DETAIL_FIELDS = ["name", "title", "productName", "question", "topic", "specialty", "benefit", "feature", "description", "text", "note", "reason"];

app.use("/api", (req, res, next) => {
  res.on("finish", () => {
    try {
      if (!CHANGE_ALERT_METHODS.has(req.method)) return;
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      if (req.role === "manager") return; // manager's own changes are never logged/digested
      const path = req.originalUrl.split("?")[0];
      if (CHANGE_ALERT_EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return;
      if (!req.repName) return; // nothing meaningful to attribute this to

      (async () => {
        try {
          const verb = req.method === "POST" ? "added" : req.method === "DELETE" ? "deleted" : "updated";
          const resource = path.replace(/^\/api\//, "");

          let detail = "";
          if (req.body && typeof req.body === "object") {
            for (const field of CHANGE_ALERT_DETAIL_FIELDS) {
              const v = req.body[field];
              if (typeof v === "string" && v.trim()) { detail = v.trim().slice(0, 80); break; }
            }
          }

          await db.appendRow("ActivityLog", {
            id: `act${crypto.randomUUID()}`,
            repName: req.repName,
            resource, verb, detail,
            createdAt: new Date().toISOString(),
          });
        } catch (e) {
          console.error("activity log append failed", e);
        }
      })();
    } catch (e) {
      console.error("change-alert middleware error", e);
    }
  });
  next();
});

app.get("/api/session", (req, res) => res.json({ role: req.role, repName: req.repName, isSupervisor: !!req.isSupervisor, isSalesRep: !!req.isSalesRep, isMedRep: !!req.isMedRep }));

app.get("/api/push/vapid-public-key", (req, res) => res.json({ publicKey: VAPID_PUBLIC_KEY || "" }));

app.post("/api/push/subscribe", async (req, res) => {
  try {
    const { subscription } = req.body;
    if (!subscription || !subscription.endpoint) return res.status(400).json({ error: "Invalid subscription" });
    const existing = await db.getAllRows("PushSubscriptions");
    const already = existing.find((s) => s.endpoint === subscription.endpoint);
    if (already) return res.json({ ok: true });
    const record = {
      id: `push${crypto.randomUUID()}`,
      role: req.role,
      repName: req.repName || "",
      endpoint: subscription.endpoint,
      p256dh: subscription.keys?.p256dh || "",
      auth: subscription.keys?.auth || "",
    };
    await db.appendRow("PushSubscriptions", record);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Bootstrap used to be one 16-tab dump, polled by every open session every
// 30s. Growing any single tab via an Excel import (Clients to 3000+ rows,
// CompetitorProducts, StockMovement across years) slowed that whole batched
// read down for everyone, since it was all one Sheets request. Split into
// two tiers instead:
//  - "Live" tabs are small and either change often or gate the app itself
//    (punch state) — these stay on the fast poll.
//  - "Reference" tabs (Products/Clients/Doctors) are needed broadly for
//    search/autocomplete but tolerate being a few minutes stale — these get
//    their own much slower poll (see REFERENCE_POLL_INTERVAL_MS client-side).
// Everything else that used to ride along in bootstrap (Visits, Orders,
// Samples, OutreachLog, PunchLog's full history, CompetitorSightings,
// VisitComments, CompetitorProducts) is dropped entirely in favor of scoped,
// on-demand endpoints fetched only by the specific view that needs them.
const LIVE_BOOTSTRAP_TABS = ["Reps", "Offers", "Competitors", "PunchLog"];
const REFERENCE_BOOTSTRAP_TABS = ["Products", "Clients", "Doctors", "Nutritionists", "ProductCatalog"];

// See the comment above BOOTSTRAP_CACHE_TTL_MS's old location: this cache
// lets concurrent sessions polling within the same few seconds share one
// Sheets read instead of each firing their own. ?fresh=true (used by
// withSync after a write) skips it so the person who just wrote something
// sees it immediately.
//
// Only the rep-independent raw rows are cached here — myLastPunch is
// per-rep, so it's reshaped fresh from the (possibly cached) PunchLog rows
// on every request instead of being baked into a cache shared across every
// session (which would leak one rep's punch state into another rep's
// response).
let liveBootstrapRawCache = null; // { data, timestamp }
const LIVE_BOOTSTRAP_CACHE_TTL_MS = 8000;
let referenceBootstrapCache = null; // { data, timestamp }
const REFERENCE_BOOTSTRAP_CACHE_TTL_MS = 3 * 60 * 1000;

async function fetchLiveBootstrapRaw() {
  const [batch, rawSettings, outreachRows] = await Promise.all([
    db.getAllRowsBatch(LIVE_BOOTSTRAP_TABS),
    db.getSettings(),
    db.getAllRows("OutreachLog"),
  ]);
  return { batch, rawSettings, outreachRows };
}

function shapeLiveBootstrap(raw, repName) {
  const { Reps: reps, Offers: offers, Competitors: competitors, PunchLog: punchLog } = raw.batch;

  // Only the current rep's own last punch is needed to gate the app / drive
  // the punch button — never the whole team's history (that's now
  // LocationsView's own on-demand fetch). Managers have no repName, so this
  // is just null for them.
  const myPunchRows = punchLog.filter((p) => p.repName === repName);
  const myLastPunch = myPunchRows.length
    ? parsePunch(myPunchRows.reduce((latest, p) => (new Date(p.time) > new Date(latest.time) ? p : latest)))
    : null;

  // Nothing in the app reads outreach history — only "how many contacted
  // today" — so this stays a full read server-side (Sheets can't filter by
  // date on its own) but ships as a single number, not the ever-growing log.
  const todayStr = todayBeirutStr();
  const todayOutreachCount = raw.outreachRows.filter((o) => o.date === todayStr).length;

  return {
    repNames: reps.map((r) => r.name),
    offers: offers.map(parseOffer),
    competitors: competitors.sort((a, b) => a.name.localeCompare(b.name)),
    settings: parseSettings(raw.rawSettings),
    myLastPunch,
    todayOutreachCount,
  };
}

async function buildReferenceBootstrapPayload() {
  const [batch, stockMovement] = await Promise.all([
    db.getAllRowsBatch(REFERENCE_BOOTSTRAP_TABS),
    db.getAllRows("StockMovement"),
  ]);
  const { Products: products, Clients: clients, Doctors: doctors, Nutritionists: nutritionists, ProductCatalog: productCatalog } = batch;
  const movementIndex = buildMovementIndex(stockMovement);
  return {
    products: products.map((p) => ({
      ...parseProduct(p),
      avgMonthlyMovement: avgMonthlyMovementFor(p.name, movementIndex),
      ...ytdMovementFor(p.name, movementIndex),
    })),
    clients,
    doctors: doctors.map(parseDoctorSchedule),
    nutritionists,
    productCatalog: productCatalog.map(parseProductCatalogForClient),
  };
}

// Doctor Schedule feature — availability windows live on the Doctors sheet
// as a JSON-stringified array (same "stringify a structured value into one
// cell" convention as Visits.doctorNeeds), so every reader of a doctor
// record needs this same parse. "" or anything unparseable -> [], never
// thrown — a doctor added before this feature existed just has no windows.
function parseDoctorSchedule(d) {
  let schedule = [];
  if (d.schedule) {
    try { schedule = JSON.parse(d.schedule); } catch { schedule = []; }
  }
  return { ...d, schedule };
}

// Raw R2 image keys never leave the server (same rule as RecallProductFeatures'
// parseRecallFeature) — the client only learns whether an image slot is filled
// and what its approval status is; the actual bytes are only reachable through
// the dedicated image-url route, which enforces the approval gate per-request.
function parseProductCatalogForClient(row) {
  const { bottleImageKey, supplementFactsImageKey, ...rest } = row;
  return {
    ...rest,
    hasBottleImage: !!bottleImageKey,
    hasSupplementFactsImage: !!supplementFactsImageKey,
  };
}

app.get("/api/bootstrap", async (req, res) => {
  try {
    const wantsFresh = req.query.fresh === "true";
    let raw;
    if (!wantsFresh && liveBootstrapRawCache && Date.now() - liveBootstrapRawCache.timestamp < LIVE_BOOTSTRAP_CACHE_TTL_MS) {
      raw = liveBootstrapRawCache.data;
    } else {
      raw = await fetchLiveBootstrapRaw();
      liveBootstrapRawCache = { data: raw, timestamp: Date.now() };
    }
    res.json(shapeLiveBootstrap(raw, req.repName));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/bootstrap/reference", async (req, res) => {
  try {
    // This is the general Product Catalog data every tab reads (Settings,
    // Stock, the Competitors "compare with our product" tool) — seeded here
    // too so the Mason/ALFA master list shows up regardless of which tab a
    // user opens first, not only after visiting Recall.
    await ensureOurProductsMasterDataSeeded();
    await ensureProductCatalogBrandBackfilled();
    const wantsFresh = req.query.fresh === "true";
    if (!wantsFresh && referenceBootstrapCache && Date.now() - referenceBootstrapCache.timestamp < REFERENCE_BOOTSTRAP_CACHE_TTL_MS) {
      return res.json(referenceBootstrapCache.data);
    }
    const data = await buildReferenceBootstrapPayload();
    referenceBootstrapCache = { data, timestamp: Date.now() };
    res.json(data);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

function clampLimit(raw, def, max) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(n, max);
}

// Scoped, on-demand replacements for what used to ride along in the old
// 16-tab bootstrap dump. Each of these still does a full Sheets read under
// the hood (Sheets has no server-side query support), but the *response* is
// a small, filtered slice — that's the actual fix, since these are fetched
// only by the specific view/moment that needs them instead of shipped to
// every open session on a fixed timer.

// specialty/area/notesSummary/itemsSummary were only ever computed going
// FORWARD (POST /api/visits, PATCH /api/visits/:id, createVisitFromFollowUp)
// when those columns were added — every visit already on the sheet at that
// point was left with "" in all four, since nothing ever went back and
// filled them in. Same backfill-on-read shape as
// ensureProductCatalogBrandBackfilled: runs the full Visits scan at most
// once per server lifetime (the checked flag), only fills a column that's
// currently blank (never overwrites a value already there), and batches
// every row's patch into one write instead of one Sheets call per visit.
let visitSummaryColumnsBackfillChecked = false;
const ensureVisitSummaryColumnsBackfilled = singleFlight(async function ensureVisitSummaryColumnsBackfilled() {
  if (visitSummaryColumnsBackfillChecked) return;
  const [rows, clients, doctors, nutritionists] = await Promise.all([
    db.getAllRows("Visits"), db.getAllRows("Clients"), db.getAllRows("Doctors"), db.getAllRows("Nutritionists"),
  ]);
  const clientByName = new Map(clients.map((c) => [c.name.toLowerCase().trim(), c]));
  const doctorByName = new Map(doctors.map((d) => [d.name.toLowerCase().trim(), d]));
  const nutritionistByName = new Map(nutritionists.map((n) => [n.name.toLowerCase().trim(), n]));
  const updates = [];
  for (const row of rows) {
    const nameLower = String(row.client || "").toLowerCase().trim();
    const matchedClient = clientByName.get(nameLower);
    const matchedDoctor = doctorByName.get(nameLower);
    const matchedNutritionist = nutritionistByName.get(nameLower);
    const patch = {};
    if (!row.specialty) {
      const specialty = matchedDoctor?.specialty || matchedNutritionist?.specialty || "";
      if (specialty) patch.specialty = specialty;
    }
    if (!row.area) {
      const area = matchedClient?.area || matchedDoctor?.area || matchedNutritionist?.area || "";
      if (area) patch.area = area;
    }
    if (!row.notesSummary) {
      const notesSummary = computeNotesSummary(row);
      if (notesSummary) patch.notesSummary = notesSummary;
    }
    if (!row.itemsSummary) {
      const itemsSummary = computeItemsSummary(row.itemsMentioned);
      if (itemsSummary) patch.itemsSummary = itemsSummary;
    }
    if (Object.keys(patch).length) updates.push({ id: row.id, patch });
  }
  if (updates.length) await db.batchUpdateRows("Visits", updates);
  visitSummaryColumnsBackfillChecked = true;
});

app.get("/api/visits", async (req, res) => {
  try {
    await ensureVisitSummaryColumnsBackfilled();
    const { client, repName, limit, all } = req.query;
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const [rows, commentRows] = await Promise.all([
      db.getAllRows("Visits"),
      db.getAllRows("VisitComments"),
    ]);
    let visits = rows.map(parseVisit).sort((a, b) => new Date(b.time) - new Date(a.time));
    if (client) {
      const key = String(client).toLowerCase().trim();
      visits = visits.filter((v) => v.client.toLowerCase().trim() === key);
    }
    // A plain rep only ever sees their own visits, regardless of what
    // repName they pass — mirrors the isTeamWide convention used for
    // PerformanceReviews/FollowUps/visit-cadence. Only a manager/supervisor
    // can filter to a specific other rep.
    if (!isTeamWide) visits = visits.filter((v) => v.repName === req.repName);
    else if (repName) visits = visits.filter((v) => v.repName === repName);
    const total = visits.length;
    // Dashboard/Performance need the true complete history to compute
    // per-account overdue status and monthly aggregates correctly — capping
    // that would silently produce wrong numbers. Also used by a rep
    // exporting their OWN full visit history (My Visits) — safe to allow
    // for anyone, not just manager/supervisor, since the repName filtering
    // above already happened first: a plain rep asking for "all" still only
    // ever gets back their own already-filtered visits, never the team's.
    const wantsAll = all === "true";
    if (!wantsAll) visits = visits.slice(0, clampLimit(limit, 20, 200));

    const commentsByVisit = new Map();
    commentRows.forEach((c) => {
      const list = commentsByVisit.get(c.visitId) || [];
      list.push({ id: c.id, authorName: c.authorName, text: c.text, createdAt: c.createdAt });
      commentsByVisit.set(c.visitId, list);
    });
    const withComments = visits.map((v) => ({
      ...v,
      comments: (commentsByVisit.get(v.id) || []).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
    }));
    res.json({ visits: withComments, total });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Also the endpoint the new Order History view (see the tab === "orders"
// switch) is built on — repName/client/product/from/to narrow it, page+limit
// paginate it. Consumers that just want "the last N for X" (Check-In's
// recent orders, OrderBuilder's other-recent-orders-for-this-product) omit
// page and get page 1 of their requested limit, same result as before.
app.get("/api/orders", async (req, res) => {
  try {
    const { repName, client, product, from, to, page, limit, all, posStatus, status } = req.query;
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const rows = await db.getAllRows("Orders");
    let orders = rows.map(parseOrder).sort((a, b) => new Date(b.date) - new Date(a.date));
    // A plain rep only ever sees their own orders, regardless of what
    // repName they pass — same isTeamWide convention as /api/visits.
    if (!isTeamWide) orders = orders.filter((o) => o.repName === req.repName);
    else if (repName) orders = orders.filter((o) => o.repName === repName);
    if (client) {
      const key = String(client).toLowerCase().trim();
      orders = orders.filter((o) => (o.clientName || "").toLowerCase().includes(key));
    }
    if (product) {
      const key = String(product).toLowerCase().trim();
      orders = orders.filter((o) => o.items.some((it) => (it.name || "").toLowerCase().includes(key)));
    }
    if (from) orders = orders.filter((o) => new Date(o.date) >= new Date(from));
    if (to) orders = orders.filter((o) => new Date(o.date) <= new Date(`${to}T23:59:59`));
    // Pending POS never resets on a schedule — it's just "has posEntered
    // been stamped yet," so an order placed weeks ago and never entered
    // still shows up here indefinitely.
    if (posStatus === "pending") orders = orders.filter((o) => !o.posEntered);
    if (posStatus === "entered") orders = orders.filter((o) => o.posEntered);
    if (status) orders = orders.filter((o) => o.status === status);

    const total = orders.length;
    // Same "give me the true complete set" escape hatch as /api/visits, for
    // Dashboard/Performance's revenue-aggregation math.
    if (all === "true" && isTeamWide) {
      return res.json({ orders, total, page: 1, limit: total });
    }
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = clampLimit(limit, 25, 100);
    const start = (pageNum - 1) * pageSize;
    res.json({ orders: orders.slice(start, start + pageSize), total, page: pageNum, limit: pageSize });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/samples", async (req, res) => {
  try {
    const { doctorName, visitId, limit, all } = req.query;
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const rows = await db.getAllRows("Samples");
    let samples = rows.sort((a, b) => new Date(b.date) - new Date(a.date));
    // A plain rep only ever sees their own tagged samples — same isTeamWide
    // convention as /api/visits and /api/orders.
    if (!isTeamWide) samples = samples.filter((s) => s.repName === req.repName);
    if (doctorName) {
      const key = String(doctorName).toLowerCase().trim();
      samples = samples.filter((s) => s.doctorName.toLowerCase().trim() === key);
    }
    if (visitId) samples = samples.filter((s) => s.visitId === visitId);
    // Same manager/supervisor-only full-history override as /api/visits —
    // the Rep Performance PDF's visit-details section needs every sample in
    // the chosen window, not just the newest 500.
    const wantsAll = all === "true" && isTeamWide;
    res.json({ samples: wantsAll ? samples : samples.slice(0, clampLimit(limit, 50, 500)) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Manager/supervisor-only: the full team punch history LocationsView used
// to get for free out of bootstrap. Fetched by that view itself now, not
// polled. Not requireManager — supervisors get team-wide Locations access
// too (see the visit-comments route above for the same rule).
app.get("/api/punch-log", async (req, res) => {
  try {
    if (req.role !== "manager" && !(req.role === "rep" && req.isSupervisor)) {
      return res.status(403).json({ error: "Managers and supervisors only." });
    }
    const { repName, limit } = req.query;
    const rows = await db.getAllRows("PunchLog");
    let log = rows.map(parsePunch).sort((a, b) => new Date(b.time) - new Date(a.time));
    if (repName && repName !== "all") log = log.filter((p) => p.repName === repName);
    res.json({ punchLog: log.slice(0, clampLimit(limit, 200, 1000)) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/outreach-log/today", async (req, res) => {
  try {
    const rows = await db.getAllRows("OutreachLog");
    const todayStr = todayBeirutStr();
    const entries = rows.filter((o) => o.date === todayStr);
    res.json({ entries });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/competitor-sightings", async (req, res) => {
  try {
    const { client, visitId, limit } = req.query;
    const rows = await db.getAllRows("CompetitorSightings");
    let sightings = rows.sort((a, b) => new Date(b.date) - new Date(a.date));
    if (client) {
      const key = String(client).toLowerCase().trim();
      sightings = sightings.filter((s) => (s.client || "").toLowerCase().trim() === key);
    }
    if (visitId) sightings = sightings.filter((s) => s.visitId === visitId);
    res.json({ sightings: sightings.slice(0, clampLimit(limit, 200, 500)) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Server-side search replaces CompetitorsView's old full-array fetch +
// client-side filter — the direct fix for the second unbounded/Excel-import-
// grown list identified alongside Orders.
app.get("/api/competitor-products", async (req, res) => {
  try {
    // Seeded in this order regardless of entry point (a rep may open
    // Competitors before ever opening Recall) — competitor/product-catalog
    // seeding depends on the B12 our-products already existing, both for
    // the anchor-product linking step and for the Mason/ALFA enrichment
    // matches below.
    await ensureRecallCategoriesSeeded();
    await ensureRecallB12Seeded();
    await ensureB12ProductDataSeeded();
    await ensureCompetitorMasterDataSeeded();
    await ensureCompetitorNameDerivedFieldsBackfilled();
    await ensureOurProductsMasterDataSeeded();
    await ensurePhase1CategoriesSeeded();
    await ensurePhase2CategoriesSeeded();
    await ensurePhase3CategoriesSeeded();
    await ensurePhase4CategoriesSeeded();
    await ensurePhase5CategoriesSeeded();
    await ensurePhase6CategoriesSeeded();
    await ensurePhase7CategoriesSeeded();
    await ensurePhase8CategoriesSeeded();
    await ensurePhase9CategoriesSeeded();
    await ensureIngredientImportanceEnriched();
    await ensureCompetitorIngredientAutoLinking();
    await ensureExcludedCompetitorBrandsRemoved();
    const { q, limit } = req.query;
    const rows = await db.getAllRows("CompetitorProducts");
    let products = rows.sort((a, b) => a.genericName.localeCompare(b.genericName));
    if (q) {
      const key = String(q).toLowerCase().trim();
      products = products.filter((p) =>
        (p.genericName || "").toLowerCase().includes(key) ||
        (p.productName || "").toLowerCase().includes(key) ||
        (p.competitorName || "").toLowerCase().includes(key) ||
        (p.ingredients || "").toLowerCase().includes(key)
      );
    }
    res.json({ competitorProducts: products.slice(0, clampLimit(limit, 200, 500)), total: products.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Full, uncapped dump for the "Export Excel" button next to Import Excel —
// the regular GET above caps at 500 for normal browsing/search performance,
// but a manager downloading the whole competitor price list (e.g. to share
// externally or re-import elsewhere) needs every row, not a page of them.
app.get("/api/competitor-products/export", async (req, res) => {
  try {
    const rows = await db.getAllRows("CompetitorProducts");
    const products = rows.sort((a, b) => a.genericName.localeCompare(b.genericName));
    res.json({ competitorProducts: products.map(({ _row, ...p }) => p) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/products", async (req, res) => {
  try {
    const { name, category, expiry, qty, sold90, description, price } = req.body;
    if (!name || !expiry) return res.status(400).json({ error: "name and expiry are required" });
    const product = {
      id: `p${crypto.randomUUID()}`,
      name,
      category: category || "Supplement",
      expiry,
      qty: Number(qty) || 0,
      sold90: Number(sold90) || 0,
      description: description || "",
      price: Number(price) || 0,
    };
    await db.appendRow("Products", product);
    res.json(product);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/products/:id", async (req, res) => {
  try {
    await db.deleteRowById("Products", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/products/import-sample", async (req, res) => {
  try {
    await db.replaceAllRows("Products", importedInventory);
    res.json({ ok: true, count: importedInventory.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/products/import-bulk", requireManagerOrSupervisor, async (req, res) => {
  try {
    const { products } = req.body;
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: "No products provided" });
    }
    // This is a full stock refresh (qty/price/expiry all come fresh from the
    // sheet), but the dosage/pack-size/ingredient details a rep tags on in
    // the app live only in this table — carry them over so a routine
    // re-import doesn't wipe out details entered since the last one, and so
    // the id stays stable for anything already referencing it (order line
    // items, samples). A "batch" here is product + expiry, not just the
    // product — the exact same item legitimately appears as two rows with
    // two different expiry dates (an older batch on the shelf and a newer
    // one just delivered), so expiry must be part of the match key or two
    // real batches collapse onto one row on re-import. Matched by SKU+expiry
    // first when the sheet provides a SKU — that survives a product being
    // renamed — falling back to name+expiry for sheets without a SKU column.
    const existing = await db.getAllRows("Products");
    const batchKey = (identifier, expiry) => `${String(identifier || "").trim().toLowerCase()}::${String(expiry || "").trim()}`;
    const existingBySku = new Map(existing.filter((p) => p.sku).map((p) => [batchKey(p.sku, p.expiry), p]));
    const existingByName = new Map(existing.map((p) => [batchKey(p.name, p.expiry), p]));
    const normalized = products
      .filter((p) => p.name && p.expiry)
      .map((p) => {
        const sku = p.sku ? String(p.sku).trim() : "";
        const prior = (sku && existingBySku.get(batchKey(sku, p.expiry))) || existingByName.get(batchKey(p.name, p.expiry));
        return {
          id: prior ? prior.id : `p${crypto.randomUUID()}`,
          name: String(p.name).trim(),
          category: p.category || "Supplement",
          expiry: p.expiry,
          qty: Number(p.qty) || 0,
          sold90: Number(p.sold90) || 0,
          description: p.description || "",
          price: Number(p.price) || 0,
          form: prior?.form || "",
          packSize: prior?.packSize || "",
          unitsPerDay: prior?.unitsPerDay || "",
          ingredients: prior?.ingredients || "",
          updatedBy: prior?.updatedBy || "",
          updatedAt: prior?.updatedAt || "",
          sku: sku || prior?.sku || "",
        };
      });
    if (normalized.length === 0) {
      return res.status(400).json({ error: "None of the rows had both a name and an expiry date" });
    }
    await db.replaceAllRows("Products", normalized);
    const importedBy = req.role === "manager" ? "Manager" : req.repName;
    await db.setSettings({ stockImportLastBy: importedBy, stockImportLastAt: new Date().toISOString() });
    res.json({ ok: true, count: normalized.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Simplified price list for handing to pharmacies — unlike the import
// above, open to anyone (no requireManagerOrSupervisor): every rep already
// receives the full Products data as-is via /api/bootstrap/reference for
// order-building autocomplete, so there's no extra data this exposes.
// Collapses every batch of the same product (one row per expiry) down to a
// single row — qty/expiry are internal stock-tracking detail a pharmacy
// doesn't need on a price list — and reuses the same name-based brand
// inference Product Catalog already uses, spelled out in full since this
// copy leaves the app.
app.get("/api/products/export-price-list", async (req, res) => {
  try {
    const rows = await db.getAllRows("Products");
    const byName = new Map();
    for (const row of rows) {
      const key = String(row.name || "").trim().toLowerCase();
      if (!key || byName.has(key)) continue;
      const brand = inferProductCatalogBrand(row.name);
      byName.set(key, {
        name: String(row.name || "").trim(),
        ttc: Number(row.price) || 0,
        brand: brand === "Alfa" ? "Alfa Vitamins" : brand === "Mason" ? "Mason Vitamins" : "",
      });
    }
    const priceList = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    res.json({ priceList });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Product Catalog (manager-curated master list, decoupled from Stock) ----------
// Stock (the Products tab above) tracks per-batch qty + expiry and gets
// fully replaced on every re-import, so it's the wrong place to hang
// dosage/pack-size/ingredient details a manager wants to keep permanently.
// This is a separate, independent list — every product the company
// carries, regardless of what's currently in stock or which batch/expiry —
// and it's what "Compare with our product" under Competitors reads from.
app.post("/api/product-catalog", requireManager, async (req, res) => {
  try {
    if (!req.body.name || !String(req.body.name).trim()) return res.status(400).json({ error: "Product name is required." });
    const validationError = validateCompetitorProductNumbers(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    const product = {
      id: `pc${crypto.randomUUID()}`,
      name: String(req.body.name).trim(),
      price: req.body.price === "" || req.body.price == null ? "" : Number(req.body.price),
      form: req.body.form || "",
      packSize: req.body.packSize === "" || req.body.packSize == null ? "" : Number(req.body.packSize),
      unitsPerDay: req.body.unitsPerDay === "" || req.body.unitsPerDay == null ? "" : Number(req.body.unitsPerDay),
      ingredients: normalizeIngredients(req.body.ingredients),
      notes: req.body.notes || "",
      sku: req.body.sku || "",
      brand: req.body.brand || inferProductCatalogBrand(req.body.name),
      salvageValue: req.body.salvageValue === "" || req.body.salvageValue == null ? "" : Number(req.body.salvageValue),
      bottleImageKey: "", bottleImageName: "", bottleImageMimeType: "",
      supplementFactsImageKey: "", supplementFactsImageName: "", supplementFactsImageMimeType: "",
      imageApprovalStatus: "", imageSourceUrl: "", imageMatchedBy: "", imageMatchedAt: "", imageNotes: "",
      createdBy: req.repName || "Manager",
      createdAt: new Date().toISOString(),
      updatedBy: "",
      updatedAt: "",
    };
    await db.appendRow("ProductCatalog", product);
    res.json(parseProductCatalogForClient(product));
    findImagesForProductCatalogIds([product.id]).catch(logErr);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch(
  "/api/product-catalog/:id",
  requireManager,
  uploadDocument.fields([{ name: "bottleImage", maxCount: 1 }, { name: "supplementFactsImage", maxCount: 1 }]),
  async (req, res) => {
  try {
    if (req.body.name !== undefined && !String(req.body.name).trim()) return res.status(400).json({ error: "Product name is required." });
    const validationError = validateCompetitorProductNumbers(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    const patch = { updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString() };
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.price !== undefined) patch.price = req.body.price === "" ? "" : Number(req.body.price);
    if (req.body.form !== undefined) patch.form = req.body.form || "";
    if (req.body.packSize !== undefined) patch.packSize = req.body.packSize === "" ? "" : Number(req.body.packSize);
    if (req.body.unitsPerDay !== undefined) patch.unitsPerDay = req.body.unitsPerDay === "" ? "" : Number(req.body.unitsPerDay);
    if (req.body.ingredients !== undefined) patch.ingredients = normalizeIngredients(req.body.ingredients);
    if (req.body.notes !== undefined) patch.notes = req.body.notes || "";
    if (req.body.sku !== undefined) patch.sku = req.body.sku || "";
    if (req.body.brand !== undefined) patch.brand = req.body.brand || "";
    if (req.body.salvageValue !== undefined) patch.salvageValue = req.body.salvageValue === "" ? "" : Number(req.body.salvageValue);

    // A freshly uploaded image always starts at pending_review — even a
    // manager's own upload needs the explicit approve click before it
    // reaches reps, keeping a single approval gate instead of two paths.
    // A manager can attach an image either by choosing a file OR by pasting
    // a direct image URL (e.g. straight from the supplier's product page) —
    // the URL path reuses the same downloadImageToR2 helper the automated
    // "Find Missing Images" matcher uses, so both paths land identically.
    const bottleFile = req.files?.bottleImage?.[0];
    const factsFile = req.files?.supplementFactsImage?.[0];
    const bottleUrl = !bottleFile && req.body.bottleImageUrl ? String(req.body.bottleImageUrl).trim() : "";
    const factsUrl = !factsFile && req.body.supplementFactsImageUrl ? String(req.body.supplementFactsImageUrl).trim() : "";
    if (bottleFile || factsFile || bottleUrl || factsUrl) {
      if (bottleFile) {
        const key = `product-catalog/${req.params.id}-bottle-${sanitizeFilename(bottleFile.originalname)}`;
        await uploadObjectToR2(bottleFile.buffer, key, bottleFile.mimetype);
        patch.bottleImageKey = key; patch.bottleImageName = bottleFile.originalname; patch.bottleImageMimeType = bottleFile.mimetype;
      } else if (bottleUrl) {
        try {
          const uploaded = await downloadImageToR2(bottleUrl, `product-catalog/${req.params.id}-bottle-manual`);
          patch.bottleImageKey = uploaded.key; patch.bottleImageName = uploaded.name; patch.bottleImageMimeType = uploaded.mimeType;
        } catch (e) {
          return res.status(400).json({ error: `Couldn't fetch that bottle image URL: ${e.message}` });
        }
      }
      if (factsFile) {
        const key = `product-catalog/${req.params.id}-facts-${sanitizeFilename(factsFile.originalname)}`;
        await uploadObjectToR2(factsFile.buffer, key, factsFile.mimetype);
        patch.supplementFactsImageKey = key; patch.supplementFactsImageName = factsFile.originalname; patch.supplementFactsImageMimeType = factsFile.mimetype;
      } else if (factsUrl) {
        try {
          const uploaded = await downloadImageToR2(factsUrl, `product-catalog/${req.params.id}-facts-manual`);
          patch.supplementFactsImageKey = uploaded.key; patch.supplementFactsImageName = uploaded.name; patch.supplementFactsImageMimeType = uploaded.mimeType;
        } catch (e) {
          return res.status(400).json({ error: `Couldn't fetch that Supplement Facts image URL: ${e.message}` });
        }
      }
      patch.imageApprovalStatus = "pending_review";
      patch.imageMatchedBy = req.repName || "Manager";
      patch.imageMatchedAt = new Date().toISOString();
      patch.imageSourceUrl = bottleUrl || factsUrl || "";
    }

    const ok = await db.updateRowById("ProductCatalog", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Product not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/product-catalog/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("ProductCatalog", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Single approval gate for both manually uploaded and auto-matched images —
// nothing reaches reps (Knowledge cards, export) until a manager clicks
// Approve here, regardless of how the image got attached. Reject clears the
// relevant key(s) outright so a fresh upload/retry isn't left ambiguous
// against a half-approved slot.
app.patch("/api/product-catalog/:id/image-approval", requireManager, async (req, res) => {
  try {
    const { status, which } = req.body;
    if (!["approved", "rejected"].includes(status)) return res.status(400).json({ error: "status must be 'approved' or 'rejected'" });
    if (!["bottle", "supplementFacts", "both"].includes(which)) return res.status(400).json({ error: "which must be 'bottle', 'supplementFacts', or 'both'" });

    const patch = { updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString() };
    if (status === "rejected") {
      if (which === "bottle" || which === "both") {
        patch.bottleImageKey = ""; patch.bottleImageName = ""; patch.bottleImageMimeType = "";
      }
      if (which === "supplementFacts" || which === "both") {
        patch.supplementFactsImageKey = ""; patch.supplementFactsImageName = ""; patch.supplementFactsImageMimeType = "";
      }
    }
    patch.imageApprovalStatus = status;

    const ok = await db.updateRowById("ProductCatalog", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Product not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/product-catalog/:id/image-url", async (req, res) => {
  try {
    const which = req.query.which === "supplementFacts" ? "supplementFacts" : "bottle";
    const rows = await db.getAllRows("ProductCatalog");
    const product = rows.find((p) => p.id === req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });

    const key = which === "bottle" ? product.bottleImageKey : product.supplementFactsImageKey;
    if (!key) return res.status(404).json({ error: "No image found" });

    // Managers can preview a pending/rejected image to review it; anyone
    // else (reps) only ever gets the bytes once it's approved — this is the
    // one place that actually enforces the approval gate, since the list
    // payload only ever tells callers whether a slot is filled, not approved.
    const isManager = req.role === "manager" || req.isSupervisor;
    if (!isManager && product.imageApprovalStatus !== "approved") return res.status(404).json({ error: "No image found" });

    const { url, expiresAt } = await createDocumentViewUrl(key);
    res.json({ url, expiresAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Same-origin sibling of the route above, for code that needs the raw
// image bytes (see fetchR2ObjectBuffer's comment) instead of a URL to put
// in an <img src>. Same auth/approval gating, just a different response
// shape (the bytes themselves, not JSON).
app.get("/api/product-catalog/:id/image-bytes", async (req, res) => {
  try {
    const which = req.query.which === "supplementFacts" ? "supplementFacts" : "bottle";
    const rows = await db.getAllRows("ProductCatalog");
    const product = rows.find((p) => p.id === req.params.id);
    if (!product) return res.status(404).json({ error: "Product not found" });

    const key = which === "bottle" ? product.bottleImageKey : product.supplementFactsImageKey;
    if (!key) return res.status(404).json({ error: "No image found" });

    const isManager = req.role === "manager" || req.isSupervisor;
    if (!isManager && product.imageApprovalStatus !== "approved") return res.status(404).json({ error: "No image found" });

    const { buffer, contentType } = await fetchR2ObjectBuffer(key);
    res.set("Content-Type", contentType);
    res.set("Cache-Control", "private, max-age=300");
    res.send(buffer);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Additive, not a full replace like Stock's import — this is a growing
// master list, not a snapshot of "what's on the shelf right now", so a
// partial re-export shouldn't delete products left out of it. Matches by
// name (case-insensitive): an existing product gets its price refreshed
// (if the sheet provides one) while keeping whatever details a manager
// already filled in; a name not seen before is added as a new product.
app.post("/api/product-catalog/import-bulk", requireManager, async (req, res) => {
  try {
    const { products } = req.body;
    const rows = Array.isArray(products) ? products.filter((p) => p.name && String(p.name).trim()) : [];
    if (rows.length === 0) return res.status(400).json({ error: "No products provided" });

    const existing = await db.getAllRows("ProductCatalog");
    const existingByName = new Map(existing.map((p) => [String(p.name).trim().toLowerCase(), p]));
    const seen = new Set();
    const toAdd = [];
    const toUpdate = [];
    for (const row of rows) {
      const key = String(row.name).trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const prior = existingByName.get(key);
      if (prior) {
        if (row.price !== undefined && row.price !== "" && row.price !== null) {
          toUpdate.push({ id: prior.id, price: Number(row.price) || 0 });
        }
      } else {
        toAdd.push({
          id: `pc${crypto.randomUUID()}`,
          name: String(row.name).trim(),
          price: row.price === "" || row.price == null ? "" : Number(row.price) || 0,
          form: "", packSize: "", unitsPerDay: "", ingredients: "", notes: "",
          createdBy: `${req.repName || "Manager"} (Excel import)`,
          createdAt: new Date().toISOString(),
          updatedBy: "", updatedAt: "",
        });
      }
    }
    if (toAdd.length > 0) await db.appendRows("ProductCatalog", toAdd);
    for (const u of toUpdate) await db.updateRowById("ProductCatalog", u.id, { price: u.price });
    res.json({ ok: true, added: toAdd.length, updated: toUpdate.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});


// ---------- Pharmacy sales ledger (drives the Telegram "pick up" list) ----
// A snapshot of which pharmacy holds how many units of which expiry-dated
// batch — net of any returns — computed client-side from an exported sales
// ledger and uploaded here as a full replacement each time (not additive
// like Stock Movement, since each export is already the full picture as of
// now).
app.get("/api/pharmacy-sales/status", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("PharmacySales");
    res.json({ rowCount: rows.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/pharmacy-sales/import", requireManager, async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows)) return res.status(400).json({ error: "rows is required" });
    const cleanRows = rows
      .filter((r) => r.productName && r.pharmacyName && r.expiry)
      .map((r) => ({
        id: `ps${crypto.randomUUID()}`,
        productName: String(r.productName).trim(),
        pharmacyName: String(r.pharmacyName).trim(),
        expiry: r.expiry,
        qty: Number(r.qty) || 0,
      }));
    await db.replaceAllRows("PharmacySales", cleanRows);
    res.json({ ok: true, count: cleanRows.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Discount Audit — the weekly/monthly "exercise" Excel is parsed and
// analyzed entirely client-side (effective discount %, tier bucketing).
// Two things get persisted here: the manager's standing reason per client
// (suppresses that client from being re-flagged on every future import),
// and the last analysis's flagged-client results (so reopening this section
// shows where things stood without re-uploading the Excel again) — not the
// raw ~1,000+ invoice-line rows themselves, which are never saved.
app.get("/api/discount-audit/reasons", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("DiscountAuditReasons");
    res.json({ reasons: rows });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/discount-audit/reasons", requireManager, async (req, res) => {
  try {
    const { clientName, reason } = req.body;
    if (!clientName || !String(clientName).trim()) return res.status(400).json({ error: "clientName is required" });
    if (!reason || !String(reason).trim()) return res.status(400).json({ error: "reason is required" });
    const cleanName = String(clientName).trim();
    const key = cleanName.toLowerCase();
    const rows = await db.getAllRows("DiscountAuditReasons");
    const existing = rows.find((r) => r.clientName.toLowerCase().trim() === key);
    const patch = { reason: String(reason).trim(), addedBy: req.repName || "Manager", addedAt: new Date().toISOString() };
    if (existing) {
      await db.updateRowById("DiscountAuditReasons", existing.id, patch);
      return res.json({ ok: true, id: existing.id });
    }
    const row = { id: `dar${crypto.randomUUID()}`, clientName: cleanName, ...patch };
    await db.appendRow("DiscountAuditReasons", row);
    res.json({ ok: true, id: row.id });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/discount-audit/reasons/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("DiscountAuditReasons", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/discount-audit/results", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("DiscountAuditResults");
    res.json({ results: rows });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Replaces the whole saved set on every new analysis — this is always a
// fresh "here's where things stand as of this upload" snapshot, not
// something to merge with a prior one (a client who drops off the flagged
// list this week should disappear, not linger from an old upload).
app.post("/api/discount-audit/results", requireManager, async (req, res) => {
  try {
    const { results } = req.body;
    if (!Array.isArray(results)) return res.status(400).json({ error: "results is required" });
    const analyzedAt = new Date().toISOString();
    const cleanRows = results
      .filter((r) => r.clientName && String(r.clientName).trim())
      .map((r) => ({
        id: `dares${crypto.randomUUID()}`,
        clientName: String(r.clientName).trim(),
        effectivePct: Number(r.effectivePct) || 0,
        units: Number(r.units) || 0,
        collected: Number(r.collected) || 0,
        listValue: Number(r.listValue) || 0,
        invoiceCount: Number(r.invoiceCount) || 0,
        lastAnalyzedAt: analyzedAt,
      }));
    await db.replaceAllRows("DiscountAuditResults", cleanRows);
    res.json({ ok: true, count: cleanRows.length, lastAnalyzedAt: analyzedAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Formal documented performance reviews — "here's what we discussed with
// Rayan this quarter," tied to history, not just a live computed metric.
// A manager writes them (requireManager, same bar as creating a review of
// someone is a stronger action than viewing team stats); a rep can only
// ever read/acknowledge their own, same isTeamWide convention already used
// by GET /api/followups.
const REVIEW_RATING_FIELDS = ["visitActivityRating", "callQualityRating", "followUpDisciplineRating", "coverageRating"];
function sanitizeReviewRating(raw) {
  const n = Number(raw);
  return raw !== "" && raw != null && Number.isFinite(n) && n >= 1 && n <= 5 ? n : "";
}
function parsePerformanceReview(r) {
  let actionItems = [];
  if (r.actionItems) {
    try { actionItems = JSON.parse(r.actionItems); } catch { actionItems = []; }
  }
  return {
    id: r.id, repName: r.repName, periodLabel: r.periodLabel, reviewedBy: r.reviewedBy || "", reviewDate: r.reviewDate,
    visitActivityRating: r.visitActivityRating !== "" ? Number(r.visitActivityRating) : "",
    callQualityRating: r.callQualityRating !== "" ? Number(r.callQualityRating) : "",
    followUpDisciplineRating: r.followUpDisciplineRating !== "" ? Number(r.followUpDisciplineRating) : "",
    coverageRating: r.coverageRating !== "" ? Number(r.coverageRating) : "",
    strengths: r.strengths || "", areasToImprove: r.areasToImprove || "",
    actionItems, repAcknowledged: r.repAcknowledged === "true",
    repAcknowledgedAt: r.repAcknowledgedAt || "", repComment: r.repComment || "", createdAt: r.createdAt,
  };
}

app.get("/api/performance-reviews", async (req, res) => {
  try {
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    if (!isTeamWide && !req.repName) return res.status(403).json({ error: "Reps only." });
    const rows = await db.getAllRows("PerformanceReviews");
    let reviews = rows.map(parsePerformanceReview).sort((a, b) => new Date(b.reviewDate) - new Date(a.reviewDate));
    // A plain rep only ever sees their own, regardless of what repName they
    // pass — a manager/supervisor can filter to any one rep via the query.
    if (!isTeamWide) reviews = reviews.filter((r) => r.repName === req.repName);
    else if (req.query.repName) reviews = reviews.filter((r) => r.repName === req.query.repName);
    res.json({ reviews });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/performance-reviews", requireManager, async (req, res) => {
  try {
    const { repName, periodLabel, reviewedBy, strengths, areasToImprove } = req.body;
    if (!repName || !String(repName).trim()) return res.status(400).json({ error: "repName is required" });
    if (!periodLabel || !String(periodLabel).trim()) return res.status(400).json({ error: "periodLabel is required" });
    const row = {
      id: `pr${crypto.randomUUID()}`,
      repName: String(repName).trim(),
      periodLabel: String(periodLabel).trim(),
      reviewedBy: reviewedBy && String(reviewedBy).trim() ? String(reviewedBy).trim() : "Manager",
      reviewDate: new Date().toISOString(),
      strengths: strengths || "", areasToImprove: areasToImprove || "",
      actionItems: Array.isArray(req.body.actionItems) ? JSON.stringify(req.body.actionItems.filter((a) => typeof a === "string" && a.trim())) : "",
      repAcknowledged: "false", repAcknowledgedAt: "", repComment: "",
      createdAt: new Date().toISOString(),
    };
    REVIEW_RATING_FIELDS.forEach((f) => { row[f] = sanitizeReviewRating(req.body[f]); });
    await db.appendRow("PerformanceReviews", row);
    res.json(parsePerformanceReview(row));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A rep acknowledging their own review — the only write a rep can make to
// this sheet, and only on a review that's actually theirs.
app.patch("/api/performance-reviews/:id/acknowledge", async (req, res) => {
  try {
    if (req.role !== "rep") return res.status(403).json({ error: "Reps only." });
    const rows = await db.getAllRows("PerformanceReviews");
    const review = rows.find((r) => r.id === req.params.id);
    if (!review) return res.status(404).json({ error: "Review not found." });
    if (review.repName !== req.repName) return res.status(403).json({ error: "You can only acknowledge your own reviews." });
    const patch = {
      repAcknowledged: "true",
      repAcknowledgedAt: new Date().toISOString(),
      repComment: typeof req.body.repComment === "string" ? req.body.repComment.trim() : review.repComment || "",
    };
    await db.updateRowById("PerformanceReviews", review.id, patch);
    res.json(parsePerformanceReview({ ...review, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Sales Contests (motivation tool) — standings are always computed live
// from Visits/Orders, same as every other Performance KPI; only the
// contest's own config (and, once closed, a frozen winner snapshot) is
// stored.
const CONTEST_METRICS = new Set(["visits", "revenue"]);
function parseSalesContest(r) {
  return {
    id: r.id, title: r.title, metric: r.metric, startDate: r.startDate, endDate: r.endDate,
    prizeDescription: r.prizeDescription || "", status: r.status || "active",
    winnerRepName: r.winnerRepName || "", winnerValue: r.winnerValue !== "" ? Number(r.winnerValue) : "",
    createdBy: r.createdBy || "", createdAt: r.createdAt, closedAt: r.closedAt || "",
  };
}
function computeContestStandings(contest, visits, orders, repNames) {
  const byRep = new Map(repNames.map((n) => [n, 0]));
  if (contest.metric === "revenue") {
    orders.forEach((o) => {
      const d = beirutDateStr(new Date(o.date));
      if (d < contest.startDate || d > contest.endDate) return;
      byRep.set(o.repName, (byRep.get(o.repName) || 0) + Number(o.netTotal ?? o.total ?? 0));
    });
  } else {
    visits.forEach((v) => {
      if (effectiveInteractionType(v) !== "in_person") return;
      const d = beirutDateStr(new Date(v.time));
      if (d < contest.startDate || d > contest.endDate) return;
      byRep.set(v.repName, (byRep.get(v.repName) || 0) + 1);
    });
  }
  return [...byRep.entries()]
    .map(([repName, value]) => ({ repName, value }))
    .sort((a, b) => b.value - a.value);
}

app.get("/api/sales-contests", async (req, res) => {
  try {
    const rows = await db.getAllRows("SalesContests");
    const contests = rows.map(parseSalesContest).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ contests });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/sales-contests", requireManager, async (req, res) => {
  try {
    const { title, metric, startDate, endDate, prizeDescription } = req.body;
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });
    if (!CONTEST_METRICS.has(metric)) return res.status(400).json({ error: "metric must be one of: " + [...CONTEST_METRICS].join(", ") });
    if (!startDate || !endDate) return res.status(400).json({ error: "startDate and endDate are required" });
    const row = {
      id: `sc${crypto.randomUUID()}`, title: String(title).trim(), metric, startDate, endDate,
      prizeDescription: prizeDescription || "", status: "active", winnerRepName: "", winnerValue: "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(), closedAt: "",
    };
    await db.appendRow("SalesContests", row);
    res.json(parseSalesContest(row));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/sales-contests/:id/leaderboard", async (req, res) => {
  try {
    const rows = await db.getAllRows("SalesContests");
    const contestRow = rows.find((r) => r.id === req.params.id);
    if (!contestRow) return res.status(404).json({ error: "Contest not found." });
    const contest = parseSalesContest(contestRow);
    const [visitRows, orderRows, repRows] = await Promise.all([
      db.getAllRows("Visits"), db.getAllRows("Orders"), db.getAllRows("Reps"),
    ]);
    const visits = visitRows.map(parseVisit);
    const standings = computeContestStandings(contest, visits, orderRows, repRows.map((r) => r.name));
    res.json({ contest, standings });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/sales-contests/:id/close", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("SalesContests");
    const contestRow = rows.find((r) => r.id === req.params.id);
    if (!contestRow) return res.status(404).json({ error: "Contest not found." });
    const contest = parseSalesContest(contestRow);
    if (contest.status === "closed") return res.status(400).json({ error: "Contest is already closed." });
    const [visitRows, orderRows, repRows] = await Promise.all([
      db.getAllRows("Visits"), db.getAllRows("Orders"), db.getAllRows("Reps"),
    ]);
    const visits = visitRows.map(parseVisit);
    const standings = computeContestStandings(contest, visits, orderRows, repRows.map((r) => r.name));
    const winner = standings[0] && standings[0].value > 0 ? standings[0] : null;
    const patch = {
      status: "closed",
      winnerRepName: winner ? winner.repName : "",
      winnerValue: winner ? winner.value : "",
      closedAt: new Date().toISOString(),
    };
    await db.updateRowById("SalesContests", contest.id, patch);
    res.json({ ...parseSalesContest({ ...contestRow, ...patch }), standings });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Compensation plans — repName "" is the default plan applied to every rep
// without their own override row. Commission/bonus amounts for a given
// month are computed on demand from Orders + RepTargets, never stored.
function parseCompensationPlan(r) {
  return {
    id: r.id, repName: r.repName || "",
    commissionPct: r.commissionPct !== "" ? Number(r.commissionPct) : 0,
    bonusThresholdPct: r.bonusThresholdPct !== "" ? Number(r.bonusThresholdPct) : 0,
    bonusAmount: r.bonusAmount !== "" ? Number(r.bonusAmount) : 0,
    updatedBy: r.updatedBy || "", updatedAt: r.updatedAt,
  };
}

app.get("/api/compensation-plans", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("CompensationPlans");
    res.json({ plans: rows.map(parseCompensationPlan) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Upsert by repName ("" = default plan) — one plan per rep, edited in
// place rather than accumulating history (unlike PerformanceReviews, a
// compensation rate isn't a dated record of a discussion, just current
// config).
app.post("/api/compensation-plans", requireManager, async (req, res) => {
  try {
    const repName = typeof req.body.repName === "string" ? req.body.repName.trim() : "";
    const commissionPct = Number(req.body.commissionPct) || 0;
    const bonusThresholdPct = Number(req.body.bonusThresholdPct) || 0;
    const bonusAmount = Number(req.body.bonusAmount) || 0;
    const rows = await db.getAllRows("CompensationPlans");
    const existing = rows.find((r) => (r.repName || "") === repName);
    const patch = {
      repName, commissionPct, bonusThresholdPct, bonusAmount,
      updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString(),
    };
    if (existing) {
      await db.updateRowById("CompensationPlans", existing.id, patch);
      res.json(parseCompensationPlan({ ...existing, ...patch }));
    } else {
      const row = { id: `cp${crypto.randomUUID()}`, ...patch };
      await db.appendRow("CompensationPlans", row);
      res.json(parseCompensationPlan(row));
    }
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Monthly commission/bonus summary — a live calculation (revenue collected
// in the month vs. that rep's target, same netTotal/revenueTarget
// convention RepPerformanceCard already uses) against whichever
// compensation plan applies to each rep. A plain rep can only ever see
// their own row; a manager/supervisor sees the whole team (or one rep via
// ?repName=).
app.get("/api/compensation/summary", async (req, res) => {
  try {
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const monthKey = typeof req.query.monthKey === "string" && /^\d{4}-\d{2}$/.test(req.query.monthKey) ? req.query.monthKey : todayBeirutStr().slice(0, 7);
    const [orderRows, repTargetRows, planRows, repRows, settingsRows] = await Promise.all([
      db.getAllRows("Orders"), db.getAllRows("RepTargets"), db.getAllRows("CompensationPlans"),
      db.getAllRows("Reps"), db.getAllRows("Settings"),
    ]);
    const defaultRevenueTargetSetting = settingsRows.find((s) => s.key === "monthlyRevenueTarget");
    const defaultRevenueTarget = defaultRevenueTargetSetting ? Number(defaultRevenueTargetSetting.value) || 0 : 0;
    const targetByRep = new Map(repTargetRows.map((t) => [t.repName, t]));
    const planByRep = new Map(planRows.map((p) => [p.repName || "", p]));
    const defaultPlan = planByRep.get("") || { commissionPct: 0, bonusThresholdPct: 0, bonusAmount: 0 };

    let repNames = repRows.map((r) => r.name);
    if (!isTeamWide) repNames = repNames.filter((n) => n === req.repName);
    else if (req.query.repName) repNames = repNames.filter((n) => n === req.query.repName);

    const monthOrders = orderRows.filter((o) => beirutDateStr(new Date(o.date)).slice(0, 7) === monthKey);
    const summary = repNames.map((repName) => {
      const revenue = monthOrders.filter((o) => o.repName === repName).reduce((s, o) => s + Number(o.netTotal ?? o.total ?? 0), 0);
      const target = targetByRep.get(repName);
      const revenueTarget = target?.revenueTarget != null && target.revenueTarget !== "" ? Number(target.revenueTarget) : defaultRevenueTarget;
      const attainmentPct = revenueTarget > 0 ? Math.round((revenue / revenueTarget) * 100) : null;
      const planRow = planByRep.get(repName) || defaultPlan;
      const commissionPct = Number(planRow.commissionPct) || 0;
      const bonusThresholdPct = Number(planRow.bonusThresholdPct) || 0;
      const bonusAmount = Number(planRow.bonusAmount) || 0;
      const commissionAmount = Math.round(revenue * (commissionPct / 100) * 100) / 100;
      const bonusEarned = bonusThresholdPct > 0 && attainmentPct != null && attainmentPct >= bonusThresholdPct;
      return {
        repName, monthKey, revenue, revenueTarget, attainmentPct,
        commissionPct, commissionAmount,
        bonusThresholdPct, bonusAmount: bonusEarned ? bonusAmount : 0, bonusEarned,
        totalPayout: Math.round((commissionAmount + (bonusEarned ? bonusAmount : 0)) * 100) / 100,
      };
    });
    res.json({ monthKey, summary });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Rep-contributed additions to the Knowledge tab's "By Specialty" talking
// points (the static SPECIALTY_TALKING_POINTS list in client/src/
// repKnowledge.js). Shared reference content, not personal visit data, so
// every authenticated caller (manager or rep) can both read and add — no
// isTeamWide scoping here, unlike Visits/Orders/Samples.
// One-time corrective renames of the static SPECIALTY_TALKING_POINTS
// category label a contribution was saved under — each contribution stores
// the specialty name verbatim at the time it was added, so renaming a
// category in repKnowledge.js (e.g. "Internal medicine" -> "Endocrinology")
// would otherwise silently orphan any already-saved contribution still
// carrying the old label: it would stop matching any current category and
// just disappear from the list instead of showing up under the new name.
// Keyed by normalized old name; add an entry here whenever a category gets
// renamed. Self-heals on every read, same pattern as
// dedupeSamplePrepStockRows — a no-op once nothing matches the old name.
const KNOWLEDGE_SPECIALTY_RENAMES = { "internal medicine": "Endocrinology" };
async function renameKnowledgeContributionSpecialties(rows) {
  const stale = rows.filter((c) => KNOWLEDGE_SPECIALTY_RENAMES[String(c.specialty || "").trim().toLowerCase()]);
  if (stale.length === 0) return rows;
  for (const c of stale) {
    const newSpecialty = KNOWLEDGE_SPECIALTY_RENAMES[String(c.specialty || "").trim().toLowerCase()];
    await db.updateRowById("KnowledgeContributions", c.id, { specialty: newSpecialty });
    c.specialty = newSpecialty;
  }
  return rows;
}

app.get("/api/knowledge-contributions", async (req, res) => {
  try {
    const rows = await renameKnowledgeContributionSpecialties(await db.getAllRows("KnowledgeContributions"));
    res.json({ contributions: rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/knowledge-contributions", async (req, res) => {
  try {
    const { specialty, topic, productId, productName } = req.body;
    if (!specialty || !String(specialty).trim()) return res.status(400).json({ error: "specialty is required" });
    if (!topic || !String(topic).trim()) return res.status(400).json({ error: "topic (existing or new category) is required" });
    if (!productId || !productName || !String(productName).trim()) return res.status(400).json({ error: "A product must be selected" });
    // specialty/topic are category names a human picks from a short list —
    // simple trim+lowercase is enough. productName comes from the Product
    // Catalog, which has duplicate rows for the same product that also
    // differ in punctuation/spacing (see normalizeSamplePrepName's comment
    // for the full story), so the same product picked via a different
    // duplicate row must still count as already listed under this category.
    const norm = (s) => String(s || "").trim().toLowerCase();
    const existing = await db.getAllRows("KnowledgeContributions");
    const isDuplicate = existing.some((c) =>
      norm(c.specialty) === norm(specialty) && norm(c.topic) === norm(topic) && normalizeSamplePrepName(c.productName) === normalizeSamplePrepName(productName)
    );
    if (isDuplicate) return res.status(409).json({ error: `${String(productName).trim()} is already listed under this category.` });
    const row = {
      id: `kc${crypto.randomUUID()}`,
      specialty: String(specialty).trim(), topic: String(topic).trim(),
      productId: String(productId), productName: String(productName).trim(),
      addedBy: req.repName || "Manager",
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("KnowledgeContributions", row);
    res.json(row);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/knowledge-contributions/:id", requireManager, async (req, res) => {
  try {
    const ok = await db.deleteRowById("KnowledgeContributions", req.params.id);
    if (!ok) return res.status(404).json({ error: "Contribution not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A subspecialty/category created on its own, with no product attached yet
// — see the KnowledgeSubspecialties schema comment for why this is a
// separate table from KnowledgeContributions rather than a contribution
// with an empty product. The client merges these in by topic name
// alongside the static SPECIALTY_TALKING_POINTS topics and any contributed-
// product topics, so creating one here and later tagging a product onto
// the same topic name (via the ordinary "existing category" flow) joins
// them into one card — no separate "convert to a real topic" step needed.
app.get("/api/knowledge-subspecialties", async (req, res) => {
  try {
    const rows = await db.getAllRows("KnowledgeSubspecialties");
    res.json({ subspecialties: rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/knowledge-subspecialties", async (req, res) => {
  try {
    const { specialty, topic, text } = req.body;
    if (!specialty || !String(specialty).trim()) return res.status(400).json({ error: "specialty is required" });
    if (!topic || !String(topic).trim()) return res.status(400).json({ error: "A subspecialty name is required" });
    const norm = (s) => String(s || "").trim().toLowerCase();
    const existing = await db.getAllRows("KnowledgeSubspecialties");
    const isDuplicate = existing.some((s) => norm(s.specialty) === norm(specialty) && norm(s.topic) === norm(topic));
    if (isDuplicate) return res.status(409).json({ error: `"${String(topic).trim()}" already exists under this specialty.` });
    const row = {
      id: `ksub${crypto.randomUUID()}`,
      specialty: String(specialty).trim(), topic: String(topic).trim(), text: String(text || "").trim(),
      addedBy: req.repName || "Manager",
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("KnowledgeSubspecialties", row);
    res.json(row);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/visits", async (req, res) => {
  const startedAt = Date.now();
  try {
    const { client, notes, coords, mentionedItems, competitorName, competitorNotes } = req.body;
    if (!client) return res.status(400).json({ error: "client is required" });
    const objectionTag = resolveObjectionTag(req.body.objectionTag, notes);
    const objectionResolution = objectionTag ? sanitizeObjectionResolution(req.body.objectionResolution) : "";
    const objectionNotes = objectionTag && typeof req.body.objectionNotes === "string" ? req.body.objectionNotes.trim() : "";
    // Interaction Type (Manager Performance Management redesign) — required
    // going forward. A missing/unrecognized value defaults to "in_person"
    // rather than being rejected outright, so an in-flight client build from
    // just before this change (or a hand-crafted request) doesn't suddenly
    // fail to log a visit at all — it's simply treated the same as every
    // pre-existing row already is.
    const interactionType = INTERACTION_TYPE_CODES.has(req.body.interactionType) ? req.body.interactionType : "in_person";
    const isInPerson = interactionType === "in_person";
    // Enforced server-side too, not just disabled in the UI — a visit with
    // no location proves nothing about whether the rep was actually there.
    // Only required for in-person visits — a phone/WhatsApp/video contact
    // has no physical location to verify.
    // (The Telegram "Sign in" follow-up flow creates visits through a
    // separate internal path, not this route, so it's unaffected.)
    // TEMPORARY: the Head of Sales (isSupervisor) is exempted while Rabih's
    // phone's location permissions get sorted out — remove this carve-out
    // (and the matching one in CheckInView client-side) once that's fixed.
    if (isInPerson && (!coords || !coords.lat || !coords.lng) && !req.isSupervisor) {
      return res.status(400).json({ error: "GPS location is required to log a visit." });
    }

    // A visit must point at a real Pharmacies/Doctors record, not a name
    // typed on the spot — otherwise it has no tier, address, or assigned
    // rep behind it. New clients get added properly via their own tab.
    // Reps is fetched in this SAME batched call too (one Sheets API request
    // instead of three separate ones) since it's needed further down for
    // the rep's export-sheet id — a rep sitting on "Saving…" waiting for
    // this exact route feels every extra round trip here directly.
    const { Clients: allClients, Doctors: allDoctors, Nutritionists: allNutritionists, Reps: allReps } = await db.getAllRowsBatch(["Clients", "Doctors", "Nutritionists", "Reps"]);
    const matchedClient = allClients.find((c) => c.name.toLowerCase().trim() === client.toLowerCase().trim());
    const matchedDoctor = allDoctors.find((d) => d.name.toLowerCase().trim() === client.toLowerCase().trim());
    const matchedNutritionist = allNutritionists.find((n) => n.name.toLowerCase().trim() === client.toLowerCase().trim());
    if (!matchedClient && !matchedDoctor && !matchedNutritionist) {
      return res.status(400).json({ error: `"${client}" isn't in the system yet — add it in the Pharmacies, Doctors, or Nutritionists/Dietitians tab first.` });
    }
    // Enforced here too, not just hidden in Check-In's entity-type toggle —
    // a sales rep (Pharmacies + Supplement Stores) or med rep (Doctors +
    // Nutritionists/Dietitians) shouldn't be able to log a visit outside
    // their category by calling the API directly either. Neither flag set
    // means this rep hasn't been categorized — allowed everywhere, same as
    // every rep before the sales/med split existed.
    const repHasAnyType = req.isSalesRep || req.isMedRep;
    if (matchedClient && repHasAnyType && !req.isSalesRep) {
      return res.status(403).json({ error: "Your account doesn't include pharmacy/supplement store visits." });
    }
    if ((matchedDoctor || matchedNutritionist) && repHasAnyType && !req.isMedRep) {
      return res.status(403).json({ error: "Your account doesn't include doctor/nutritionist visits." });
    }

    // Location verification (Manager Performance Management redesign) is
    // computed once, here, at save time, and frozen onto the row — never
    // recomputed later against the customer's possibly-since-edited saved
    // coordinates (that's what the older LocationsView mismatch-notification
    // logic below does, and it's a live/drifting number by design; this is a
    // permanent historical record instead). Only meaningful for an in-person
    // visit against an entity that has its own saved coordinates.
    const verifiedAgainst = matchedClient || matchedDoctor || matchedNutritionist;
    let locationVerified = null;
    let distanceFromCustomerKm = null;
    if (isInPerson && coords?.lat && coords?.lng && verifiedAgainst?.coordsLat && verifiedAgainst?.coordsLng) {
      distanceFromCustomerKm = haversineKmServer(Number(coords.lat), Number(coords.lng), Number(verifiedAgainst.coordsLat), Number(verifiedAgainst.coordsLng));
      locationVerified = distanceFromCustomerKm <= LOCATION_MISMATCH_KM;
    }

    const visit = {
      id: `v${crypto.randomUUID()}`,
      client,
      notes: notes || "",
      coords: coords || null,
      time: new Date().toISOString(),
      repName: req.repName || "",
      mentionedItems: Array.isArray(mentionedItems) ? mentionedItems : [],
      objectionTag, objectionResolution, objectionNotes,
      interactionType,
      locationVerified,
      distanceFromCustomerKm,
      ...sanitizeDoctorVisitFields(req.body),
      // Denormalized from whichever roster entity this visit actually
      // matched (matchedClient/matchedDoctor/matchedNutritionist are
      // already resolved above) so a manager can see specialty/area
      // straight on the Visits row instead of cross-referencing another
      // tab. A pharmacy/supplement store has no specialty.
      specialty: matchedDoctor?.specialty || matchedNutritionist?.specialty || "",
      area: matchedClient?.area || matchedDoctor?.area || matchedNutritionist?.area || "",
    };
    const row = attachVisitSummaryColumns(visitToRow(visit));
    await db.appendRow("Visits", row);
    if (req.repName) {
      const rep = allReps.find((r) => r.name === req.repName);
      if (rep?.exportSheetId) await db.appendToRepExportSheet(rep.exportSheetId, row);
    }

    // A pharmacy visited with no assigned rep yet gets claimed by whoever
    // just logged the first visit to it — "anything made there gets
    // assigned to that user." If it's already assigned to someone else,
    // leave the assignment alone but flag it so both the rep (in the
    // response) and the manager (via push) know this crosses territories.
    // Uses updateRowAtPosition (not updateRowById) since matchedClient was
    // already fetched above in this same request — no need to re-read the
    // whole Clients tab a second time just to re-find a row already held.
    let assignedRepWarning = null;
    if (isInPerson && req.repName) {
      if (matchedClient) {
        if (!matchedClient.assignedRep) {
          await db.updateRowAtPosition("Clients", matchedClient._row, { ...matchedClient, assignedRep: req.repName });
        } else if (matchedClient.assignedRep !== req.repName) {
          assignedRepWarning = matchedClient.assignedRep;
          notifyManagers({
            title: "Cross-rep pharmacy visit",
            body: `${req.repName} visited ${matchedClient.name}, which is assigned to ${matchedClient.assignedRep}`,
            url: "/",
          });
          db.getSettings().then((settings) => {
            if (!settings.managerTelegramChatId) return;
            telegram.sendMessage(
              settings.managerTelegramChatId,
              `⚠️ <b>${escapeHtml(req.repName)}</b> visited <b>${escapeHtml(matchedClient.name)}</b>, which is assigned to <b>${escapeHtml(matchedClient.assignedRep)}</b>.\n\nKeep the current assignment, or move it to ${escapeHtml(req.repName)}?`,
              { inline_keyboard: [[
                { text: `Keep ${matchedClient.assignedRep}`, callback_data: `keeprep:${matchedClient.id}` },
                { text: `Change to ${req.repName}`, callback_data: `changerep:${matchedClient.id}:${req.repName}` },
              ]] }
            );
          }).catch((e) => console.error("cross-rep telegram notify failed", e));
        }
      }
      // Same auto-claim behavior extended to Doctors (Manager Performance
      // Management redesign — Doctors.assignedRep is new; every pre-existing
      // doctor row is unassigned until claimed this way or set manually by a
      // manager). No cross-rep Telegram/push notification for doctors yet —
      // that flow was built specifically around pharmacy territory disputes;
      // reusing it here isn't asked for, so a doctor visited by a second rep
      // just leaves the original assignment alone with no separate alert.
      if (matchedDoctor && !matchedDoctor.assignedRep) {
        await db.updateRowAtPosition("Doctors", matchedDoctor._row, { ...matchedDoctor, assignedRep: req.repName });
      }
      // Same auto-claim behavior extended to Nutritionists/Dietitians.
      if (matchedNutritionist && !matchedNutritionist.assignedRep) {
        await db.updateRowAtPosition("Nutritionists", matchedNutritionist._row, { ...matchedNutritionist, assignedRep: req.repName });
      }
    }

    // Cross-checks the check-in GPS against the pharmacy's own saved
    // location (geocoded address or a GPS fix from when it was added) —
    // this is what actually answers "were they really there," not just
    // that some GPS was captured. Only meaningful once the pharmacy has a
    // saved location of its own to compare against.
    if (isInPerson && matchedClient?.coordsLat && matchedClient?.coordsLng && coords?.lat && coords?.lng) {
      const distanceKm = haversineKmServer(Number(coords.lat), Number(coords.lng), Number(matchedClient.coordsLat), Number(matchedClient.coordsLng));
      if (distanceKm > LOCATION_MISMATCH_KM) {
        notifyManagers({
          title: "Check-in location mismatch",
          body: `${req.repName || "A rep"} checked in at ${matchedClient.name} but is ${distanceKm.toFixed(1)}km from its known location.`,
          url: "/",
        });
      }
    }

    const sampleRows = visit.mentionedItems
      .filter((it) => it.sampleStatus === "gave" || it.sampleStatus === "next_visit")
      .map((it) => ({
        id: `s${crypto.randomUUID()}`,
        doctorName: visit.client,
        productName: it.name,
        productId: it.productId,
        status: it.sampleStatus,
        repName: req.repName || "",
        visitId: visit.id,
        date: visit.time,
        qty: Number(it.qty) || 1,
        sampleType: it.sampleType === "patient" ? "patient" : "personal",
      }));
    if (sampleRows.length) await db.appendRows("Samples", sampleRows);

    // A patient sample physically handed over right now ("Gave it today")
    // draws down the prepared pool immediately, same as the manager's
    // "Given to rep" handoff already does — otherwise the stock count only
    // ever reflected pre-staged "need next visit" requests, never a direct
    // give. Personal-use items are the plain retail bottle and never touch
    // this pool (see adjustSamplePrepStock's own comment on floor-at-0).
    for (const row of sampleRows) {
      if (row.status === "gave" && row.sampleType === "patient") {
        await adjustSamplePrepStock(row.productId, row.productName, -row.qty, req.repName || "");
      }
    }

    if (competitorName && String(competitorName).trim()) {
      await db.appendRow("CompetitorSightings", {
        id: `cs${crypto.randomUUID()}`,
        visitId: visit.id,
        client: visit.client,
        repName: req.repName || "",
        competitorName: String(competitorName).trim(),
        notes: competitorNotes || "",
        date: visit.time,
      });
    }

    console.log(`visit save: done in ${Date.now() - startedAt}ms`);
    res.json({ ...visit, assignedRepWarning });
  } catch (e) {
    console.log(`visit save: failed after ${Date.now() - startedAt}ms`);
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Lets a rep go back and fix up the visit they just logged (forgot a note,
// forgot to flag a competitor, forgot an item mentioned) without it turning
// into a second, duplicate visit — Check-In's Back button routes here
// rather than re-submitting POST /api/visits. Client/coords/time are never
// touched here; only content a rep might realistically have missed.
app.patch("/api/visits/:id", async (req, res) => {
  try {
    const visits = await db.getAllRows("Visits");
    const visit = visits.find((v) => v.id === req.params.id);
    if (!visit) return res.status(404).json({ error: "Visit not found." });
    // A rep can fix up their own just-logged visit; not rewrite someone
    // else's — same boundary as who's allowed to delete one.
    if (req.role !== "manager" && visit.repName !== req.repName) {
      return res.status(403).json({ error: "You can only edit your own visits." });
    }

    const { notes, mentionedItems, competitorName, competitorNotes } = req.body;
    const patch = {};
    if (notes !== undefined) {
      patch.notes = notes || "";
      patch.objectionTag = resolveObjectionTag(req.body.objectionTag, notes);
    } else if (req.body.objectionTag !== undefined) {
      // Rep touched only the objection section, not the notes text itself.
      patch.objectionTag = resolveObjectionTag(req.body.objectionTag, visit.notes);
    }
    if (patch.objectionTag !== undefined) {
      // A resolution/notes with no tag makes no sense — clear them together
      // if the tag was cleared, same as the empty-tag case on first save.
      patch.objectionResolution = patch.objectionTag ? sanitizeObjectionResolution(req.body.objectionResolution) : "";
      patch.objectionNotes = patch.objectionTag && typeof req.body.objectionNotes === "string" ? req.body.objectionNotes.trim() : "";
    }
    if (Array.isArray(mentionedItems)) {
      patch.itemsMentioned = mentionedItems.length ? JSON.stringify(mentionedItems) : "";
    }
    // Doctor-visit redesign + quality-call planning fields — only ever sent
    // by the doctor branch of Check-In's Back/edit flow, but harmless (and
    // unused) if a pharmacy edit ever included them. Same allow-list
    // sanitizer as POST /api/visits. Note: interactionType is deliberately
    // NOT in this list and can never be changed here — see
    // PATCH /api/visits/:id/interaction-type below for the only sanctioned,
    // audited way to correct it after submission.
    const hasDoctorVisitFields = DOCTOR_VISIT_FIELD_NAMES.some((k) => req.body[k] !== undefined);
    if (hasDoctorVisitFields) {
      const sanitized = sanitizeDoctorVisitFields(req.body);
      patch.objective = sanitized.objective;
      patch.doctorNeeds = sanitized.doctorNeeds.length ? JSON.stringify(sanitized.doctorNeeds) : "";
      patch.reaction = sanitized.reaction; patch.concern = sanitized.concern;
      patch.doctorInsight = sanitized.doctorInsight; patch.commitment = sanitized.commitment;
      patch.patientsToTry = sanitized.patientsToTry;
      patch.callOutcome = sanitized.callOutcome; patch.keyLearning = sanitized.keyLearning; patch.nextAction = sanitized.nextAction;
      patch.treatmentGoal = sanitized.treatmentGoal; patch.keyMessage = sanitized.keyMessage;
      patch.plannedObjectionHandling = sanitized.plannedObjectionHandling; patch.plannedClose = sanitized.plannedClose;
      patch.buyingMotive = sanitized.buyingMotive; patch.customerComments = sanitized.customerComments;
    }
    // Keeps the two readable summary columns in sync with whatever this
    // edit actually touched — merged onto the EXISTING row first, since
    // patch here only ever carries the fields this one edit changed, not
    // every doctor-call field (e.g. editing just `notes` on a pharmacy
    // visit must not wipe out unrelated doctor fields that were never
    // sent in this request — there are none for a pharmacy visit, but the
    // merge is what makes that true in general, not a pharmacy-specific
    // assumption).
    if (patch.notes !== undefined || hasDoctorVisitFields) {
      patch.notesSummary = computeNotesSummary({ ...visit, ...patch });
    }
    if (Array.isArray(mentionedItems)) {
      patch.itemsSummary = computeItemsSummary(patch.itemsMentioned);
    }
    if (Object.keys(patch).length > 0) {
      await db.updateRowById("Visits", req.params.id, patch);
    }

    // A newly-flagged sample (added on this edit, not present at creation)
    // still gets its own Samples row, mirroring POST /api/visits — existing
    // sample rows are left alone, this only ever adds one, never removes.
    if (Array.isArray(mentionedItems)) {
      const existingSamples = await db.getAllRows("Samples");
      const alreadyLogged = new Set(existingSamples.filter((s) => s.visitId === req.params.id).map((s) => s.productId));
      const newSampleRows = mentionedItems
        .filter((it) => (it.sampleStatus === "gave" || it.sampleStatus === "next_visit") && !alreadyLogged.has(it.productId))
        .map((it) => ({
          id: `s${crypto.randomUUID()}`,
          doctorName: visit.client,
          productName: it.name,
          productId: it.productId,
          status: it.sampleStatus,
          repName: visit.repName || "",
          visitId: req.params.id,
          date: visit.time,
          qty: Number(it.qty) || 1,
          sampleType: it.sampleType === "patient" ? "patient" : "personal",
        }));
      if (newSampleRows.length) await db.appendRows("Samples", newSampleRows);
      // Same immediate stock draw-down as POST /api/visits — only for items
      // newly added on this edit (alreadyLogged already excludes anything
      // counted when the visit was first saved, so this can't double-decrement).
      for (const row of newSampleRows) {
        if (row.status === "gave" && row.sampleType === "patient") {
          await adjustSamplePrepStock(row.productId, row.productName, -row.qty, visit.repName || "");
        }
      }
    }

    // Same idea for a competitor sighting flagged on this edit — only added
    // if one wasn't already logged for this visit; never overwritten.
    if (competitorName && String(competitorName).trim()) {
      const existingSightings = await db.getAllRows("CompetitorSightings");
      const already = existingSightings.some((s) => s.visitId === req.params.id);
      if (!already) {
        await db.appendRow("CompetitorSightings", {
          id: `cs${crypto.randomUUID()}`,
          visitId: req.params.id,
          client: visit.client,
          repName: visit.repName || "",
          competitorName: String(competitorName).trim(),
          notes: competitorNotes || "",
          date: visit.time,
        });
      }
    }

    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// The ONLY sanctioned way to change a visit's interaction type after it's
// been submitted (Manager Performance Management redesign). A rep can never
// silently convert a Phone call into an In-person visit via the regular
// PATCH /api/visits/:id above (interactionType isn't in its patch list at
// all) — only a manager can correct it here, and only with a reason, which
// is written to AuditLog alongside the original/new values, who made the
// change, and when. The visit row itself is updated in place; its GPS
// verification fields are intentionally left as originally recorded (a type
// correction doesn't retroactively invent a location that was never
// captured).
app.patch("/api/visits/:id/interaction-type", requireManager, async (req, res) => {
  try {
    const { interactionType, reason } = req.body;
    if (!INTERACTION_TYPE_CODES.has(interactionType)) {
      return res.status(400).json({ error: "interactionType must be one of: " + [...INTERACTION_TYPE_CODES].join(", ") });
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "A reason is required to correct an interaction type." });
    }
    const visits = await db.getAllRows("Visits");
    const visit = visits.find((v) => v.id === req.params.id);
    if (!visit) return res.status(404).json({ error: "Visit not found." });
    const oldType = visit.interactionType || "in_person";
    if (oldType === interactionType) {
      return res.json({ ok: true, unchanged: true });
    }
    await db.updateRowById("Visits", req.params.id, { interactionType });
    await writeAuditLog({
      entityType: "visit_interaction_type",
      entityId: req.params.id,
      field: "interactionType",
      oldValue: oldType,
      newValue: interactionType,
      changedBy: req.repName || "Manager",
      reason: String(reason).trim(),
    });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Manager-only, paginated read of the audit trail — used by the "corrected"
// badge popover on a visit, the Targets page's change history, and anywhere
// else a manager needs to see who changed what and why.
app.get("/api/audit-log", requireManager, async (req, res) => {
  try {
    const { entityType, entityId } = req.query;
    let rows = await db.getAllRows("AuditLog");
    if (entityType) rows = rows.filter((r) => r.entityType === entityType);
    if (entityId) rows = rows.filter((r) => r.entityId === entityId);
    rows.sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt));
    const limit = clampLimit(req.query.limit, 100, 500);
    res.json({ entries: rows.slice(0, limit) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Pharmacy sample-giving, asked right after the order question in Check-In
// — separate from the doctor "items mentioned" flow above (which predates
// quantity tracking), so this is the one place item + qty samples get
// recorded. Reuses the Samples sheet's "doctorName" column as a generic
// recipient-name field — same underlying data, just also used for
// pharmacies now.
app.post("/api/samples", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Reps only." });
    const { entityName, visitId, items } = req.body;
    if (!entityName || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "entityName and at least one item are required" });
    }
    const now = new Date().toISOString();
    const rows = items
      .filter((it) => it.name && Number(it.qty) > 0)
      .map((it) => ({
        id: `s${crypto.randomUUID()}`,
        doctorName: entityName,
        productName: it.name,
        productId: it.productId || "",
        status: "gave",
        repName: req.repName,
        visitId: visitId || "",
        date: now,
        qty: Number(it.qty),
      }));
    if (rows.length === 0) return res.status(400).json({ error: "No valid items to save." });
    await db.appendRows("Samples", rows);
    res.json({ ok: true, count: rows.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/followups", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Only reps can schedule follow-ups." });
    const { entityName, entityType, presetKey, days: customDays, visitId, smartiObjective } = req.body;
    if (!entityName || !entityType) {
      return res.status(400).json({ error: "entityName and entityType are required" });
    }
    // Either a preset (2d/1w/1m/…) or a rep-typed custom day count — never
    // both. Custom is capped at a year out so a typo (e.g. an extra digit)
    // can't silently schedule a follow-up decades in the future.
    let days;
    if (presetKey) {
      const preset = FOLLOWUP_PRESETS[presetKey];
      if (!preset) return res.status(400).json({ error: "Invalid presetKey" });
      days = preset.days;
    } else {
      days = Number(customDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        return res.status(400).json({ error: "Custom follow-up must be a whole number of days between 1 and 365." });
      }
    }
    const followUp = {
      id: `fu${crypto.randomUUID()}`,
      entityName,
      entityType,
      repName: req.repName,
      dueDate: addDaysToTodayStr(days),
      status: "pending",
      visitId: visitId || "",
      createdAt: new Date().toISOString(),
      // Doctors and nutritionists/dietitians only (both get the same rich
      // clinical flow) — the rep's own stated goal for the *next* visit,
      // carried forward so the Telegram reminder when it comes due can
      // remind them what they committed to, not just that a visit is due.
      smartiObjective: (entityType === "doctor" || entityType === "nutritionist") && smartiObjective ? String(smartiObjective).trim() : "",
      // My Schedule defaults — every check-in-created follow-up is
      // schedule-ready with no extra question asked during check-in: it
      // always participates in the default "1 day before" Telegram digest
      // (see checkTomorrowScheduleDigest) exactly like a manual meeting
      // left at its own default reminder setting.
      type: "FOLLOW_UP",
      purpose: "Follow-up",
      reminderEnabled: "true",
      reminderOffset: "1d",
    };
    await db.appendRow("FollowUps", followUp);

    // For doctors and nutritionists/dietitians, pull whichever items the rep
    // already tagged "Give next visit" in step 1 (Samples rows with
    // status=next_visit) and stamp them onto the follow-up automatically —
    // no separate question to the rep, since step 1's tagging already
    // answered it. checkSampleReminders uses this to tell the manager what
    // to have ready, 2 days out.
    if (entityType === "doctor" || entityType === "nutritionist") {
      const samples = await db.getAllRows("Samples");
      const matches = samples.filter((s) => (s.doctorName || "").toLowerCase().trim() === entityName.toLowerCase().trim());
      const latestByProduct = new Map();
      matches.forEach((s) => {
        const existing = latestByProduct.get(s.productId);
        // >= (not >) so that on an exact-tied timestamp the later-appended
        // row (later in sheet/array order, same visit) wins — otherwise a
        // same-visit "gave" + "next_visit" pair for one product could leave
        // the "gave" row stuck in the map and silently drop the request.
        if (!existing || new Date(s.date) >= new Date(existing.date)) latestByProduct.set(s.productId, s);
      });
      // Manager-fulfillment fields (qty/managerStatus/prepared*/given*) live
      // right on each item here rather than in a separate table — this
      // array already IS the one request record a manager needs to act on,
      // keyed by followUp.id + productId (see GET/PATCH /api/sample-fulfillments).
      const items = [...latestByProduct.values()]
        .filter((s) => s.status === "next_visit")
        .map((s) => ({
          productId: s.productId, name: s.productName,
          sampleType: s.sampleType === "patient" ? "patient" : "personal",
          // The quantity the rep actually asked for at check-in (defaults to
          // 1 only for pre-existing rows saved before this field existed).
          qty: Number(s.qty) || 1, managerStatus: "", preparedAt: "", preparedBy: "", givenAt: "", givenBy: "",
        }));
      console.log(`sample-request check: entityName="${entityName}" visitId=${visitId || ""} samplesTotal=${samples.length} matchesForDoctor=${matches.length} itemsNeedingSample=${items.length}`);
      if (items.length) {
        await db.updateRowById("FollowUps", followUp.id, {
          needsSample: "true",
          sampleItems: JSON.stringify(items),
        });
        // Immediate heads-up, in addition to checkSampleReminders' later 0-2-day
        // nudge — gives the manager real lead time to prepare/order samples
        // instead of only a couple of days' notice.
        (async () => {
          try {
            if (!telegram.isConfigured()) {
              console.log("sample-request telegram: skipped, telegram.isConfigured() is false");
              return;
            }
            const settings = await db.getSettings();
            if (!settings.managerTelegramChatId) {
              console.log("sample-request telegram: skipped, no managerTelegramChatId in settings");
              return;
            }
            const itemsText = items.map((it) => it.name).join(", ");
            await telegram.sendMessage(
              settings.managerTelegramChatId,
              `📋 Sample request — <b>${escapeHtml(req.repName)}</b> asked to bring <b>${escapeHtml(itemsText)}</b> for the next visit to <b>${escapeHtml(entityName)}</b>, planned for ${followUp.dueDate}. Please start preparing.`
            );
            console.log(`sample-request telegram: sent to chatId=${settings.managerTelegramChatId} items="${itemsText}"`);
            notifyManagers({ title: "Sample request", body: `${req.repName} needs ${itemsText} ready for ${entityName} on ${followUp.dueDate}`, url: "/" }).catch(() => {});
          } catch (e) {
            console.error("immediate sample-request telegram notify failed", e);
          }
        })();
      }
    }

    res.json(followUp);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Recorded as its own FollowUps row (status "stopped") rather than mutating
// an existing one, same as the Telegram "🚫 Not interested — stop" path —
// keeps a full timeline per entity instead of overwriting history. The
// optional reason is what lets the visit-frequency analysis later explain
// *why* a pharmacy/doctor dropped off, not just that it did.
app.post("/api/followups/stop", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Only reps can do this." });
    const { entityName, entityType, reason, visitId } = req.body;
    if (!entityName || !entityType) {
      return res.status(400).json({ error: "entityName and entityType are required" });
    }
    const followUp = {
      id: `fu${crypto.randomUUID()}`,
      entityName,
      entityType,
      repName: req.repName,
      dueDate: "",
      status: "stopped",
      visitId: visitId || "",
      createdAt: new Date().toISOString(),
      stopReason: (reason || "").trim(),
    };
    await db.appendRow("FollowUps", followUp);
    res.json(followUp);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- My Schedule (calendar + manual meetings) ----------
// Manual meetings live in the SAME FollowUps tab as check-in-driven
// follow-ups (type: "MEETING" vs "FOLLOW_UP") rather than a parallel table —
// the calendar reads one list, not two. No visitId is ever attached here,
// matching the spec's explicit "must NOT require a check-in."
const MEETING_PURPOSES = new Set(["Product presentation", "Follow-up", "Meeting", "Order discussion", "New product introduction", "Other"]);
const REMINDER_OFFSETS = new Set(["1d", "2d", "1h", "none"]);
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

app.post("/api/schedule/meetings", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Only reps can schedule meetings." });
    const { entityName, entityType, date, time, purpose, notes, reminderEnabled, reminderOffset } = req.body;
    if (!entityName || !String(entityName).trim()) return res.status(400).json({ error: "A contact name is required." });
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "A valid date is required." });
    if (!time || !TIME_RE.test(time)) return res.status(400).json({ error: "A valid time (HH:MM) is required." });
    const offset = REMINDER_OFFSETS.has(reminderOffset) ? reminderOffset : "1d";
    const meeting = {
      id: `fu${crypto.randomUUID()}`,
      entityName: String(entityName).trim(),
      // "other" covers the free-text fallback for a contact not found in
      // Clients/Doctors — never validated against those tabs server-side,
      // same as entityType already isn't for check-in-created follow-ups.
      entityType: entityType || "other",
      repName: req.repName,
      dueDate: date,
      dueTime: time,
      status: "pending",
      visitId: "",
      createdAt: new Date().toISOString(),
      type: "MEETING",
      purpose: MEETING_PURPOSES.has(purpose) ? purpose : "Meeting",
      notes: (notes || "").trim(),
      reminderEnabled: reminderEnabled === false ? "false" : "true",
      reminderOffset: offset,
    };
    await db.appendRow("FollowUps", meeting);
    res.json(meeting);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Shared by the in-app "Reschedule" action AND the Telegram snooze/preset-
// reschedule buttons (handleFollowUpCallback) — marks the old row
// "rescheduled", never "done", so a snoozed/rescheduled activity is never
// miscounted as completed, and appends a new pending row carrying every
// other field forward, linked back via rescheduledFromId for a queryable
// audit chain.
async function rescheduleFollowUp(oldRow, newDate, newTime) {
  await db.updateRowById("FollowUps", oldRow.id, { status: "rescheduled" });
  const newRow = {
    id: `fu${crypto.randomUUID()}`,
    entityName: oldRow.entityName,
    entityType: oldRow.entityType,
    repName: oldRow.repName,
    dueDate: newDate,
    dueTime: newTime || "",
    status: "pending",
    visitId: oldRow.visitId || "",
    createdAt: new Date().toISOString(),
    needsSample: oldRow.needsSample || "",
    sampleItems: oldRow.sampleItems || "",
    smartiObjective: oldRow.smartiObjective || "",
    type: oldRow.type || "FOLLOW_UP",
    purpose: oldRow.purpose || "",
    notes: oldRow.notes || "",
    reminderEnabled: oldRow.reminderEnabled || "true",
    reminderOffset: oldRow.reminderOffset || "1d",
    rescheduledFromId: oldRow.id,
  };
  await db.appendRow("FollowUps", newRow);
  return newRow;
}

const SCHEDULE_RESOLVED_STATUSES = new Set(["done", "cancelled", "stopped", "rescheduled"]);

// A rep can only act on their own schedule; a manager can act on any rep's
// (same ownership rule as everywhere else activity-level data is touched).
function canActOnFollowUp(req, row) {
  return req.role === "manager" || (req.repName && row.repName === req.repName);
}

app.patch("/api/schedule/:id/complete", async (req, res) => {
  try {
    const rows = await db.getAllRows("FollowUps");
    const row = rows.find((f) => f.id === req.params.id);
    if (!row) return res.status(404).json({ error: "Activity not found." });
    if (!canActOnFollowUp(req, row)) return res.status(403).json({ error: "You can only act on your own schedule." });
    if (SCHEDULE_RESOLVED_STATUSES.has(row.status)) return res.status(400).json({ error: "This activity is already resolved." });

    let visit = null;
    if (row.type === "MEETING") {
      await db.updateRowById("FollowUps", row.id, { status: "done", completedAt: new Date().toISOString() });
    } else {
      // Same function the Telegram "Sign in" button already calls — this IS
      // the connection to the existing check-in/visit workflow, not a
      // reimplementation of it.
      visit = await createVisitFromFollowUp(row);
      await db.updateRowById("FollowUps", row.id, { status: "done", completedAt: new Date().toISOString(), visitId: visit.id });
    }
    res.json({ ok: true, visit });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/schedule/:id/reschedule", async (req, res) => {
  try {
    const { newDate, newTime } = req.body;
    if (!newDate || !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return res.status(400).json({ error: "A valid new date is required." });
    if (newTime && !TIME_RE.test(newTime)) return res.status(400).json({ error: "Invalid time format." });
    const rows = await db.getAllRows("FollowUps");
    const row = rows.find((f) => f.id === req.params.id);
    if (!row) return res.status(404).json({ error: "Activity not found." });
    if (!canActOnFollowUp(req, row)) return res.status(403).json({ error: "You can only act on your own schedule." });
    if (SCHEDULE_RESOLVED_STATUSES.has(row.status)) return res.status(400).json({ error: "This activity is already resolved." });
    const newRow = await rescheduleFollowUp(row, newDate, newTime);
    res.json(newRow);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/schedule/:id/cancel", async (req, res) => {
  try {
    const rows = await db.getAllRows("FollowUps");
    const row = rows.find((f) => f.id === req.params.id);
    if (!row) return res.status(404).json({ error: "Activity not found." });
    if (!canActOnFollowUp(req, row)) return res.status(403).json({ error: "You can only act on your own schedule." });
    if (SCHEDULE_RESOLVED_STATUSES.has(row.status)) return res.status(400).json({ error: "This activity is already resolved." });
    await db.updateRowById("FollowUps", row.id, { status: "cancelled", cancelledAt: new Date().toISOString() });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/visits/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Visits", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Lets a rep (or manager) discard a visit they're in the middle of logging,
// or one they just saved and immediately regret — not just the manager-only
// admin delete above. Cascade-deletes every row tied to this visit
// (children first, the Visit row itself last) so a crash partway through
// leaves the Visit row as an anchor a retried call can still find and finish
// cleaning up from, rather than orphaning rows with no parent to locate them
// by. A visit already gone (or never existed) is treated as success — from
// the rep's perspective "it no longer exists" is exactly what Cancel wanted.
async function deleteRowsByVisitId(tab, visitId) {
  const rows = await db.getAllRows(tab);
  for (const row of rows.filter((r) => r.visitId === visitId)) {
    await db.deleteRowById(tab, row.id);
  }
}
app.post("/api/visits/:id/cancel", async (req, res) => {
  try {
    const visits = await db.getAllRows("Visits");
    const visit = visits.find((v) => v.id === req.params.id);
    if (!visit) return res.json({ ok: true });
    // Same ownership boundary as editing/deleting a visit elsewhere — a rep
    // can discard their own just-logged visit, not someone else's.
    if (req.role !== "manager" && visit.repName !== req.repName) {
      return res.status(403).json({ error: "You can only cancel your own visits." });
    }
    const orders = (await db.getAllRows("Orders")).filter((o) => o.visitId === visit.id);
    if (orders.some((o) => o.posEntered === "true")) {
      return res.status(409).json({ error: "An order from this visit has already been entered in POS and can no longer be cancelled this way." });
    }
    await deleteRowsByVisitId("Samples", visit.id);
    await deleteRowsByVisitId("FollowUps", visit.id);
    await deleteRowsByVisitId("CompetitorSightings", visit.id);
    await deleteRowsByVisitId("VisitComments", visit.id);
    await deleteRowsByVisitId("Orders", visit.id);
    await db.deleteRowById("Visits", visit.id);
    if (visit.repName) {
      notifyManagers({
        title: "Visit cancelled",
        body: `${visit.repName} cancelled a visit to ${visit.client} that was already logged.`,
        url: "/",
      });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A supervisor (or manager) can leave a note on any rep's visit — "you
// should've asked about X here" — right from the Locations view where
// they're already looking at who visited what. The visiting rep gets a push
// notification and sees it back in their own Check-In history.
app.post("/api/visits/:id/comments", async (req, res) => {
  try {
    if (req.role !== "manager" && !(req.role === "rep" && req.isSupervisor)) {
      return res.status(403).json({ error: "Managers and supervisors only." });
    }
    const { text } = req.body;
    if (!text || !text.trim()) return res.status(400).json({ error: "Comment text is required." });
    const visits = await db.getAllRows("Visits");
    const visit = visits.find((v) => v.id === req.params.id);
    if (!visit) return res.status(404).json({ error: "Visit not found." });

    const comment = {
      id: `vc${crypto.randomUUID()}`,
      visitId: req.params.id,
      authorName: req.role === "manager" ? "Manager" : req.repName,
      text: text.trim(),
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("VisitComments", comment);
    if (visit.repName) {
      notifyRep(visit.repName, {
        title: "New comment on your visit",
        body: `${comment.authorName} commented on your visit to ${visit.client}`,
        url: "/",
      });
    }
    res.json(comment);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/punch", async (req, res) => {
  const startedAt = Date.now();
  try {
    if (!req.repName) return res.status(403).json({ error: "Reps only." });
    const { type, coords } = req.body;
    if (type !== "in" && type !== "out") return res.status(400).json({ error: "type must be 'in' or 'out'" });
    const log = await db.getAllRows("PunchLog");
    const mine = log.filter((p) => p.repName === req.repName).sort((a, b) => new Date(b.time) - new Date(a.time));
    let currentlyIn = mine.length > 0 && mine[0].type === "in";

    // A dangling "in" from a previous day (missed by the scheduled 9pm
    // auto-close — the free-tier server can be asleep at that exact hour,
    // or it just hasn't run yet today) would otherwise block every future
    // punch-in forever: the server refuses a new "in" while the last one is
    // still open, but the app requires a fresh punch specifically for
    // today. Close it out right now instead of leaving the rep stuck.
    // Previously this — and the scheduled 9pm auto-close — flagged the
    // closed entry as needing the rep's confirmation before a new punch-in
    // was allowed, checked against their *entire* punch history. That
    // full-history check was the actual bug: the client only ever showed a
    // confirm screen for the single latest punch, so an older unconfirmed
    // entry (e.g. from an earlier stale-close) left a rep permanently
    // blocked here with no UI able to resolve it. Auto-closes are now just
    // accepted outright — no confirmation step, nothing to get stuck on.
    if (type === "in" && currentlyIn && beirutDateStr(new Date(mine[0].time)) !== beirutDateStr(new Date())) {
      const staleClose = {
        id: `pl${crypto.randomUUID()}`,
        repName: req.repName,
        type: "out",
        time: new Date().toISOString(),
        coordsLat: "",
        coordsLng: "",
        auto: "true",
        confirmed: "true",
      };
      await db.appendRow("PunchLog", staleClose);
      currentlyIn = false;
    }

    if (type === "in" && currentlyIn) return res.status(400).json({ error: "Already punched in." });
    if (type === "out" && !currentlyIn) return res.status(400).json({ error: "Not punched in." });
    const entry = {
      id: `pl${crypto.randomUUID()}`,
      repName: req.repName,
      type,
      time: new Date().toISOString(),
      coordsLat: coords ? coords.lat : "",
      coordsLng: coords ? coords.lng : "",
      auto: "",
      confirmed: "true",
    };
    await db.appendRow("PunchLog", entry);
    if (type === "in") {
      db.getSettings().then((settings) => {
        if (!settings.managerTelegramChatId) return;
        const timeStr = new Date(entry.time).toLocaleTimeString("en-US", { timeZone: "Asia/Beirut", hour: "numeric", minute: "2-digit" });
        telegram.sendMessage(settings.managerTelegramChatId, `🟢 ${req.repName} punched in at ${timeStr}.`)
          .catch((e) => console.error("punch-in telegram notify failed", e));
      }).catch((e) => console.error("punch-in telegram notify failed", e));
    }
    console.log(`punch: done in ${Date.now() - startedAt}ms`);
    res.json(entry);
  } catch (e) {
    console.log(`punch: failed after ${Date.now() - startedAt}ms`);
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/orders", async (req, res) => {
  try {
    const { clientName, visitId, items, discountRate } = req.body;
    if (!clientName || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "clientName and at least one item are required" });
    }
    // Resolved once, up front — used both for the sales/med-rep permission
    // check right below and for discount resolution further down.
    const allClients = await db.getAllRows("Clients");
    const matchedClient = allClients.find((c) => c.name.toLowerCase().trim() === clientName.toLowerCase().trim());

    // Enforced here too, not just hidden in Check-In's entity-type toggle —
    // a sales rep (Pharmacies + Supplement Stores) or med rep (Doctors +
    // Nutritionists/Dietitians — doctors don't take orders, so this only
    // ever means Nutritionists here) can't place an order outside their
    // category via the API directly either. Neither flag set means this rep
    // hasn't been categorized — allowed everywhere, same as before the
    // sales/med split existed.
    const repHasAnyType = req.isSalesRep || req.isMedRep;
    if (repHasAnyType) {
      if (matchedClient && !req.isSalesRep) {
        return res.status(403).json({ error: "Your account doesn't include pharmacy/supplement store orders." });
      }
      if (!matchedClient && !req.isMedRep) {
        return res.status(403).json({ error: "Your account doesn't include nutritionist orders." });
      }
    }
    const cleanItems = buildCleanOrderItems(items);

    const offerError = await validateOfferGroups(cleanItems);
    if (offerError) return res.status(400).json({ error: offerError });

    const total = cleanItems.reduce((sum, it) => sum + it.qty * it.unitPrice, 0);

    // The pharmacy's negotiated trade discount (22.5%, 35%, or a one-off
    // exception) comes off the list-price total on top of any buy-X-get-Y
    // offer already baked into the free items above — that's what actually
    // gets collected, and it's what "sales" should mean in every report.
    // The rep can override the pharmacy's standard rate for this one order
    // (an exception) by sending a different discountRate explicitly.
    let appliedDiscountRate = Number(discountRate) || 0;
    if (discountRate === undefined || discountRate === null || discountRate === "") {
      if (matchedClient?.discountRate) {
        appliedDiscountRate = Number(matchedClient.discountRate);
      } else {
        // Not a pharmacy/supplement store — check Nutritionists/Dietitians
        // too, the only other entity type that can place orders.
        const nutritionists = await db.getAllRows("Nutritionists");
        const matchedNutritionist = nutritionists.find((n) => n.name.toLowerCase().trim() === clientName.toLowerCase().trim());
        appliedDiscountRate = matchedNutritionist?.discountRate ? Number(matchedNutritionist.discountRate) : 0;
      }
    }
    const netTotal = total * (1 - appliedDiscountRate / 100);

    // The 35% total-effective-discount cap only ever applies to an invoice
    // that actually carries a promotional offer — never to an ordinary
    // invoice, however high its registered discount. Checked against the
    // FULL-PRECISION percentage (never the rounded display value) so a
    // true 35.01% can never slip through just because it rounds to
    // "35.00%". See effectiveDiscount.js for the full rationale.
    const capCheck = evaluatePromotionalCap(cleanItems, netTotal);
    if (capCheck.exceeded) {
      return res.status(400).json({
        error: `This order's total effective discount is ${capCheck.effectiveDiscountPct.toFixed(2)}% — a promotional invoice can't exceed ${MAX_PROMOTIONAL_EFFECTIVE_DISCOUNT_PCT}%. Edit the additional discount, change the promotional offer, or save this order for later.`,
        effectiveDiscountPct: Math.round(capCheck.effectiveDiscountPct * 100) / 100,
        maxEffectiveDiscountPct: MAX_PROMOTIONAL_EFFECTIVE_DISCOUNT_PCT,
      });
    }

    // An offer more generous than the "7+1" ceiling (see
    // offerEligibility.js) always needs the Head of Sales's sign-off,
    // regardless of this customer's history — the order is still saved
    // (never lost, never rejected outright), just held pending instead of
    // going straight to "confirmed".
    const offerById = new Map((await db.getAllRows("Offers")).map(parseOffer).map((o) => [o.id, o]));
    const needsOfferApproval = orderNeedsOfferApproval(cleanItems, offerById);

    const order = {
      id: `ord${crypto.randomUUID()}`,
      clientName,
      visitId: visitId || "",
      repName: req.repName || "",
      date: new Date().toISOString(),
      items: JSON.stringify(cleanItems),
      total,
      status: needsOfferApproval ? "pending_offer_approval" : "confirmed",
      discountRate: appliedDiscountRate,
      netTotal,
    };
    await db.appendRow("Orders", order);
    // A client with no registered discount yet gets one established from
    // their very first confirmed invoice (Part 3 — Permanent Customer
    // Discount Management, req 7) — purely automatic, with none of the
    // confirmation/audit-trail/manager-notification ceremony a deliberate
    // PERMANENT CHANGE gets below (see POST /:id/discount-change): nothing
    // is being changed here, just set for the first time so the rep never
    // has to re-enter the same discount on every future order. Once this
    // fires, discountRate is no longer "", so it never fires again for
    // this client — naturally a one-time "first invoice" event.
    if (matchedClient && (matchedClient.discountRate === "" || matchedClient.discountRate === undefined)) {
      db.updateRowById("Clients", matchedClient.id, { discountRate: appliedDiscountRate }).catch((e) => console.error("auto-establish discount failed", e));
    }
    if (needsOfferApproval) {
      notifyOfferApprovalNeeded(order, cleanItems, total, appliedDiscountRate, netTotal, offerById);
    } else {
      notifyManagers({ title: "New order placed", body: `${clientName} — ${netTotal.toFixed(2)} collected (list ${total.toFixed(2)})`, url: "/" });
      notifySupervisorOrderTelegram(order, cleanItems, total, appliedDiscountRate, netTotal, "🧾 New order —");
    }
    res.json(parseOrder(order));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Lets the rep who placed an order fix a mistake themselves — wrong
// quantity, missing item, wrong discount — without going through the
// manager-approval delete flow. Only allowed while the Head of Sales hasn't
// entered it in the POS yet: once posEntered is true the order is locked,
// since by then it may already be reflected in real accounting/inventory.
app.patch("/api/orders/:id", async (req, res) => {
  try {
    const orders = await db.getAllRows("Orders");
    const order = orders.find((o) => o.id === req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.posEntered === "true") {
      return res.status(403).json({ error: "This order has already been entered in POS and can no longer be edited." });
    }
    if (order.status === "deletion_requested") {
      return res.status(400).json({ error: "This order has a pending deletion request — resolve that first." });
    }
    if (req.role !== "manager" && order.repName !== req.repName) {
      return res.status(403).json({ error: "You can only edit your own orders." });
    }

    const { items, discountRate } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "At least one item is required" });
    }
    const cleanItems = buildCleanOrderItems(items);

    const offerError = await validateOfferGroups(cleanItems);
    if (offerError) return res.status(400).json({ error: offerError });

    const total = cleanItems.reduce((sum, it) => sum + it.qty * it.unitPrice, 0);
    const appliedDiscountRate = discountRate === undefined || discountRate === null || discountRate === ""
      ? Number(order.discountRate) || 0
      : Number(discountRate) || 0;
    const netTotal = total * (1 - appliedDiscountRate / 100);

    // Same 35% promotional cap as order creation — an edit that pushes a
    // promotional order's effective discount over the line must be
    // rejected just as firmly as creating one that way in the first place.
    const capCheck = evaluatePromotionalCap(cleanItems, netTotal);
    if (capCheck.exceeded) {
      return res.status(400).json({
        error: `This order's total effective discount is ${capCheck.effectiveDiscountPct.toFixed(2)}% — a promotional invoice can't exceed ${MAX_PROMOTIONAL_EFFECTIVE_DISCOUNT_PCT}%. Edit the additional discount, change the promotional offer, or save this order for later.`,
        effectiveDiscountPct: Math.round(capCheck.effectiveDiscountPct * 100) / 100,
        maxEffectiveDiscountPct: MAX_PROMOTIONAL_EFFECTIVE_DISCOUNT_PCT,
      });
    }

    const offerById = new Map((await db.getAllRows("Offers")).map(parseOffer).map((o) => [o.id, o]));
    const needsOfferApproval = orderNeedsOfferApproval(cleanItems, offerById);
    const patch = {
      items: JSON.stringify(cleanItems), total, discountRate: appliedDiscountRate, netTotal,
      // An edit that introduces an above-ceiling offer re-triggers
      // approval even if the order was already confirmed; an edit that
      // REMOVES the last above-ceiling offer line is left as whatever its
      // status already was rather than auto-reverting to "confirmed" —
      // that's still the Head of Sales's call, same as any other pending
      // approval they haven't acted on yet.
      status: needsOfferApproval ? "pending_offer_approval" : order.status,
    };
    await db.updateRowById("Orders", order.id, patch);
    const updated = { ...order, ...patch };
    if (needsOfferApproval) {
      notifyOfferApprovalNeeded(updated, cleanItems, total, appliedDiscountRate, netTotal, offerById);
    } else {
      notifySupervisorOrderTelegram(updated, cleanItems, total, appliedDiscountRate, netTotal, "✏️ Order updated —");
    }
    res.json(parseOrder(updated));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/orders/:id/request-delete", async (req, res) => {
  try {
    const ok = await db.updateRowById("Orders", req.params.id, { status: "deletion_requested" });
    if (!ok) return res.status(404).json({ error: "Order not found" });
    notifyManagers({ title: "Order deletion requested", body: "A rep asked to delete an order — review in the Orders tab.", url: "/" });

    const orders = await db.getAllRows("Orders");
    const order = orders.find((o) => o.id === req.params.id);
    if (order) {
      const settings = await db.getSettings();
      const msg = `🗑 <b>${escapeHtml(req.repName || "A rep")}</b> asked to delete the order for <b>${escapeHtml(order.clientName)}</b> (${(Number(order.total) || 0).toFixed(2)}).`;
      const buttons = {
        inline_keyboard: [[
          { text: "🗑 Delete", callback_data: `orddel:${order.id}` },
          { text: "Keep it", callback_data: `ordkeep:${order.id}` },
        ]],
      };
      if (settings.managerTelegramChatId) {
        telegram.sendMessage(settings.managerTelegramChatId, msg, buttons).catch((e) => console.error("order-delete telegram (manager) failed", e));
      }
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Head of Sales in-app decision on a "pending_offer_approval" order —
// same resolution path as the Telegram Accept/Reject buttons (see
// resolveOfferApproval). Gated the same way Training/Locations/
// Performance team-wide views are: manager OR the isSupervisor rep flag,
// since "Head of Sales" is that flag, not a separate role.
app.post("/api/orders/:id/approve-offer", requireAuth, async (req, res) => {
  if (!(req.role === "manager" || req.isSupervisor)) return res.status(403).json({ error: "Head of Sales or managers only." });
  try {
    const result = await resolveOfferApproval(req.params.id, "approve", req.role === "manager" ? "Manager" : req.repName);
    if (result.notFound) return res.status(404).json({ error: "Order not found" });
    if (!result.ok) return res.status(409).json({ error: "Already handled." });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/orders/:id/reject-offer", requireAuth, async (req, res) => {
  if (!(req.role === "manager" || req.isSupervisor)) return res.status(403).json({ error: "Head of Sales or managers only." });
  try {
    const result = await resolveOfferApproval(req.params.id, "reject", req.role === "manager" ? "Manager" : req.repName);
    if (result.notFound) return res.status(404).json({ error: "Order not found" });
    if (!result.ok) return res.status(409).json({ error: "Already handled." });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/orders/:id/approve-delete", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Orders", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/orders/:id/deny-delete", requireManager, async (req, res) => {
  try {
    const ok = await db.updateRowById("Orders", req.params.id, { status: "confirmed" });
    if (!ok) return res.status(404).json({ error: "Order not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/orders/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Orders", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Internal POS-entry confirmation — restricted to the Head of Sales (the
// rep flagged as supervisor), not the manager, per explicit request. Only
// ever touches these three fields: never the order's items, pricing,
// discount, total, or status. Doesn't reset on any schedule — an order
// stays "Pending POS" indefinitely until this is called.
app.patch("/api/orders/:id/pos-entered", async (req, res) => {
  try {
    if (!(req.role === "rep" && req.isSupervisor)) {
      return res.status(403).json({ error: "Only the Head of Sales can mark an order as POS entered." });
    }
    const patch = {
      posEntered: "true",
      posEnteredAt: new Date().toISOString(),
      posEnteredBy: req.repName || "",
    };
    const ok = await db.updateRowById("Orders", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Order not found" });
    res.json({ ok: true, ...patch });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/offers", requireManager, async (req, res) => {
  try {
    const { label, buyQty, getQty, expiresAt } = req.body;
    if (!label || !buyQty || !getQty) return res.status(400).json({ error: "label, buyQty and getQty are required" });
    const offer = {
      id: `offer${crypto.randomUUID()}`,
      label: String(label).trim(),
      buyQty: Number(buyQty),
      getQty: Number(getQty),
      expiresAt: expiresAt || "",
      active: "true",
    };
    await db.appendRow("Offers", offer);
    res.json(parseOffer(offer));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/offers/:id", requireManager, async (req, res) => {
  try {
    const patch = {};
    if (req.body.active !== undefined) patch.active = req.body.active ? "true" : "false";
    const ok = await db.updateRowById("Offers", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Offer not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/offers/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Offers", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Training videos ------------------------------------------------------
// Video files are never uploaded through this app — a manager uploads the
// file directly into the private R2 bucket via the Cloudflare dashboard,
// then pastes its object key (filename) here along with the quiz JSON.
// This app never stores or serves the video itself, only that key and the
// quiz.
app.get("/api/training-videos", requireTabAccess("training"), async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingVideos");
    const videos = rows.map((v) => parseTrainingVideo(v)).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ videos });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/training-videos/:id", requireTabAccess("training"), async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingVideos");
    const video = rows.find((v) => v.id === req.params.id);
    if (!video) return res.status(404).json({ error: "Training video not found" });
    res.json(parseTrainingVideo(video, { includeQuiz: true, includeR2Key: req.role === "manager" }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/training-videos", requireManager, async (req, res) => {
  try {
    const { title, r2ObjectKey, quiz } = req.body;
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });
    if (!r2ObjectKey || !String(r2ObjectKey).trim()) {
      return res.status(400).json({ error: "r2ObjectKey is required" });
    }
    const quizError = validateTrainingQuiz(quiz);
    if (quizError) return res.status(400).json({ error: quizError });

    const cleanKey = String(r2ObjectKey).trim();
    await verifyR2ObjectExists(cleanKey);

    const video = {
      id: `tv${crypto.randomUUID()}`,
      title: String(title).trim(),
      r2ObjectKey: cleanKey,
      quiz: JSON.stringify(quiz),
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("TrainingVideos", video);
    res.json(parseTrainingVideo(video));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Lets a manager fix a mistake — a typo in the title, the wrong file
// pasted, a correction to the quiz JSON — without deleting and re-adding
// the video (which would lose its completion history, since progress rows
// reference this video's id). Each field is optional; only what's sent
// gets changed.
app.patch("/api/admin/training-videos/:id", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingVideos");
    const video = rows.find((v) => v.id === req.params.id);
    if (!video) return res.status(404).json({ error: "Training video not found" });

    const { title, r2ObjectKey, quiz } = req.body;
    const patch = {};
    if (title !== undefined) {
      if (!String(title).trim()) return res.status(400).json({ error: "title can't be empty" });
      patch.title = String(title).trim();
    }
    if (r2ObjectKey !== undefined) {
      const cleanKey = String(r2ObjectKey).trim();
      if (!cleanKey) return res.status(400).json({ error: "r2ObjectKey can't be empty" });
      await verifyR2ObjectExists(cleanKey);
      patch.r2ObjectKey = cleanKey;
    }
    if (quiz !== undefined) {
      const quizError = validateTrainingQuiz(quiz);
      if (quizError) return res.status(400).json({ error: quizError });
      patch.quiz = JSON.stringify(quiz);
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });

    await db.updateRowById("TrainingVideos", video.id, patch);
    res.json(parseTrainingVideo({ ...video, ...patch }, { includeQuiz: true, includeR2Key: true }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Deliberately doesn't touch TrainingProgress rows referencing this video —
// completion history stays as a record of what an employee actually did,
// same as deleting an Offer doesn't retroactively change past orders that
// used it.
app.delete("/api/admin/training-videos/:id", requireManager, async (req, res) => {
  try {
    const ok = await db.deleteRowById("TrainingVideos", req.params.id);
    if (!ok) return res.status(404).json({ error: "Training video not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Any logged-in employee (rep or manager) can request a playback URL for
// any training video — there's no per-employee video assignment, everyone
// sees the same catalog. What's actually restricted is that this is the
// ONLY way to get a working URL at all: the token is short-lived and minted
// fresh per request, tied to nothing but "someone with a valid session
// asked for it right now."
app.get("/api/training-videos/:id/playback-url", requireTabAccess("training"), async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingVideos");
    const video = rows.find((v) => v.id === req.params.id);
    if (!video) return res.status(404).json({ error: "Training video not found" });
    const { url, expiresAt } = await createTrainingPlaybackUrl(video);
    res.json({ url, expiresAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/training-videos/:id/complete", requireTabAccess("training"), async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Employees only." });
    const videos = await db.getAllRows("TrainingVideos");
    const video = videos.find((v) => v.id === req.params.id);
    if (!video) return res.status(404).json({ error: "Training video not found" });
    const { quizResponses } = req.body;
    if (!Array.isArray(quizResponses)) return res.status(400).json({ error: "quizResponses must be an array" });

    // Retaking a video's quiz overwrites the same progress row rather than
    // piling up duplicates — "completed" is a single current fact per
    // employee per video, and the latest attempt is what matters.
    const progressRows = await db.getAllRows("TrainingProgress");
    const existing = progressRows.find((p) => p.employeeId === req.repName && p.videoId === video.id);
    const patch = { completedAt: new Date().toISOString(), quizResponses: JSON.stringify(quizResponses) };
    if (existing) {
      await db.updateRowById("TrainingProgress", existing.id, patch);
      return res.json(parseTrainingProgress({ ...existing, ...patch }));
    }
    const progress = { id: `tp${crypto.randomUUID()}`, employeeId: req.repName, videoId: video.id, ...patch };
    await db.appendRow("TrainingProgress", progress);
    res.json(parseTrainingProgress(progress));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Reps see only their own completion history (their quiz answers are their
// own); managers/supervisors get the team-wide view needed to actually
// track who completed what, matching the same access rule used for
// Locations and Performance.
app.get("/api/training-progress", requireTabAccess("training"), async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingProgress");
    let progress = rows.map(parseTrainingProgress);
    if (!(req.role === "manager" || req.isSupervisor)) {
      progress = progress.filter((p) => p.employeeId === req.repName);
    }
    res.json({ progress });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Monthly Med Rep Quiz ---------------------------------------------------
// A short, manager-authored refresher on HOW to approach a doctor and WHEN
// to give samples — habit reinforcement, not product/clinical knowledge
// (that's what Training videos and Product Expert -> Studies already cover).
// Reuses the exact same quiz JSON format and validation TrainingVideos.quiz
// already established (see validateTrainingQuiz above) rather than building
// a second question format. One quiz per calendar month, upserted by
// monthKey; one attempt per rep per month, never overwritten once
// submitted. Open to every employee (not gated on a Settings tab toggle,
// unlike Training/Recall) — this is a standing habit check for the whole
// field team, not an opt-in reference tool a manager turns on per rep.

function currentQuizMonthKey() {
  return todayBeirutStr().slice(0, 7);
}

// A real, usable quiz from day one rather than an empty admin screen a
// manager has to fill in before the feature means anything. Seeded ONCE,
// for whichever month is current the first time this runs — never
// overwrites a month a manager has already set up (checked by monthKey,
// same "don't clobber real data" rule every other seed function here
// follows), and a manager can freely edit or replace it afterward from
// Settings -> Monthly Med Rep Quiz.
const MONTHLY_QUIZ_STARTER = [
  {
    type: "multiple_choice",
    question: "You walk into a doctor's office you've never visited before, during their clinic hours. What's the right opening move?",
    options: [
      "Introduce yourself to the front desk/staff first and ask for a short, convenient time to meet the doctor — never interrupt a patient consultation",
      "Walk straight into the doctor's room since you're already there",
      "Leave samples with the receptionist and come back another day without trying to meet the doctor",
      "Wait outside the door until the doctor notices you",
    ],
    correct_answer: 0,
    explanation: "Respecting the clinic's flow builds trust from the very first visit — a doctor who feels interrupted mid-consultation remembers that, not your product.",
  },
  {
    type: "multiple_choice",
    question: "A doctor seems rushed and only has 2 minutes for you today. What should you do?",
    options: [
      "Rush through your full planned pitch anyway so you don't waste the trip",
      "Keep it short and focused — one key message, confirm when to follow up, and leave on good terms",
      "Reschedule entirely and leave without saying anything",
      "Wait around until they have more time",
    ],
    correct_answer: 1,
    explanation: "A short, respectful visit that ends well is worth more than a rushed, ignored pitch — it's what earns you a longer slot next time.",
  },
  {
    type: "multiple_choice",
    question: "When is it appropriate to give a doctor product samples?",
    options: [
      "On every single visit, regardless of whether they asked or it came up",
      "Only after they've shown real interest or asked about a specific product, and when it's relevant to patients they're currently treating",
      "Only on the first visit, to make a good impression",
      "Only at the end of the month, to use up leftover stock",
    ],
    correct_answer: 1,
    explanation: "Samples are a tool to support a real clinical conversation, not a default gift — handing them out regardless of relevance reads as a sales tactic, not as useful help for the doctor's patients.",
  },
  {
    type: "multiple_choice",
    question: "A doctor you've visited regularly for months still doesn't prescribe your product. What's the best approach?",
    options: [
      "Stop visiting them — they're clearly not worth the time",
      "Keep visiting, but also ask directly (respectfully) what's holding them back, and listen to the real answer",
      "Give them more samples until they prescribe it",
      "Complain to their colleagues about it",
    ],
    correct_answer: 1,
    explanation: "A relationship that isn't converting yet is still a relationship — understanding the real objection (cost, a patient reaction, unfamiliarity) is how you actually move it forward, instead of guessing.",
  },
  {
    type: "multiple_choice",
    question: "What's the best way to keep a good relationship with a doctor growing over time?",
    options: [
      "Visit as often as possible, regardless of whether there's anything new to say",
      "Space visits based on their actual cadence/preference, bring something relevant each time (a study, a patient-fit insight, an honest follow-up on a previous conversation), and actually remember what they told you last time",
      "Only show up when you need something from them",
      "Send the same message every visit so they always know what to expect",
    ],
    correct_answer: 1,
    explanation: "Consistency plus relevance is what separates a rep a doctor is glad to see from one they tolerate — showing up with nothing new, or too often, wears a relationship down rather than building it.",
  },
  {
    type: "multiple_choice",
    question: "A doctor mentions a patient had a mild reaction to a product you promote. What should you do?",
    options: [
      "Downplay it and move the conversation along quickly",
      "Take it seriously, ask for the details, and follow the company's actual process for logging/reporting it — never dismiss a safety concern to protect a pitch",
      "Tell them it's probably unrelated without knowing the details",
      "Avoid that doctor going forward",
    ],
    correct_answer: 1,
    explanation: "How you handle a safety concern is one of the biggest trust signals a doctor will ever see from you — dismissing it, even once, can undo months of relationship-building.",
  },
];
let monthlyQuizSeedChecked = false;
const ensureMonthlyQuizSeeded = singleFlight(async function ensureMonthlyQuizSeeded() {
  if (monthlyQuizSeedChecked) return;
  const existing = await db.getAllRows("MonthlyQuizzes");
  if (existing.length === 0) {
    const monthKey = currentQuizMonthKey();
    await db.appendRow("MonthlyQuizzes", {
      id: `mq${crypto.randomUUID()}`, monthKey, quiz: JSON.stringify(MONTHLY_QUIZ_STARTER),
      createdBy: "System (starter quiz)", createdAt: new Date().toISOString(),
    });
  }
  monthlyQuizSeedChecked = true;
});

app.get("/api/monthly-quiz", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Employees only." });
    await ensureMonthlyQuizSeeded();
    const monthKey = currentQuizMonthKey();
    const [quizRows, responseRows] = await Promise.all([
      db.getAllRows("MonthlyQuizzes"),
      db.getAllRows("MonthlyQuizResponses"),
    ]);
    const quizRow = quizRows.find((q) => q.monthKey === monthKey);
    const myResponse = responseRows.find((r) => r.monthKey === monthKey && r.repName === req.repName);
    if (!quizRow) return res.json({ monthKey, quiz: null, completed: false, myResponses: null });
    let quiz = [];
    try { quiz = JSON.parse(quizRow.quiz); } catch { quiz = []; }
    let myResponses = null;
    if (myResponse) {
      try { myResponses = JSON.parse(myResponse.responses); } catch { myResponses = []; }
    }
    res.json({ monthKey, quiz, completed: !!myResponse, myResponses });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/monthly-quiz/responses", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Employees only." });
    const { responses } = req.body;
    if (!Array.isArray(responses)) return res.status(400).json({ error: "responses must be an array" });
    const monthKey = currentQuizMonthKey();

    const quizRows = await db.getAllRows("MonthlyQuizzes");
    const quizRow = quizRows.find((q) => q.monthKey === monthKey);
    if (!quizRow) return res.status(404).json({ error: "No quiz has been set up for this month yet." });

    const existingResponses = await db.getAllRows("MonthlyQuizResponses");
    if (existingResponses.some((r) => r.monthKey === monthKey && r.repName === req.repName)) {
      return res.status(400).json({ error: "You've already submitted this month's quiz." });
    }

    const row = {
      id: `mqr${crypto.randomUUID()}`,
      repName: req.repName,
      monthKey,
      responses: JSON.stringify(responses),
      completedAt: new Date().toISOString(),
    };
    await db.appendRow("MonthlyQuizResponses", row);
    res.json({ ok: true, monthKey });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Manager-only authoring + results — same "paste the quiz JSON" convention
// as the training-video admin UI (see AddTrainingVideoForm/EditTrainingVideoForm
// in TrainingView.jsx), reused as-is rather than building a question editor.
app.post("/api/admin/monthly-quiz", requireManager, async (req, res) => {
  try {
    const { monthKey, quiz } = req.body;
    if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return res.status(400).json({ error: "monthKey must be \"YYYY-MM\"." });
    const validationError = validateTrainingQuiz(quiz);
    if (validationError) return res.status(400).json({ error: validationError });

    const rows = await db.getAllRows("MonthlyQuizzes");
    const existing = rows.find((q) => q.monthKey === monthKey);
    const patch = { quiz: JSON.stringify(quiz), createdBy: req.repName || "Manager", createdAt: new Date().toISOString() };
    if (existing) {
      await db.updateRowById("MonthlyQuizzes", existing.id, patch);
      return res.json({ ok: true, monthKey });
    }
    await db.appendRow("MonthlyQuizzes", { id: `mq${crypto.randomUUID()}`, monthKey, ...patch });
    res.json({ ok: true, monthKey });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/admin/monthly-quiz/:monthKey", requireManager, async (req, res) => {
  try {
    await ensureMonthlyQuizSeeded();
    const { monthKey } = req.params;
    const [quizRows, responseRows, reps] = await Promise.all([
      db.getAllRows("MonthlyQuizzes"),
      db.getAllRows("MonthlyQuizResponses"),
      db.getAllRows("Reps"),
    ]);
    const quizRow = quizRows.find((q) => q.monthKey === monthKey);
    let quiz = [];
    if (quizRow) { try { quiz = JSON.parse(quizRow.quiz); } catch { quiz = []; } }
    const medReps = reps.filter(isMedRepRow).map((r) => r.name);
    const responses = responseRows
      .filter((r) => r.monthKey === monthKey)
      .map((r) => {
        let parsed = [];
        try { parsed = JSON.parse(r.responses); } catch { parsed = []; }
        return { repName: r.repName, completedAt: r.completedAt, responses: parsed };
      });
    const completedNames = new Set(responses.map((r) => r.repName));
    const notYetCompleted = medReps.filter((n) => !completedNames.has(n));
    res.json({ monthKey, quiz, responses, notYetCompleted });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Training studies ------------------------------------------------------
// A manager-curated reference list of external study links (PubMed, journal
// pages, etc.) reps can consult while pitching a product — no content is
// hosted here, just a title, the URL, and an optional note on why it's
// relevant.
// Gated on Recall ("Product Expert"), not Training — Studies was re-routed
// under Product Expert (see RecallView.jsx's own comment on this), but this
// route was left checking the OLD tab's permission. A rep granted Product
// Expert access (the only way to even reach this screen — there's no other
// nav path to it) but not the separate, unrelated Training-videos toggle
// would successfully ADD a study (that route is ungated) and then see
// "No studies added yet" forever after, since this read was silently
// rejected and the client swallows the error into an empty list.
app.get("/api/training-studies", requireTabAccess("recall"), async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingStudies");
    const studies = rows.map(parseTrainingStudy).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ studies });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Open to any logged-in employee (not just managers) — reps are the ones
// out finding relevant studies, same reasoning as opening up the
// competitor product list. Editing/deleting stays manager-only below.
app.post("/api/admin/training-studies", async (req, res) => {
  try {
    const { title, url, notes, nutrient, ingredientId } = req.body;
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });
    if (!url || !String(url).trim()) return res.status(400).json({ error: "url is required" });
    let cleanUrl = String(url).trim();
    if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = `https://${cleanUrl}`;
    try { new URL(cleanUrl); } catch { return res.status(400).json({ error: "That doesn't look like a valid URL." }); }

    const study = {
      id: `ts${crypto.randomUUID()}`,
      title: String(title).trim(),
      url: cleanUrl,
      notes: notes ? String(notes).trim() : "",
      nutrient: nutrient ? String(nutrient).trim() : "",
      ingredientId: ingredientId ? String(ingredientId).trim() : "",
      createdBy: req.repName || (req.role === "manager" ? "Manager" : ""),
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("TrainingStudies", study);
    const nutrientNote = study.nutrient ? ` (${study.nutrient})` : "";
    notifyAllReps({ title: "New training study added", body: `"${study.title}"${nutrientNote} was just added to Training Studies.`, url: "/" });
    res.json(parseTrainingStudy(study));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/admin/training-studies/:id", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("TrainingStudies");
    const study = rows.find((s) => s.id === req.params.id);
    if (!study) return res.status(404).json({ error: "Study not found" });

    const { title, url, notes, nutrient, ingredientId } = req.body;
    const patch = {};
    if (title !== undefined) {
      if (!String(title).trim()) return res.status(400).json({ error: "title can't be empty" });
      patch.title = String(title).trim();
    }
    if (url !== undefined) {
      let cleanUrl = String(url).trim();
      if (!cleanUrl) return res.status(400).json({ error: "url can't be empty" });
      if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = `https://${cleanUrl}`;
      try { new URL(cleanUrl); } catch { return res.status(400).json({ error: "That doesn't look like a valid URL." }); }
      patch.url = cleanUrl;
    }
    if (notes !== undefined) patch.notes = String(notes).trim();
    if (nutrient !== undefined) patch.nutrient = String(nutrient).trim();
    if (ingredientId !== undefined) patch.ingredientId = String(ingredientId).trim();
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });

    await db.updateRowById("TrainingStudies", study.id, patch);
    res.json(parseTrainingStudy({ ...study, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/admin/training-studies/:id", requireManager, async (req, res) => {
  try {
    const ok = await db.deleteRowById("TrainingStudies", req.params.id);
    if (!ok) return res.status(404).json({ error: "Study not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Fired when a rep opens a study's link — lets the every-other-day training
// nudge (below) know which studies a rep has already gotten to, the same
// way TrainingProgress tracks video completion. One row per employee per
// study; re-opening just bumps viewedAt rather than piling up duplicates.
app.post("/api/training-studies/:id/viewed", requireTabAccess("recall"), async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Employees only." });
    const studies = await db.getAllRows("TrainingStudies");
    const study = studies.find((s) => s.id === req.params.id);
    if (!study) return res.status(404).json({ error: "Study not found" });

    const views = await db.getAllRows("TrainingStudyViews");
    const existing = views.find((v) => v.employeeId === req.repName && v.studyId === study.id);
    const viewedAt = new Date().toISOString();
    if (existing) {
      await db.updateRowById("TrainingStudyViews", existing.id, { viewedAt });
    } else {
      await db.appendRow("TrainingStudyViews", { id: `tsv${crypto.randomUUID()}`, employeeId: req.repName, studyId: study.id, viewedAt });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Open to any employee, not just managers — a narrow, single-field version
// of the full (manager-only) edit below, specifically so the backlog of
// untagged studies can get tagged quickly by whoever notices one, without
// needing full edit rights over the title/URL/notes. Gated on Recall, same
// as the list route above — Studies has no nav path outside Product
// Expert, so a "just Training, not Recall" case can't actually reach this
// button in practice.
app.patch("/api/training-studies/:id/nutrient", requireTabAccess("recall"), async (req, res) => {
  try {
    const { nutrient } = req.body;
    if (!nutrient || !String(nutrient).trim()) return res.status(400).json({ error: "nutrient is required" });
    const ok = await db.updateRowById("TrainingStudies", req.params.id, { nutrient: String(nutrient).trim() });
    if (!ok) return res.status(404).json({ error: "Study not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// The free-text `nutrient` tag above is a best-effort match against a
// product's name/linked-ingredient name (see productMatchesNutrientTag) —
// fine most of the time, but a typo or an unusual product name can leave a
// real study invisible on the exact product it's about. ingredientId is the
// deliberate fix: link a study directly to the SAME Product Expert
// ingredient/category (RecallIngredients) that products are already linked
// to via "Product Expert -> Products -> link to category", so the two
// always line up regardless of how either side is named. Open to any
// employee, same reasoning as the nutrient quick-tag above — whoever
// notices a study isn't showing up where it should can fix it themselves.
app.patch("/api/training-studies/:id/ingredient", requireTabAccess("recall"), async (req, res) => {
  try {
    const { ingredientId } = req.body;
    // "" is a valid value here (unlink), unlike /nutrient which requires a
    // non-empty tag — clearing a wrong link is a real, common action.
    const ok = await db.updateRowById("TrainingStudies", req.params.id, { ingredientId: ingredientId ? String(ingredientId).trim() : "" });
    if (!ok) return res.status(404).json({ error: "Study not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// The flat ingredient list a study can be linked to — every
// "category" (e.g. "Magnesium", "Vitamin B12") a product can already be
// linked to in Product Expert -> Products. Gated on Recall, matching the
// list/quick-tag routes above — Studies has no nav path outside Product
// Expert, so there's no real case left where Training access alone would
// need this without also having Recall.
app.get("/api/training-studies/ingredient-options", requireTabAccess("recall"), async (req, res) => {
  try {
    await ensureRecallCategoriesSeeded();
    await ensureRecallB12Seeded();
    await ensureB12ProductDataSeeded();
    await ensureOurProductsMasterDataSeeded();
    await ensurePhase1CategoriesSeeded();
    await ensurePhase2CategoriesSeeded();
    await ensurePhase3CategoriesSeeded();
    await ensurePhase4CategoriesSeeded();
    await ensurePhase5CategoriesSeeded();
    await ensurePhase6CategoriesSeeded();
    await ensurePhase7CategoriesSeeded();
    await ensurePhase8CategoriesSeeded();
    await ensurePhase9CategoriesSeeded();
    await ensureIngredientImportanceEnriched();

    const [ingredients, categories] = await Promise.all([
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallCategories"),
    ]);
    const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));
    const options = ingredients
      .map((i) => ({ id: i.id, name: i.name, categoryName: categoryNameById.get(i.categoryId) || "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ options });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Product Expert: Certifications ----------------------------------------
// Manager-uploaded brand/product certification documents. Reps are strictly
// view-only: this list response never includes documentKey (see
// parseCertification), and the only way to see the actual file is the
// short-TTL view-url route below — there is no download route at all.
const CERT_BRANDS = ["Alfa", "Mason"];
const CERT_LEVELS = ["brand", "product"];

app.get("/api/certifications", async (req, res) => {
  try {
    const rows = await db.getAllRows("Certifications");
    const certifications = rows.map(parseCertification).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ certifications });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/certifications", requireManager, uploadDocument.single("file"), async (req, res) => {
  try {
    const { brand, level, certificationType, productId, productName, title, description, issueDate, expiryDate } = req.body;
    if (!CERT_BRANDS.includes(brand)) return res.status(400).json({ error: `brand must be one of: ${CERT_BRANDS.join(", ")}` });
    if (!CERT_LEVELS.includes(level)) return res.status(400).json({ error: `level must be one of: ${CERT_LEVELS.join(", ")}` });
    if (!certificationType || !String(certificationType).trim()) return res.status(400).json({ error: "certificationType is required" });
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });
    if (level === "product" && (!productName || !String(productName).trim())) {
      return res.status(400).json({ error: "productName is required for a product-level certification" });
    }
    if (!req.file) return res.status(400).json({ error: "A document file is required." });

    const id = `cert${crypto.randomUUID()}`;
    const documentKey = `certifications/${brand}/${id}-${sanitizeFilename(req.file.originalname)}`;
    await uploadObjectToR2(req.file.buffer, documentKey, req.file.mimetype);

    const cert = {
      id, brand, level, certificationType: String(certificationType).trim(),
      productId: level === "product" ? (productId || "") : "",
      productName: level === "product" ? String(productName).trim() : "",
      documentKey, documentName: req.file.originalname, documentMimeType: req.file.mimetype,
      title: String(title).trim(), description: description ? String(description).trim() : "",
      issueDate: issueDate || "", expiryDate: expiryDate || "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(),
    };
    await db.appendRow("Certifications", cert);
    res.json(parseCertification(cert));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/admin/certifications/:id", requireManager, uploadDocument.single("file"), async (req, res) => {
  try {
    const rows = await db.getAllRows("Certifications");
    const cert = rows.find((c) => c.id === req.params.id);
    if (!cert) return res.status(404).json({ error: "Certification not found" });

    const { brand, level, certificationType, productId, productName, title, description, issueDate, expiryDate } = req.body;
    const patch = {};
    if (brand !== undefined) {
      if (!CERT_BRANDS.includes(brand)) return res.status(400).json({ error: `brand must be one of: ${CERT_BRANDS.join(", ")}` });
      patch.brand = brand;
    }
    if (level !== undefined) {
      if (!CERT_LEVELS.includes(level)) return res.status(400).json({ error: `level must be one of: ${CERT_LEVELS.join(", ")}` });
      patch.level = level;
    }
    if (certificationType !== undefined) {
      if (!String(certificationType).trim()) return res.status(400).json({ error: "certificationType can't be empty" });
      patch.certificationType = String(certificationType).trim();
    }
    if (productId !== undefined) patch.productId = productId;
    if (productName !== undefined) patch.productName = String(productName).trim();
    if (title !== undefined) {
      if (!String(title).trim()) return res.status(400).json({ error: "title can't be empty" });
      patch.title = String(title).trim();
    }
    if (description !== undefined) patch.description = String(description).trim();
    if (issueDate !== undefined) patch.issueDate = issueDate;
    if (expiryDate !== undefined) patch.expiryDate = expiryDate;
    if (req.file) {
      const documentKey = `certifications/${patch.brand || cert.brand}/${cert.id}-${sanitizeFilename(req.file.originalname)}`;
      await uploadObjectToR2(req.file.buffer, documentKey, req.file.mimetype);
      patch.documentKey = documentKey;
      patch.documentName = req.file.originalname;
      patch.documentMimeType = req.file.mimetype;
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });

    await db.updateRowById("Certifications", cert.id, patch);
    res.json(parseCertification({ ...cert, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/admin/certifications/:id", requireManager, async (req, res) => {
  try {
    const ok = await db.deleteRowById("Certifications", req.params.id);
    if (!ok) return res.status(404).json({ error: "Certification not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/certifications/:id/view-url", async (req, res) => {
  try {
    const rows = await db.getAllRows("Certifications");
    const cert = rows.find((c) => c.id === req.params.id);
    if (!cert) return res.status(404).json({ error: "Certification not found" });
    const { url, expiresAt } = await createDocumentViewUrl(cert.documentKey);
    res.json({ url, expiresAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Product Expert: Rep Q&A ------------------------------------------------
// Reps ask product/evidence questions; a manager answers (optionally
// attaching a document, reusing the same upload/view-url plumbing as
// Certifications rather than a second implementation). Published answers
// are what the "Answered Questions" search is for — it exists specifically
// to cut down on the same question being asked twice.
app.get("/api/rep-questions", async (req, res) => {
  try {
    const rows = await db.getAllRows("RepQuestions");
    let questions = rows.map(parseRepQuestion);
    if (!(req.role === "manager" || req.isSupervisor)) {
      questions = questions.filter((q) => q.status === "published" || q.askedBy === req.repName);
    }
    questions.sort((a, b) => new Date(b.askedAt) - new Date(a.askedAt));
    res.json({ questions });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/rep-questions", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Employees only." });
    const { question, productName, brand, category } = req.body;
    if (!question || !String(question).trim()) return res.status(400).json({ error: "question is required" });

    const q = {
      id: `rq${crypto.randomUUID()}`,
      question: String(question).trim(),
      productName: productName ? String(productName).trim() : "",
      brand: brand ? String(brand).trim() : "",
      category: category ? String(category).trim() : "",
      askedBy: req.repName, askedAt: new Date().toISOString(), status: "pending",
      answer: "", answerDocumentKey: "", answerDocumentName: "", answeredBy: "", answeredAt: "",
    };
    await db.appendRow("RepQuestions", q);
    res.json(parseRepQuestion(q));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/admin/rep-questions/:id/answer", requireManager, uploadDocument.single("file"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RepQuestions");
    const q = rows.find((r) => r.id === req.params.id);
    if (!q) return res.status(404).json({ error: "Question not found" });
    const { answer } = req.body;
    if (!answer || !String(answer).trim()) return res.status(400).json({ error: "answer is required" });

    const patch = {
      answer: String(answer).trim(),
      answeredBy: req.repName || "Manager",
      answeredAt: new Date().toISOString(),
      status: "published",
    };
    if (req.file) {
      const documentKey = `rep-qa/${q.id}-${sanitizeFilename(req.file.originalname)}`;
      await uploadObjectToR2(req.file.buffer, documentKey, req.file.mimetype);
      patch.answerDocumentKey = documentKey;
      patch.answerDocumentName = req.file.originalname;
      patch.answerDocumentMimeType = req.file.mimetype;
    }
    await db.updateRowById("RepQuestions", q.id, patch);
    res.json(parseRepQuestion({ ...q, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/rep-questions/:id/answer-document/view-url", async (req, res) => {
  try {
    const rows = await db.getAllRows("RepQuestions");
    const q = rows.find((r) => r.id === req.params.id);
    if (!q || !q.answerDocumentKey) return res.status(404).json({ error: "No attached document found" });
    const { url, expiresAt } = await createDocumentViewUrl(q.answerDocumentKey);
    res.json({ url, expiresAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Competitors are a manager-curated master list (name + supplier + offer
// details) — reps pick from it (or type a name that isn't listed yet) when
// logging a sighting during Check-In, they don't add to the list directly.
// Keeps the list clean instead of accumulating rep-typed duplicates/typos.
app.post("/api/competitors", requireManager, async (req, res) => {
  try {
    const { name, supplierName, supplierContact, offerDetails, notes } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    const competitor = {
      id: `comp${crypto.randomUUID()}`,
      name: String(name).trim(),
      supplierName: supplierName || "",
      supplierContact: supplierContact || "",
      offerDetails: offerDetails || "",
      notes: notes || "",
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("Competitors", competitor);
    res.json(competitor);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/competitors/:id", requireManager, async (req, res) => {
  try {
    const patch = {};
    for (const key of ["name", "supplierName", "supplierContact", "offerDetails", "notes"]) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    const ok = await db.updateRowById("Competitors", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Competitor not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/competitors/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Competitors", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A competitor's actual product catalog (brand, active ingredient/generic
// name, dose, pack size, price, and whatever discount they offer on it) —
// separate from the Competitors master list above so reps can search it by
// generic name while out in the field ("magnesium" -> every competitor
// brand that has one, with prices) instead of digging through free-text
// offer notes. Same manager-curated / rep-read-and-search governance as
// the master list.
// RULE (locked): never add a retailer stock-status field to this list —
// availability/inStock/outOfStock/soldOut/stockStatus have no place on a
// competitor product. Both routes below build the stored row by reading
// ONLY the fields named here, so an unlisted field in a request body
// (e.g. someone sending "availability") is never persisted regardless —
// this allowlist IS the enforcement, not just a convention. Retailer-
// specific data (price at a specific site, source URL, research date)
// belongs on RecallRetailerListings, one row per (product × retailer),
// never folded into this master row.
const COMPETITOR_PRODUCT_FIELDS = [
  "competitorName", "productName", "genericName", "form", "dosage", "packSize", "price", "discountRate", "notes", "unitsPerDay",
];
// Secondary/advanced fields — optional, shown behind "More product details"
// client-side. Kept as plain strings; none of them feed the cost math.
// coaAvailability is Certificate-of-Analysis availability (a documentation
// field) — unrelated to retailer stock availability; do not conflate them.
const COMPETITOR_PRODUCT_DETAIL_FIELDS = [
  "manufacturer", "manufacturingCountry", "ingredientOrigin", "gmp", "thirdPartyCertification",
  "coaAvailability", "contaminantTesting", "expiryDate", "evidenceReferences", "otherIngredients",
];

// `ingredients` is a JSON-encoded array of {name, form, amount, unit},
// entered client-side via a repeatable ingredient list — validated and
// re-stringified here rather than trusted verbatim from the request body.
function normalizeIngredients(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const cleaned = list
    .filter((i) => i && String(i.name || "").trim())
    .map((i) => ({
      name: String(i.name).trim(),
      form: String(i.form || "").trim(),
      amount: i.amount === "" || i.amount === null || i.amount === undefined ? "" : Number(i.amount),
      unit: String(i.unit || "").trim(),
    }));
  return cleaned.length ? JSON.stringify(cleaned) : "";
}

// Shared by both the required-fields (create) and partial (edit) checks —
// only validates whichever numeric fields are actually present in `body`.
function validateCompetitorProductNumbers(body) {
  if (body.price !== undefined && body.price !== "" && body.price !== null) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price < 0) return "Public price can't be negative.";
  }
  if (body.packSize !== undefined && body.packSize !== "" && body.packSize !== null) {
    const packSize = Number(body.packSize);
    if (!Number.isFinite(packSize) || packSize <= 0) return "Pack size must be greater than zero.";
  }
  if (body.discountRate !== undefined && body.discountRate !== "" && body.discountRate !== null) {
    const discount = Number(body.discountRate);
    if (!Number.isFinite(discount) || discount < 0 || discount > 100) return "Supplier discount must be between 0 and 100.";
  }
  if (body.unitsPerDay !== undefined && body.unitsPerDay !== "" && body.unitsPerDay !== null) {
    const upd = Number(body.unitsPerDay);
    if (!Number.isFinite(upd) || upd <= 0) return "Units per day must be greater than zero.";
  }
  if (Array.isArray(body.ingredients)) {
    for (const ing of body.ingredients) {
      if (ing && ing.amount !== undefined && ing.amount !== "" && ing.amount !== null && !Number.isFinite(Number(ing.amount))) {
        return `"${ing.name || "Ingredient"}" needs a valid numeric amount.`;
      }
    }
  }
  return null;
}

// RULE (locked): dosage form is part of a product's identity, never a
// detail to infer from its name — "Mason Calcium + D3 Tablet" and
// "...Chewable" are two separate, real products, not a naming variant of
// one product or a source conflict to resolve. `form` here is always
// whatever was explicitly typed/selected (client-side: a FORM_OPTIONS
// dropdown), sourced from a label/manufacturer/retailer page — never
// parsed or guessed from productName. Any future product-matching/dedup
// logic must treat two records with the same name but different `form`
// values as different products, not duplicates to merge.
function validateCompetitorProductCreate(body) {
  if (!body.competitorName || !String(body.competitorName).trim()) return "Brand is required.";
  if (!body.productName || !String(body.productName).trim()) return "Product name is required.";
  return validateCompetitorProductNumbers(body);
}

// Any logged-in employee (not just managers) can add a competitor product —
// this is the field's shared price-list database, and reps are the ones
// actually out there spotting new competitor products.
app.post("/api/competitor-products", async (req, res) => {
  try {
    const validationError = validateCompetitorProductCreate(req.body);
    if (validationError) return res.status(400).json({ error: validationError });

    const { competitorName, productName, form, notes, ingredients } = req.body;
    const ingredientsJson = normalizeIngredients(ingredients);
    const parsedIngredients = ingredientsJson ? JSON.parse(ingredientsJson) : [];
    // genericName/dosage stay populated from the first ingredient so
    // existing search/sort (which key off genericName) and any old client
    // code keep working — the structured `ingredients` field is the source
    // of truth for anything with more than one active ingredient.
    const genericName = req.body.genericName || parsedIngredients[0]?.name || "";
    const dosage = req.body.dosage || (parsedIngredients[0]?.amount !== "" && parsedIngredients[0]?.amount != null
      ? `${parsedIngredients[0].amount}${parsedIngredients[0].unit || ""}`
      : "");

    const product = { id: `cp${crypto.randomUUID()}`, createdAt: new Date().toISOString() };
    for (const key of COMPETITOR_PRODUCT_FIELDS) product[key] = req.body[key] || "";
    for (const key of COMPETITOR_PRODUCT_DETAIL_FIELDS) product[key] = req.body[key] || "";
    product.competitorName = String(competitorName).trim();
    product.productName = String(productName).trim();
    product.form = form || "";
    product.notes = notes || "";
    product.genericName = genericName;
    product.dosage = dosage;
    product.ingredients = ingredientsJson;
    product.createdBy = req.repName || (req.role === "manager" ? "Manager" : "");
    product.updatedBy = "";
    product.updatedAt = "";

    await db.appendRow("CompetitorProducts", product);
    res.json(product);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Bulk upload: a manager builds this out from an Excel sheet on the client
// (item name, number of pills, type of pills, dose per pill, public price,
// supplier offer...); the client maps columns and sends parsed rows here.
app.post("/api/competitor-products/import-bulk", requireManager, async (req, res) => {
  try {
    const { products } = req.body;
    const addList = Array.isArray(products) ? products : [];

    const newProducts = addList
      .filter((p) => p.competitorName && p.productName)
      .map((p) => {
        const product = { id: `cp${crypto.randomUUID()}`, createdAt: new Date().toISOString(), createdBy: `${req.repName || "Manager"} (Excel import)` };
        for (const key of COMPETITOR_PRODUCT_FIELDS) product[key] = p[key] || "";
        product.competitorName = String(product.competitorName).trim();
        product.productName = String(product.productName).trim();
        return product;
      });

    if (newProducts.length > 0) await db.appendRows("CompetitorProducts", newProducts);
    res.json({ ok: true, added: newProducts.length, skipped: addList.length - newProducts.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Open to any logged-in employee, same as adding — editing/completing a
// competitor product entry is part of building out the shared price list,
// not a manager-only action. Every edit stamps who made it (updatedBy),
// shown in the app so the team can see who last touched an entry.
app.patch("/api/competitor-products/:id", async (req, res) => {
  try {
    if (req.body.competitorName !== undefined && !String(req.body.competitorName).trim()) {
      return res.status(400).json({ error: "Brand is required." });
    }
    if (req.body.productName !== undefined && !String(req.body.productName).trim()) {
      return res.status(400).json({ error: "Product name is required." });
    }
    const validationError = validateCompetitorProductNumbers(req.body);
    if (validationError) return res.status(400).json({ error: validationError });
    const patch = {};
    for (const key of COMPETITOR_PRODUCT_FIELDS) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    for (const key of COMPETITOR_PRODUCT_DETAIL_FIELDS) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    if (req.body.ingredients !== undefined) patch.ingredients = normalizeIngredients(req.body.ingredients);
    if (patch.competitorName !== undefined) patch.competitorName = String(patch.competitorName).trim();
    if (patch.productName !== undefined) patch.productName = String(patch.productName).trim();
    patch.updatedBy = req.repName || (req.role === "manager" ? "Manager" : "");
    patch.updatedAt = new Date().toISOString();

    const ok = await db.updateRowById("CompetitorProducts", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Competitor product not found" });
    res.json({ ok: true, patch });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/competitor-products/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("CompetitorProducts", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/clients", async (req, res) => {
  try {
    const { name, phone, tier, area, assignedRep, registrationNumber, address, coordsLat, coordsLng, discountRate, nameAr, type } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    const resolvedAssignedRep = req.repName ? req.repName : (assignedRep || "");

    // A GPS fix taken on-site is more accurate than geocoding a typed
    // address, so it wins whenever the rep captured one.
    const coords = coordsLat && coordsLng ? { lat: coordsLat, lng: coordsLng } : await geocodeAddress(address);

    const client = {
      id: `c${crypto.randomUUID()}`,
      name,
      phone: phone || "",
      tier: tier || "B",
      area: area || "",
      assignedRep: resolvedAssignedRep,
      registrationNumber: registrationNumber || "",
      address: address || "",
      coordsLat: coords ? coords.lat : "",
      coordsLng: coords ? coords.lng : "",
      discountRate: discountRate || "",
      nameAr: nameAr || "",
      // "pharmacy" is the default for both new rows with no type sent and
      // every pre-existing row (blank cell) — supplement stores are the
      // only other value, kept in the same table/routes/order-flow so they
      // get everything a pharmacy gets (orders, offers, discount, GPS
      // check-in) for free, just filtered into their own tab and Check-In
      // toggle by this field.
      type: type === "supplement_store" ? "supplement_store" : "pharmacy",
    };
    await db.appendRow("Clients", client);
    res.json(client);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A manager asked for pharmacy ADDRESSES, but for small local businesses
// like these there's no reliable public source to look them up from — GPS
// is what the app already has, more accurately, from reps physically
// having been there. For every client of the requested kind: prefer the
// coords already saved on their own record (a GPS fix captured when they
// were added, or a geocoded address — see POST /api/clients above),
// falling back to the most recent VISIT that captured GPS for that same
// name, same fallback RouteView's own coordsFor already uses per-client —
// just done here as one batched pass over the whole roster instead of one
// request per client, which a report covering everyone needs.
app.get("/api/clients/export-locations", async (req, res) => {
  try {
    if (!(req.role === "manager" || req.isSupervisor)) {
      return res.status(403).json({ error: "Managers or Head of Sales only." });
    }
    const kind = req.query.kind === "supplement_store" ? "supplement_store" : "pharmacy";
    const [clientRows, visitRows] = await Promise.all([db.getAllRows("Clients"), db.getAllRows("Visits")]);
    const clients = clientRows.filter((c) => (c.type || "pharmacy") === kind);

    const latestVisitCoordsByName = new Map();
    for (const v of visitRows) {
      if (!v.coordsLat || !v.coordsLng) continue;
      const key = String(v.client || "").toLowerCase().trim();
      if (!key) continue;
      const existing = latestVisitCoordsByName.get(key);
      if (!existing || new Date(v.time) > new Date(existing.time)) {
        latestVisitCoordsByName.set(key, { lat: v.coordsLat, lng: v.coordsLng, time: v.time });
      }
    }

    const locations = clients.map((c) => {
      if (c.coordsLat && c.coordsLng) {
        return { name: c.name, lat: c.coordsLat, lng: c.coordsLng, source: "Saved on pharmacy record" };
      }
      const fromVisit = latestVisitCoordsByName.get(c.name.toLowerCase().trim());
      if (fromVisit) {
        return { name: c.name, lat: fromVisit.lat, lng: fromVisit.lng, source: `From a visit on ${fromVisit.time.slice(0, 10)}` };
      }
      return { name: c.name, lat: "", lng: "", source: "No location found" };
    }).sort((a, b) => a.name.localeCompare(b.name));

    res.json({ locations });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// discountRate is deliberately NOT patchable here — a client's permanent
// registered discount only ever changes through POST
// /:id/discount-change below, which requires a reason, writes an audit
// entry, and notifies the manager (Part 3 — Permanent Customer Discount
// Management). This generic route stays for the other fields it always
// covered.
app.patch("/api/clients/:id", requireManager, async (req, res) => {
  try {
    const patch = {};
    if (req.body.assignedRep !== undefined) patch.assignedRep = req.body.assignedRep;
    if (req.body.nameAr !== undefined) patch.nameAr = req.body.nameAr;
    if (req.body.subTerritory !== undefined) patch.subTerritory = req.body.subTerritory;
    let previous = null;
    if (patch.assignedRep !== undefined) {
      const clients = await db.getAllRows("Clients");
      previous = clients.find((c) => c.id === req.params.id) || null;
    }
    const ok = await db.updateRowById("Clients", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Client not found" });
    if (previous && (previous.assignedRep || "") !== patch.assignedRep) {
      await writeAuditLog({
        entityType: "customer_assignment", entityId: req.params.id, field: "assignedRep",
        oldValue: previous.assignedRep, newValue: patch.assignedRep, changedBy: req.repName || "Manager",
      });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Permanent registered-discount change (Part 3 — Permanent Customer
// Discount Management) — distinct from the per-order "override for an
// exception" discount in OrderBuilder, which only ever affects that one
// invoice (existing behavior, untouched). This updates the client's
// commercial terms for every FUTURE order; past orders keep whatever
// discountRate they already stored at the time, untouched. Gated the same
// as the offer-approval endpoints: manager or Head of Sales (isSupervisor)
// — an authorized, audited, notified change, never a mandatory approval
// workflow (per spec, explicitly not required).
app.post("/api/clients/:id/discount-change", requireAuth, async (req, res) => {
  if (!(req.role === "manager" || req.isSupervisor)) return res.status(403).json({ error: "Head of Sales or managers only." });
  try {
    const { newDiscountRate, reason, comments } = req.body;
    const rate = Number(newDiscountRate);
    if (newDiscountRate === undefined || newDiscountRate === null || newDiscountRate === "" || Number.isNaN(rate)) {
      return res.status(400).json({ error: "A new discount rate is required." });
    }
    if (rate < 0 || rate > 100) return res.status(400).json({ error: "Discount rate must be between 0 and 100." });
    if (!reason || !String(reason).trim()) return res.status(400).json({ error: "A reason is required for a permanent discount change." });

    const clients = await db.getAllRows("Clients");
    const client = clients.find((c) => c.id === req.params.id);
    if (!client) return res.status(404).json({ error: "Client not found" });

    const hadDiscount = client.discountRate !== "" && client.discountRate !== undefined;
    const previousDiscount = hadDiscount ? Number(client.discountRate) : null;
    const ok = await db.updateRowById("Clients", client.id, { discountRate: rate });
    if (!ok) return res.status(404).json({ error: "Client not found" });

    const changedByLabel = req.role === "manager" ? "Manager" : req.repName;
    await writeAuditLog({
      entityType: "client_discount", entityId: client.id, field: "discountRate",
      oldValue: hadDiscount ? previousDiscount : "", newValue: rate, changedBy: changedByLabel, reason, comments,
    });

    const previousEligible = hadDiscount ? isPromotionallyEligible(previousDiscount) : null;
    const newEligible = isPromotionallyEligible(rate);
    const fromLabel = hadDiscount ? `${previousDiscount}%` : "none";
    const eligibilityNote = previousEligible === newEligible ? "" :
      `\nPromotional eligibility turned ${newEligible ? "ON" : "OFF"}.`;

    notifyManagers({ title: "Registered discount changed", body: `${client.name}: ${fromLabel} → ${rate}% — ${reason}`, url: "/" }).catch(() => {});
    db.getSettings().then((settings) => {
      if (!settings.managerTelegramChatId) return;
      const msg = `💰 <b>${escapeHtml(client.name)}</b>'s registered discount changed: ${fromLabel} → <b>${rate}%</b>\nBy: ${escapeHtml(changedByLabel)}\nReason: ${escapeHtml(reason)}${comments ? `\nComments: ${escapeHtml(comments)}` : ""}${eligibilityNote}`;
      telegram.sendMessage(settings.managerTelegramChatId, msg).catch((e) => console.error("discount change telegram failed", e));
    }).catch(() => {});

    res.json({ ok: true, previousDiscount, newDiscount: rate, previousEligible, newEligible });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Full change history for one client's registered discount — management
// review surface for the audit trail req 9 requires. previousEligible/
// newEligible are derived live from the stored before/after discount
// values rather than stored as their own columns: promotional eligibility
// is a pure, deterministic function of the discount percentage, so
// deriving it is exactly equivalent to recording it, without adding
// discount-specific columns to the generic, shared AuditLog schema.
app.get("/api/clients/:id/discount-history", requireAuth, async (req, res) => {
  if (!(req.role === "manager" || req.isSupervisor)) return res.status(403).json({ error: "Head of Sales or managers only." });
  try {
    const rows = await db.getAllRows("AuditLog");
    const history = rows
      .filter((r) => r.entityType === "client_discount" && r.entityId === req.params.id && r.field === "discountRate")
      .map((r) => {
        const hadPrevious = r.oldValue !== "" && r.oldValue !== undefined;
        return {
          id: r.id,
          previousDiscount: hadPrevious ? Number(r.oldValue) : null,
          newDiscount: Number(r.newValue),
          previousEligible: hadPrevious ? isPromotionallyEligible(r.oldValue) : null,
          newEligible: isPromotionallyEligible(r.newValue),
          changedBy: r.changedBy || "",
          changedAt: r.changedAt,
          reason: r.reason || "",
          comments: r.comments || "",
        };
      })
      .sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt));
    res.json({ history });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Manager-only reassignment for Doctors — mirrors PATCH /api/clients/:id's
// assignedRep handling. There was no general-purpose PATCH /api/doctors/:id
// route before this (only the narrow rep-facing complete-info one below),
// so this is new, not a widened surface on an existing route.
app.patch("/api/doctors/:id", requireManager, async (req, res) => {
  try {
    if (req.body.assignedRep === undefined) return res.status(400).json({ error: "Nothing to update." });
    const doctors = await db.getAllRows("Doctors");
    const previous = doctors.find((d) => d.id === req.params.id);
    if (!previous) return res.status(404).json({ error: "Doctor not found" });
    await db.updateRowById("Doctors", req.params.id, { assignedRep: req.body.assignedRep });
    if ((previous.assignedRep || "") !== req.body.assignedRep) {
      await writeAuditLog({
        entityType: "customer_assignment", entityId: req.params.id, field: "assignedRep",
        oldValue: previous.assignedRep, newValue: req.body.assignedRep, changedBy: req.repName || "Manager",
      });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Suggests a subTerritory for existing Dahiyeh clients by matching them
// against DAHIYEH_REFERENCE_PHARMACIES (a general pharmacist directory, NOT
// this company's own client roster) — phone number is the primary signal
// (reliable, since two different physical pharmacies essentially never
// share one), with an exact normalized name match as a lower-confidence
// fallback when no phone matches. Never applies anything itself — a manager
// reviews and picks which suggestions to accept via the apply route below.
function normalizePhoneDigits(s) {
  return String(s || "").replace(/[^0-9]/g, "");
}
function normalizeNameForMatch(s) {
  return String(s || "").toLowerCase().replace(/pharmacy|pharmacie|pharma/g, "").replace(/[^a-z0-9؀-ۿ]+/g, "");
}
app.get("/api/clients/dahiyeh-subterritory-suggestions", requireManager, async (req, res) => {
  try {
    const clients = await db.getAllRows("Clients");
    // "Baabda" is the real district name real imports use; "Dahiyeh" is kept
    // too for any client entered manually under that name directly.
    const candidates = clients.filter((c) => ["Dahiyeh", "Baabda"].includes(c.area || "") && !c.subTerritory);
    const byPhone = new Map();
    const byName = new Map();
    for (const ref of DAHIYEH_REFERENCE_PHARMACIES) {
      const refPhone = normalizePhoneDigits(ref.phone);
      const refMobile = normalizePhoneDigits(ref.mobile);
      if (refPhone) byPhone.set(refPhone, ref);
      if (refMobile) byPhone.set(refMobile, ref);
      const refName = normalizeNameForMatch(ref.name);
      if (refName) byName.set(refName, ref);
    }
    const suggestions = [];
    for (const c of candidates) {
      const phoneDigits = normalizePhoneDigits(c.phone);
      const nameKey = normalizeNameForMatch(c.name);
      const phoneMatch = phoneDigits ? byPhone.get(phoneDigits) : null;
      const nameMatch = !phoneMatch && nameKey ? byName.get(nameKey) : null;
      const match = phoneMatch || nameMatch;
      if (!match) continue;
      suggestions.push({
        clientId: c.id, clientName: c.name, clientPhone: c.phone || "",
        matchedName: match.name, subTerritory: match.subTerritory,
        matchedVia: phoneMatch ? "phone" : "name",
      });
    }
    res.json({ suggestions, candidateCount: candidates.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/clients/dahiyeh-subterritory-suggestions/apply", requireManager, async (req, res) => {
  try {
    const assignments = Array.isArray(req.body.assignments) ? req.body.assignments : [];
    const updates = assignments
      .filter((a) => a.id && a.subTerritory)
      .map((a) => ({ id: a.id, patch: { subTerritory: a.subTerritory } }));
    if (updates.length) await db.batchUpdateRows("Clients", updates);
    res.json({ ok: true, applied: updates.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Visits.client, Orders.clientName, and FollowUps.entityName all reference
// a pharmacy/supplement-store/doctor by name text, not by id — this app's
// established identity convention (same as repName elsewhere). Correcting a
// mistyped name therefore has to re-point every historical row to the new
// name, or that history would silently stop showing up under the corrected
// entry. includeOrders is false for doctors (Orders is pharmacy/supplement-
// store only).
async function renameEntityAcrossHistory(oldName, newName, { includeOrders }) {
  const [visits, followUps, orders] = await Promise.all([
    db.getAllRows("Visits"),
    db.getAllRows("FollowUps"),
    includeOrders ? db.getAllRows("Orders") : Promise.resolve([]),
  ]);
  const visitUpdates = visits.filter((v) => v.client === oldName).map((v) => ({ id: v.id, patch: { client: newName } }));
  const followUpUpdates = followUps.filter((f) => f.entityName === oldName).map((f) => ({ id: f.id, patch: { entityName: newName } }));
  const orderUpdates = orders.filter((o) => o.clientName === oldName).map((o) => ({ id: o.id, patch: { clientName: newName } }));
  await Promise.all([
    db.batchUpdateRows("Visits", visitUpdates),
    db.batchUpdateRows("FollowUps", followUpUpdates),
    includeOrders ? db.batchUpdateRows("Orders", orderUpdates) : Promise.resolve(),
  ]);
}

// Rep-accessible, and — per an explicit product decision — allowed to
// correct an already-filled field (e.g. a mistyped name), not just fill in
// what's blank. A manager-only, more sweeping edit surface still exists via
// the PATCH route above for assignedRep/discountRate; this one is scoped to
// the same descriptive-fact fields it always covered, plus name.
const CLIENT_FILLABLE_FIELDS = ["name", "phone", "address", "registrationNumber", "area", "nameAr"];
app.patch("/api/clients/:id/complete-info", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Reps only." });
    const clients = await db.getAllRows("Clients");
    const existing = clients.find((c) => c.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Client not found" });
    const patch = {};
    for (const field of CLIENT_FILLABLE_FIELDS) {
      if (req.body[field] === undefined) continue;
      const value = String(req.body[field]).trim();
      if (value) patch[field] = value;
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    const oldName = existing.name;
    await db.updateRowById("Clients", existing.id, patch);
    if (patch.name && patch.name !== oldName) {
      await renameEntityAcrossHistory(oldName, patch.name, { includeOrders: true });
      await writeAuditLog({ entityType: "client_rename", entityId: existing.id, field: "name", oldValue: oldName, newValue: patch.name, changedBy: req.repName, reason: "Corrected via Edit info" });
    }
    res.json({ ok: true, patch });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Doctors.specialty has always been a free-text field (no dropdown, no
// validation against what's already in use) — every rep who ever typed
// "Endo" instead of "Endocrinology," or "Family medicine" with a stray
// trailing space, created a brand-new value that the Dashboard's "Visits by
// Specialty" view then shows as its own separate line. This is the
// manager's one-click fix for an already-fragmented set of values; it does
// NOT stop new fragmentation on its own (see the SearchableSelect swap on
// the client for that half).
app.post("/api/doctors/merge-specialty", requireManager, async (req, res) => {
  try {
    const { fromValues, toValue } = req.body;
    const to = String(toValue || "").trim();
    if (!to) return res.status(400).json({ error: "toValue is required." });
    if (!Array.isArray(fromValues) || fromValues.length === 0) return res.status(400).json({ error: "fromValues must be a non-empty array." });
    const fromSet = new Set(fromValues.map((v) => String(v || "").trim()).filter(Boolean));
    if (fromSet.size === 0) return res.status(400).json({ error: "fromValues had nothing usable." });

    const doctors = await db.getAllRows("Doctors");
    const toUpdate = doctors.filter((d) => fromSet.has((d.specialty || "").trim()) && (d.specialty || "").trim() !== to);
    if (toUpdate.length === 0) return res.json({ ok: true, updated: 0 });

    await db.batchUpdateRows("Doctors", toUpdate.map((d) => ({ id: d.id, patch: { specialty: to } })));
    await writeAuditLog({
      entityType: "specialty_merge", entityId: "", field: "specialty",
      oldValue: [...fromSet].join(" / "), newValue: to, changedBy: req.repName || "Manager",
      reason: `Merged into ${toUpdate.length} doctor(s)`,
    });
    res.json({ ok: true, updated: toUpdate.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

const DOCTOR_FILLABLE_FIELDS = ["name", "phone", "address", "registrationNumber", "area", "hospital", "specialty"];
app.patch("/api/doctors/:id/complete-info", async (req, res) => {
  try {
    if (!req.repName && req.role !== "manager") return res.status(403).json({ error: "Reps or managers only." });
    const doctors = await db.getAllRows("Doctors");
    const existing = doctors.find((d) => d.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Doctor not found" });
    const patch = {};
    for (const field of DOCTOR_FILLABLE_FIELDS) {
      if (req.body[field] === undefined) continue;
      const value = String(req.body[field]).trim();
      if (value) patch[field] = value;
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    const oldName = existing.name;
    await db.updateRowById("Doctors", existing.id, patch);
    if (patch.name && patch.name !== oldName) {
      await renameEntityAcrossHistory(oldName, patch.name, { includeOrders: false });
      await writeAuditLog({ entityType: "doctor_rename", entityId: existing.id, field: "name", oldValue: oldName, newValue: patch.name, changedBy: req.repName || "Manager", reason: "Corrected via Edit info" });
    }
    res.json({ ok: true, patch });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Doctor Schedule feature — a doctor's standing availability windows (e.g.
// "Mondays 4-6pm"), separate from DOCTOR_FILLABLE_FIELDS above since it's a
// structured list, not a single trimmed string. Purely informational: it
// never validates or blocks an actual booked meeting (My Schedule's
// POST /api/schedule/meetings, below) — that stays a free pick of any date/
// time, same as today. Replaces the doctor's whole window list every save,
// same "resend the full small list" shape as Visits.itemsMentioned.
const DOCTOR_SCHEDULE_DAYS = new Set(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
const SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
app.patch("/api/doctors/:id/schedule", async (req, res) => {
  try {
    if (!req.repName && req.role !== "manager") return res.status(403).json({ error: "Reps or managers only." });
    const doctors = await db.getAllRows("Doctors");
    const existing = doctors.find((d) => d.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Doctor not found" });
    const input = Array.isArray(req.body.schedule) ? req.body.schedule : [];
    const schedule = [];
    for (const w of input) {
      const day = DOCTOR_SCHEDULE_DAYS.has(w?.day) ? w.day : null;
      const start = SCHEDULE_TIME_RE.test(w?.start) ? w.start : null;
      const end = SCHEDULE_TIME_RE.test(w?.end) ? w.end : null;
      if (!day || !start || !end) return res.status(400).json({ error: "Each availability window needs a day and a valid start/end time." });
      if (start >= end) return res.status(400).json({ error: `${day}'s window must end after it starts.` });
      schedule.push({ day, start, end });
    }
    await db.updateRowById("Doctors", existing.id, { schedule: schedule.length ? JSON.stringify(schedule) : "" });
    res.json({ ok: true, schedule });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/nutritionists/:id", requireManager, async (req, res) => {
  try {
    const patch = {};
    if (req.body.assignedRep !== undefined) patch.assignedRep = req.body.assignedRep;
    // discountRate is the one field Doctors never needed — it's what lets
    // POST /api/orders resolve a rate for a nutritionist/dietitian order,
    // same as Clients.discountRate does for pharmacies.
    if (req.body.discountRate !== undefined) patch.discountRate = req.body.discountRate;
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    const nutritionists = await db.getAllRows("Nutritionists");
    const previous = nutritionists.find((n) => n.id === req.params.id);
    if (!previous) return res.status(404).json({ error: "Nutritionist/dietitian not found" });
    await db.updateRowById("Nutritionists", req.params.id, patch);
    if (patch.assignedRep !== undefined && (previous.assignedRep || "") !== patch.assignedRep) {
      await writeAuditLog({
        entityType: "customer_assignment", entityId: req.params.id, field: "assignedRep",
        oldValue: previous.assignedRep, newValue: patch.assignedRep, changedBy: req.repName || "Manager",
      });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

const NUTRITIONIST_FILLABLE_FIELDS = ["name", "phone", "address", "registrationNumber", "area", "workplace", "specialty"];
app.patch("/api/nutritionists/:id/complete-info", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Reps only." });
    const nutritionists = await db.getAllRows("Nutritionists");
    const existing = nutritionists.find((n) => n.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Nutritionist/dietitian not found" });
    const patch = {};
    for (const field of NUTRITIONIST_FILLABLE_FIELDS) {
      if (req.body[field] === undefined) continue;
      const value = String(req.body[field]).trim();
      if (value) patch[field] = value;
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    const oldName = existing.name;
    await db.updateRowById("Nutritionists", existing.id, patch);
    if (patch.name && patch.name !== oldName) {
      // Unlike doctors, nutritionists/dietitians can place orders — a rename
      // must also repoint Orders.clientName or historical orders would
      // silently stop showing up under the corrected name.
      await renameEntityAcrossHistory(oldName, patch.name, { includeOrders: true });
      await writeAuditLog({ entityType: "nutritionist_rename", entityId: existing.id, field: "name", oldValue: oldName, newValue: patch.name, changedBy: req.repName, reason: "Corrected via Edit info" });
    }
    res.json({ ok: true, patch });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/reps", requireManager, async (req, res) => {
  try {
    const reps = await db.getAllRows("Reps");
    res.json(reps.map((r) => ({
      id: r.id, name: r.name, passcode: r.passcode, email: r.email || "", exportSheetId: r.exportSheetId || "",
      telegramLinked: Boolean(r.telegramChatId), isSupervisor: r.isSupervisor === "true",
      supplementStoresOnly: r.supplementStoresOnly === "true",
      medRepOnly: r.medRepOnly === "true",
    })));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/reps", requireManager, async (req, res) => {
  try {
    const { name, passcode, email } = req.body;
    if (!name || !passcode || !email) return res.status(400).json({ error: "name, passcode, and email are required" });
    let exportSheetId = "";
    try {
      exportSheetId = await db.createRepExportSheet(name.trim(), email.trim());
    } catch (e) {
      console.error("Couldn't create visits export sheet", e.message);
    }
    const rep = { id: `rep${crypto.randomUUID()}`, name: name.trim(), passcode, email: email.trim(), exportSheetId, isSupervisor: "false" };
    await db.appendRow("Reps", rep);
    res.json(rep);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/reps/:id", requireManager, async (req, res) => {
  try {
    const patch = {};
    if (req.body.email !== undefined) patch.email = req.body.email.trim();
    if (req.body.passcode !== undefined) {
      if (!req.body.passcode) return res.status(400).json({ error: "Passcode can't be empty." });
      patch.passcode = req.body.passcode;
    }
    if (req.body.isSupervisor !== undefined) patch.isSupervisor = req.body.isSupervisor ? "true" : "false";
    // Independent, combinable flags, not mutually exclusive — a rep can be
    // both a sales rep (Pharmacies + Supplement Stores) and a med rep
    // (Doctors + Nutritionists/Dietitians) at once. Column names kept as-is
    // (supplementStoresOnly/medRepOnly) to avoid a sheet migration; see
    // requireAuth's comment in this file for what they mean now.
    if (req.body.supplementStoresOnly !== undefined) {
      patch.supplementStoresOnly = req.body.supplementStoresOnly ? "true" : "false";
    }
    if (req.body.medRepOnly !== undefined) {
      patch.medRepOnly = req.body.medRepOnly ? "true" : "false";
    }
    const ok = await db.updateRowById("Reps", req.params.id, patch);
    if (!ok) return res.status(404).json({ error: "Rep not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// No requireManager here — reps need to check their own link status too.
// Nothing returned is sensitive: a boolean or two and the bot's public username.
app.get("/api/telegram/status", async (req, res) => {
  try {
    const configured = telegram.isConfigured();
    if (!configured) return res.json({ configured: false });
    const settings = await db.getSettings();
    const result = { configured, botUsername: telegramBotUsername || "", managerLinked: Boolean(settings.managerTelegramChatId) };
    if (req.repName) {
      const reps = await db.getAllRows("Reps");
      const rep = reps.find((r) => r.name === req.repName);
      result.repLinked = Boolean(rep?.telegramChatId);
    }
    res.json(result);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Lets a rep generate their own link code, unlike the manager-only
// /api/reps/:id/telegram-link-code — a rep doesn't have (and shouldn't need)
// their own Reps row's internal id.
app.post("/api/reps/me/telegram-link-code", async (req, res) => {
  try {
    if (!req.repName) return res.status(403).json({ error: "Reps only." });
    if (!telegram.isConfigured()) return res.status(400).json({ error: "Telegram isn't configured on the server yet." });
    const reps = await db.getAllRows("Reps");
    const rep = reps.find((r) => r.name === req.repName);
    if (!rep) return res.status(404).json({ error: "Rep not found" });
    const code = crypto.randomBytes(4).toString("hex");
    await db.updateRowById("Reps", rep.id, { telegramLinkCode: code });
    res.json({ code, botUsername: telegramBotUsername });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/telegram/send-digest-now", requireManager, async (req, res) => {
  try {
    if (!telegram.isConfigured()) return res.status(400).json({ error: "Telegram isn't configured on the server yet." });
    const settings = await db.getSettings();
    if (!settings.managerTelegramChatId) return res.status(400).json({ error: "Link your own Telegram first." });
    const { year, month } = beirutDateParts(new Date());
    const thisMonth = `${year}-${String(month).padStart(2, "0")}`;
    await runMonthlyDigest(thisMonth);
    await db.setSettings({ lastMonthlyDigestMonth: thisMonth });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/reps/:id/telegram-link-code", requireManager, async (req, res) => {
  try {
    if (!telegram.isConfigured()) return res.status(400).json({ error: "Telegram isn't configured on the server yet." });
    const code = crypto.randomBytes(4).toString("hex");
    const ok = await db.updateRowById("Reps", req.params.id, { telegramLinkCode: code });
    if (!ok) return res.status(404).json({ error: "Rep not found" });
    res.json({ code, botUsername: telegramBotUsername });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/settings/telegram-link-code", requireManager, async (req, res) => {
  try {
    if (!telegram.isConfigured()) return res.status(400).json({ error: "Telegram isn't configured on the server yet." });
    const code = crypto.randomBytes(4).toString("hex");
    await db.setSettings({ managerTelegramLinkCode: code });
    res.json({ code, botUsername: telegramBotUsername });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/reps/:id/create-export-sheet", requireManager, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "email is required" });
    const reps = await db.getAllRows("Reps");
    const rep = reps.find((r) => r.id === req.params.id);
    if (!rep) return res.status(404).json({ error: "Rep not found" });
    // Save the email first so it isn't lost if sheet creation below fails.
    await db.updateRowById("Reps", req.params.id, { email: email.trim() });
    const exportSheetId = await db.createRepExportSheet(rep.name, email.trim());
    await db.updateRowById("Reps", req.params.id, { exportSheetId });
    res.json({ ok: true, exportSheetId });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/reps/me/export-sheet", async (req, res) => {
  try {
    if (!req.repName) return res.json({ exportSheetId: "" });
    const reps = await db.getAllRows("Reps");
    const rep = reps.find((r) => r.name === req.repName);
    res.json({ exportSheetId: rep?.exportSheetId || "" });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/reps/:id", requireManager, async (req, res) => {
  try {
    await db.deleteRowById("Reps", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Rep Targets (Manager Performance Management redesign) ----------
// One row per rep, upserted by repName (never duplicated). Every numeric
// field here is independent per rep and manager-set — there is no fallback
// derivation from role/entity-type flags baked in here; the client falls
// back to the pre-existing global Settings.monthlyVisitTarget only for a rep
// who has no RepTargets row yet at all.
const REP_TARGET_NUMERIC_FIELDS = [
  "fieldDaysPerMonth", "fieldHoursPerDay", "minVisitsPerDay", "targetVisitsPerDay", "stretchVisitsPerDay",
  "monthlyVisitTargetOverride", "doctorVisitTarget", "pharmacyVisitTarget", "followUpTarget",
  "coverageTargetPct", "qualityCallTargetPct", "revenueTarget", "conversionTargetPct",
];
function parseRepTarget(t) {
  const out = { id: t.id, repName: t.repName, territory: t.territory || "" };
  for (const f of REP_TARGET_NUMERIC_FIELDS) {
    out[f] = t[f] !== "" && t[f] != null && !Number.isNaN(Number(t[f])) ? Number(t[f]) : null;
  }
  out.updatedBy = t.updatedBy || "";
  out.updatedAt = t.updatedAt || "";
  return out;
}

// Read access extended to isSupervisor — the Head of Sales already has
// team-wide Performance/Locations visibility (see requireManager comment
// history elsewhere), and RepTargets carries no sensitive data (unlike
// GET /api/reps, which includes passcodes and stays manager-only). Writing
// a target profile stays manager-only (PUT below).
app.get("/api/rep-targets", async (req, res) => {
  try {
    if (req.role !== "manager" && !req.isSupervisor) return res.status(403).json({ error: "Managers only." });
    const rows = await db.getAllRows("RepTargets");
    res.json({ targets: rows.map(parseRepTarget) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Upsert by repName — a rep's target profile is a single row that gets
// edited over time, not re-created; every changed field is diffed against
// the previous value and written to AuditLog individually so the Targets
// page's history reads as "fieldDaysPerMonth: 18 -> 20", not one opaque
// "target changed" line.
app.put("/api/rep-targets/:repName", requireManager, async (req, res) => {
  try {
    const repName = req.params.repName;
    const rows = await db.getAllRows("RepTargets");
    const existing = rows.find((t) => t.repName === repName);
    const now = new Date().toISOString();
    const changedBy = req.repName || "Manager";

    const nextValues = { territory: req.body.territory !== undefined ? String(req.body.territory).trim() : (existing?.territory || "") };
    for (const f of REP_TARGET_NUMERIC_FIELDS) {
      if (req.body[f] !== undefined) {
        const n = Number(req.body[f]);
        nextValues[f] = req.body[f] === "" || req.body[f] === null ? "" : (Number.isNaN(n) ? (existing?.[f] ?? "") : n);
      } else {
        nextValues[f] = existing?.[f] ?? "";
      }
    }

    const auditWrites = [];
    const fieldsToDiff = ["territory", ...REP_TARGET_NUMERIC_FIELDS];
    for (const f of fieldsToDiff) {
      const oldVal = existing?.[f] ?? "";
      const newVal = nextValues[f] ?? "";
      if (String(oldVal) !== String(newVal)) {
        auditWrites.push({ entityType: "rep_target", entityId: repName, field: f, oldValue: oldVal, newValue: newVal, changedBy });
      }
    }

    if (existing) {
      await db.updateRowById("RepTargets", existing.id, { ...nextValues, updatedBy: changedBy, updatedAt: now });
    } else {
      await db.appendRow("RepTargets", {
        id: `rt${crypto.randomUUID()}`, repName, ...nextValues, updatedBy: changedBy, updatedAt: now,
      });
    }
    for (const w of auditWrites) await writeAuditLog(w);
    res.json({ ok: true, changedFields: auditWrites.map((w) => w.field) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Follow-ups list + edit (Manager Performance Management redesign) ----------
// There was previously no way to read FollowUps back through the API at
// all — every mutation happened via CheckInView or Telegram callbacks, and
// the only "overdue" signal in-app was an unrelated cadence-based headcount.
// This gives the Manager Attention section and a rep's own Follow-ups tab
// real, queryable data.
app.get("/api/followups", async (req, res) => {
  try {
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    if (!isTeamWide && !req.repName) return res.status(403).json({ error: "Reps only." });
    let rows = await db.getAllRows("FollowUps");
    if (!isTeamWide) rows = rows.filter((f) => f.repName === req.repName);
    if (req.query.status) rows = rows.filter((f) => f.status === req.query.status);
    if (req.query.repName && isTeamWide) rows = rows.filter((f) => f.repName === req.query.repName);
    // My Schedule's calendar month view — plain string range-filter on the
    // already date-only dueDate, no Date parsing needed (and none wanted:
    // "YYYY-MM-DD" strings compare correctly lexicographically).
    if (req.query.from) rows = rows.filter((f) => f.dueDate && f.dueDate >= req.query.from);
    if (req.query.to) rows = rows.filter((f) => f.dueDate && f.dueDate <= req.query.to);
    rows.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
    res.json({ followups: rows });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Manager-only edit (reschedule a due date, or force a status change) — the
// existing in-app "stop" and Telegram reschedule flows are untouched and
// remain the normal way this happens; this is specifically for a manager
// correcting a follow-up from the new Manager Attention list.
app.patch("/api/followups/:id", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("FollowUps");
    const existing = rows.find((f) => f.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Follow-up not found." });
    const patch = {};
    if (req.body.dueDate !== undefined) patch.dueDate = req.body.dueDate;
    if (req.body.status !== undefined) patch.status = req.body.status;
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    await db.updateRowById("FollowUps", req.params.id, patch);
    for (const [field, newValue] of Object.entries(patch)) {
      if (String(existing[field] || "") !== String(newValue)) {
        await writeAuditLog({ entityType: "followup", entityId: req.params.id, field, oldValue: existing[field], newValue, changedBy: req.repName || "Manager" });
      }
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Sample tracking (manager fulfillment queue + patient-sample stock) ----------
// Every "needed next visit" sample a rep tags lands as an item inside the
// matching FollowUp's sampleItems JSON (see POST /api/followups above) —
// this is the manager's queue for pushing each item through
// pending -> prepared -> given_to_rep, so "did I already prep this /
// already hand it off" lives in the app instead of scattered Telegram
// messages. Personal-use items are just the normal retail bottle (no stock
// effect); patient-sample items draw down SamplePrepStock when handed off.
app.get("/api/sample-fulfillments", requireTabAccess("samples"), async (req, res) => {
  try {
    const followUps = await db.getAllRows("FollowUps");
    const relevant = followUps.filter((f) => f.needsSample === "true" && f.status !== "stopped");
    const rows = [];
    for (const f of relevant) {
      let items = [];
      try { items = JSON.parse(f.sampleItems || "[]"); } catch { items = []; }
      for (const it of items) {
        rows.push({
          followUpId: f.id, productId: it.productId, name: it.name,
          sampleType: it.sampleType === "patient" ? "patient" : "personal",
          qty: Number(it.qty) || 1,
          managerStatus: it.managerStatus || "",
          preparedAt: it.preparedAt || "", preparedBy: it.preparedBy || "",
          givenAt: it.givenAt || "", givenBy: it.givenBy || "",
          expiredAt: it.expiredAt || "", rejectedAt: it.rejectedAt || "", rejectedBy: it.rejectedBy || "",
          repName: f.repName, entityName: f.entityName, dueDate: f.dueDate, followUpStatus: f.status,
        });
      }
    }
    rows.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));
    res.json({ fulfillments: rows });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// sampleType is editable here too (not just at request time in Check-In) —
// the type a rep first picked, or the "personal" default stamped onto
// every request made before this field existed, is often wrong in
// hindsight, and anyone who can see this queue (manager or med rep, same
// gating as the tab itself) should be able to fix it on the spot rather
// than asking the manager to do it. managerStatus transitions (Prepared /
// Given to rep) stay manager-only, enforced client-side by only showing
// those buttons to a manager — the queue itself needs to stay readable
// (and the type fixable) for reps too.
app.patch("/api/sample-fulfillments/:followUpId/:productId", requireTabAccess("samples"), async (req, res) => {
  try {
    const { managerStatus, qty, sampleType } = req.body;
    if (managerStatus !== undefined && !["prepared", "given_to_rep", "expired", "rejected", ""].includes(managerStatus)) {
      return res.status(400).json({ error: "managerStatus must be 'prepared', 'given_to_rep', 'expired', 'rejected', or '' to revert." });
    }
    if (sampleType !== undefined && !["personal", "patient"].includes(sampleType)) {
      return res.status(400).json({ error: "sampleType must be 'personal' or 'patient'." });
    }
    if (managerStatus === undefined && qty === undefined && sampleType === undefined) {
      return res.status(400).json({ error: "Nothing to update." });
    }
    if (managerStatus !== undefined && req.role !== "manager") {
      return res.status(403).json({ error: "Only a manager can change prepared/given status." });
    }
    const followUps = await db.getAllRows("FollowUps");
    const f = followUps.find((fu) => fu.id === req.params.followUpId);
    if (!f) return res.status(404).json({ error: "Follow-up not found." });
    let items = [];
    try { items = JSON.parse(f.sampleItems || "[]"); } catch { items = []; }
    const item = items.find((it) => it.productId === req.params.productId);
    if (!item) return res.status(404).json({ error: "Sample item not found on this follow-up." });

    const prevStatus = item.managerStatus || "";
    const prevType = item.sampleType === "patient" ? "patient" : "personal";
    const prevQty = Number(item.qty) || 1;
    const nextStatus = managerStatus !== undefined ? managerStatus : prevStatus;
    const nextType = sampleType !== undefined ? sampleType : prevType;
    const nextQty = qty !== undefined ? Math.max(1, Number(qty) || 1) : prevQty;
    const who = req.repName || "Manager";
    const now = new Date().toISOString();

    item.qty = nextQty;
    item.managerStatus = nextStatus;
    item.sampleType = nextType;
    if (nextStatus === "prepared" && prevStatus !== "prepared") { item.preparedAt = now; item.preparedBy = who; }
    if (nextStatus === "given_to_rep" && prevStatus !== "given_to_rep") { item.givenAt = now; item.givenBy = who; }
    if (nextStatus === "expired" && prevStatus !== "expired") { item.expiredAt = now; item.expiredBy = who; }
    if (nextStatus === "rejected" && prevStatus !== "rejected") { item.rejectedAt = now; item.rejectedBy = who; }

    // Handing prepared PATIENT samples off to a rep is what actually draws
    // down the prepared pool — personal-use items never touch it. Compares
    // "was this already counted against the pool" (given_to_rep AND
    // patient, under the OLD status/type/qty) against "should it be
    // counted now" (under the NEW status/type/qty), so correcting the type
    // on an already-handed-off item — the exact case that prompted this —
    // properly moves stock in or out instead of leaving it stuck under a
    // type that's no longer correct.
    const wasCounted = prevStatus === "given_to_rep" && prevType === "patient";
    const nowCounted = nextStatus === "given_to_rep" && nextType === "patient";
    if (nowCounted && !wasCounted) await adjustSamplePrepStock(item.productId, item.name, -nextQty, who);
    else if (wasCounted && !nowCounted) await adjustSamplePrepStock(item.productId, item.name, prevQty, who);
    else if (wasCounted && nowCounted && prevQty !== nextQty) await adjustSamplePrepStock(item.productId, item.name, prevQty - nextQty, who);

    await db.updateRowById("FollowUps", f.id, { sampleItems: JSON.stringify(items) });
    res.json({ ok: true, item });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Bulk cleanup for stale pending requests: a sample item's own dueDate
// comes from its PARENT follow-up (see GET /api/sample-fulfillments above),
// which can keep drifting long past that date — rescheduled, snoozed,
// signed in via Telegram without ever touching this item — while the
// sample item itself just sits at managerStatus "" forever, since nothing
// else ever revisits it. Over months this silently piles up into a long
// "pending" queue of requests nobody is ever going to act on. This finds
// every PENDING item (managerStatus "") whose follow-up's dueDate has
// already passed and marks it "expired" — same mechanism as marking one
// prepared/given by hand, just batched, and never touches
// SamplePrepStock (only a "given_to_rep" + patient transition does that,
// see above) so this can never affect real stock counts.
app.post("/api/sample-fulfillments/clear-expired", requireManager, async (req, res) => {
  try {
    const followUps = await db.getAllRows("FollowUps");
    const relevant = followUps.filter((f) => f.needsSample === "true" && f.status !== "stopped" && daysUntilFromToday(f.dueDate) < 0);
    const who = req.repName || "Manager";
    const now = new Date().toISOString();
    let clearedCount = 0;
    for (const f of relevant) {
      let items = [];
      try { items = JSON.parse(f.sampleItems || "[]"); } catch { items = []; }
      let changed = false;
      for (const it of items) {
        if (!it.managerStatus) {
          it.managerStatus = "expired";
          it.expiredAt = now;
          it.expiredBy = who;
          changed = true;
          clearedCount++;
        }
      }
      if (changed) await db.updateRowById("FollowUps", f.id, { sampleItems: JSON.stringify(items) });
    }
    res.json({ ok: true, clearedCount });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Floors at 0 (never negative) — a check-in "gave it today" now also calls
// this (see POST/PATCH /api/visits below) on top of the existing
// given-to-rep handoff, and a check-in must never be blocked or lost over
// an inventory mismatch; if the real world and the app's count disagree
// (two reps giving out the last unit at the same time, a miscount, etc.),
// clamping to 0 here keeps the number honest without losing the record of
// what actually happened.
// Keyed by normalized product NAME, not productId. The Product Catalog has
// duplicate rows for the same product under different ids (repeated
// imports), and those duplicates often also differ in punctuation/spacing
// that a plain trim+lowercase doesn't catch — e.g. "...60 Caps.(alfa)" vs
// "...60 Caps (alfa)" (a period instead of a space before the parenthesis).
// Matching stock by whichever specific id/spelling happened to be restocked
// meant a rep picking a different duplicate row for the exact same product
// at check-in could still see "0 left" even with real stock on hand, even
// after moving this match from productId to a loosely-normalized name.
// Stripping everything but letters and digits collapses every such variant
// (periods, double spaces, non-breaking spaces, capitalization, trailing
// punctuation) down to the same key, so the prep-stock pool follows the
// product regardless of which duplicate catalog id or spelling anyone picks.
function normalizeSamplePrepName(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// Self-heals a data artifact left over from when Sample Prep Stock was
// matched by productId (before that lookup moved to normalized product
// name, above): a duplicate Product Catalog row for the same product could
// each get their own SamplePrepStock row, splitting one real prepared-stock
// pool into several entries that each looked emptier than reality (e.g. a
// manager's real 36-on-hand batch showing as three separate rows, two of
// them stuck at 0). Merges any rows sharing a normalized product name into
// the oldest one — summing what was actually prepared across all of them,
// keeping the highest low-stock threshold set on any of them — and deletes
// the rest. Called on every read/write so it runs transparently; once
// merged, each name maps to exactly one row and this is a no-op.
async function dedupeSamplePrepStockRows() {
  const rows = await db.getAllRows("SamplePrepStock");
  const groups = new Map();
  for (const r of rows) {
    const key = normalizeSamplePrepName(r.productName);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  let anyMerged = false;
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    anyMerged = true;
    group.sort((a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0));
    const [keeper, ...extras] = group;
    const mergedQty = group.reduce((sum, r) => sum + (Number(r.preparedQty) || 0), 0);
    const mergedThreshold = Math.max(...group.map((r) => Number(r.lowStockThreshold) || 0));
    await db.updateRowById("SamplePrepStock", keeper.id, {
      preparedQty: String(mergedQty), lowStockThreshold: String(mergedThreshold),
    });
    for (const extra of extras) await db.deleteRowById("SamplePrepStock", extra.id);
  }
  return anyMerged ? db.getAllRows("SamplePrepStock") : rows;
}

async function adjustSamplePrepStock(productId, productName, deltaQty, who) {
  const rows = await dedupeSamplePrepStockRows();
  const existing = rows.find((r) => normalizeSamplePrepName(r.productName) === normalizeSamplePrepName(productName));
  const now = new Date().toISOString();
  if (existing) {
    await db.updateRowById("SamplePrepStock", existing.id, {
      preparedQty: String(Math.max(0, (Number(existing.preparedQty) || 0) + deltaQty)),
      updatedBy: who, updatedAt: now,
    });
  } else {
    await db.appendRow("SamplePrepStock", {
      id: `sps${crypto.randomUUID()}`, productId, productName,
      preparedQty: String(Math.max(0, deltaQty)), lowStockThreshold: "5", updatedBy: who, updatedAt: now,
    });
  }
}

// Not gated by requireTabAccess("samples") — that setting controls who can
// see the standalone Samples MANAGEMENT tab (fulfillment queue, restock
// logging, edit/delete), which is reasonably restricted. But this read is
// also what CheckInView calls for ANYONE doing a doctor/nutritionist
// check-in, to gate "Gave it today" against real prepared-stock quantities
// — a need that has nothing to do with whether this account can see that
// management tab. DEFAULT_TAB_VISIBILITY.samples has supervisor: false, so
// a supervisor conducting their own doctor visits (supervisors get the
// full rep Check-In experience) was silently getting a 403 on every load,
// swallowed by the client's .catch(() => setSamplePrepStock([])), which
// made every product show "0 left" regardless of real stock — not a name-
// matching bug at all, a permissions gap. Just product names/quantities/
// thresholds, no more sensitive than what Stock/Samples already show.
app.get("/api/sample-prep-stock", async (req, res) => {
  try {
    const rows = await dedupeSamplePrepStockRows();
    const stock = rows
      .map((r) => ({
        id: r.id, productId: r.productId, productName: r.productName,
        preparedQty: Number(r.preparedQty) || 0, lowStockThreshold: Number(r.lowStockThreshold) || 5,
        updatedBy: r.updatedBy || "", updatedAt: r.updatedAt || "",
      }))
      .sort((a, b) => a.productName.localeCompare(b.productName));
    res.json({ stock });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Logging a prep batch ("I just made 20 more units of X") — the proactive
// top-up this whole feature exists for, done ahead of any specific request
// so the manager is never caught flat-footed by the next Telegram ping.
app.post("/api/sample-prep-stock/restock", requireManager, async (req, res) => {
  try {
    const { productId, productName, qty, lowStockThreshold } = req.body;
    if (!productId || !productName) return res.status(400).json({ error: "productId and productName are required." });
    const qtyNum = Number(qty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) return res.status(400).json({ error: "qty must be a positive number." });
    await adjustSamplePrepStock(productId, productName, qtyNum, req.repName || "Manager");
    if (lowStockThreshold !== undefined) {
      const rows = await db.getAllRows("SamplePrepStock");
      const row = rows.find((r) => normalizeSamplePrepName(r.productName) === normalizeSamplePrepName(productName));
      if (row) await db.updateRowById("SamplePrepStock", row.id, { lowStockThreshold: String(Math.max(0, Number(lowStockThreshold) || 0)) });
    }
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Direct correction of an already-logged prep-stock line (e.g. a miscount,
// or a batch that spoiled/expired before being handed out) — an absolute
// set, unlike restock's additive delta above, since "fix it to be exactly
// N" is a different intent than "I just made N more."
app.patch("/api/sample-prep-stock/:id", requireManager, async (req, res) => {
  try {
    const { preparedQty, lowStockThreshold } = req.body;
    const patch = {};
    if (preparedQty !== undefined) {
      const qtyNum = Number(preparedQty);
      if (!Number.isFinite(qtyNum) || qtyNum < 0) return res.status(400).json({ error: "preparedQty must be a non-negative number." });
      patch.preparedQty = String(qtyNum);
    }
    if (lowStockThreshold !== undefined) {
      const thresholdNum = Number(lowStockThreshold);
      if (!Number.isFinite(thresholdNum) || thresholdNum < 0) return res.status(400).json({ error: "lowStockThreshold must be a non-negative number." });
      patch.lowStockThreshold = String(thresholdNum);
    }
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "Nothing to update." });
    const rows = await db.getAllRows("SamplePrepStock");
    const row = rows.find((r) => r.id === req.params.id);
    if (!row) return res.status(404).json({ error: "Sample prep stock row not found." });
    patch.updatedBy = req.repName || "Manager";
    patch.updatedAt = new Date().toISOString();
    await db.updateRowById("SamplePrepStock", row.id, patch);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Stops tracking a product as a prepared patient sample entirely — it drops
// off the Patient-type search in Check-In (back to full-catalog-only via
// "Flag as interest") until someone logs a fresh prep batch for it again.
// Deliberately does NOT touch the Samples log (past gave/interest rows for
// this product stay exactly as they were) — this only removes the running
// stock count, which is a different, disposable thing.
app.delete("/api/sample-prep-stock/:id", requireManager, async (req, res) => {
  try {
    const ok = await db.deleteRowById("SamplePrepStock", req.params.id);
    if (!ok) return res.status(404).json({ error: "Sample prep stock row not found." });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Manager coaching notes (Manager Performance Management redesign) ----------
// Always appended, never overwritten or edited — "Coaching Priority" is a
// running history per rep, not a single mutable note.
app.get("/api/manager-notes", requireManager, async (req, res) => {
  try {
    let rows = await db.getAllRows("ManagerNotes");
    if (req.query.repName) rows = rows.filter((n) => n.repName === req.query.repName);
    rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ notes: rows });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/manager-notes", requireManager, async (req, res) => {
  try {
    const { repName, note, coachingAction, reviewDate } = req.body;
    if (!repName || !note) return res.status(400).json({ error: "repName and note are required" });
    const entry = {
      id: `mn${crypto.randomUUID()}`,
      repName, note: String(note).trim(),
      coachingAction: coachingAction || "", reviewDate: reviewDate || "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(),
    };
    await db.appendRow("ManagerNotes", entry);
    await writeAuditLog({ entityType: "manager_note", entityId: entry.id, field: "note", oldValue: "", newValue: entry.note, changedBy: entry.createdBy });
    res.json(entry);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/clients/import-bulk", requireManager, async (req, res) => {
  try {
    const { toAdd, type } = req.body;
    const addList = Array.isArray(toAdd) ? toAdd : [];
    // One import batch is always one category — an Excel file of supplement
    // stores has no per-row "type" column to map, so this applies to the
    // whole batch rather than being read per row.
    const resolvedType = type === "supplement_store" ? "supplement_store" : "pharmacy";

    // Dedup authoritatively here, not just in the browser — the client's
    // "existing pharmacies" copy is a snapshot that can lag behind (loaded
    // once per session, not polled), and multiple managers can import
    // overlapping files around the same time. Guards against both the
    // already-in-the-sheet case and duplicates within this same submitted
    // chunk.
    const existing = await db.getAllRows("Clients");
    const existingNames = new Set(existing.map((c) => c.name.toLowerCase().trim()));
    const seenInRequest = new Set();

    const newClients = [];
    let skipped = 0;
    addList.filter((c) => c.name).forEach((c) => {
      const key = String(c.name).toLowerCase().trim();
      if (existingNames.has(key) || seenInRequest.has(key)) { skipped++; return; }
      seenInRequest.add(key);
      newClients.push({
        id: `c${crypto.randomUUID()}`,
        name: String(c.name).trim(),
        phone: c.phone || "",
        tier: c.tier || "B",
        area: c.area || "",
        assignedRep: c.assignedRep || "",
        registrationNumber: c.registrationNumber || "",
        address: c.address || "",
        nameAr: c.nameAr || "",
        type: resolvedType,
      });
    });

    if (newClients.length > 0) await db.appendRows("Clients", newClients);

    res.json({ ok: true, added: newClients.length, skipped });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Duplicate-safe pharmacy import (preview + commit) ----------
// A separate, more careful path than /api/clients/import-bulk above — that
// route only ever compares by exact (case-insensitive) name, which is fine
// for a manager's own curated file but not safe for an external directory
// full of slightly different spellings/phone formats for pharmacies that
// may already be real clients. This never touches an existing Clients row
// (no update, ever) and never deletes anything — it only ever decides
// whether to APPEND a genuinely new one. Reused by both the preview (dry
// run, tells the manager what WOULD happen) and the commit (actually
// appends) so the two can never classify a row differently.
function normalizePhoneDigits(s) {
  return String(s || "").replace(/[^0-9]/g, "");
}
// Strips generic "pharmacy" wording (so "Pharmadol" and "Pharmadol
// Pharmacy" normalize to the same core name) plus punctuation/casing, but
// never touches the distinguishing part of a name.
//
// Memoized by raw input string. classifyImportRows calls this on the SAME
// existing client's name up to once per Excel row, and on the SAME Excel
// row's name up to once per existing client — comparing 343 rows against
// ~1,400 real clients recomputed this (and normalizeAddressText below)
// roughly 475,000 times in production, when there are only ~1,700 distinct
// strings to actually normalize. That redundant work was the real reason a
// real import took 70+ seconds server-side, long enough to trip even a 60s
// client timeout and occasionally a 502 from Render's own gateway. Caching
// by input turns the cost into O(rows + candidates) instead of
// O(rows × candidates), with zero change in output — both functions are
// pure, and only ever called from this import-matching code.
const normalizeNameCoreCache = new Map();
function normalizeNameCore(rawInput) {
  const s = String(rawInput || "");
  let cached = normalizeNameCoreCache.get(s);
  if (cached === undefined) {
    cached = s
      .toLowerCase()
      .replace(/pharmacie|pharmacy|pharma\b/g, "")
      .replace(/[^a-z0-9؀-ۿ]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
    normalizeNameCoreCache.set(s, cached);
  }
  return cached;
}
const ADDRESS_TERM_NORMALIZATIONS = [
  [/\bstr\.?\b/g, "street"], [/\bst\.?\b/g, "street"],
  [/\brd\.?\b/g, "road"],
  [/\bbldg\.?\b/g, "building"],
  [/\bctr\.?\b/g, "center"], [/\bctre\.?\b/g, "center"], [/\bcentre\b/g, "center"],
  [/\bopp\.?\b/g, "opposite"],
  [/\bnr\.?\b/g, "near"],
];
const normalizeAddressTextCache = new Map();
function normalizeAddressText(rawInput) {
  const s = String(rawInput || "");
  let cached = normalizeAddressTextCache.get(s);
  if (cached === undefined) {
    let t = s.toLowerCase();
    for (const [rx, replacement] of ADDRESS_TERM_NORMALIZATIONS) t = t.replace(rx, replacement);
    cached = t.replace(/[^a-z0-9؀-ۿ]+/g, " ").trim().replace(/\s+/g, " ");
    normalizeAddressTextCache.set(s, cached);
  }
  return cached;
}
// "al"/"el" (the Arabic definite article, transliterated), "mar"/"saint"
// (a mandatory prefix on any name honoring a saint), and "new"/"modern" (a
// generic rebrand qualifier) each open a huge share of real Lebanese
// pharmacy names — "Mar Takla" and "Mar Roukoz" share nothing meaningful,
// but a naive token-overlap check would call that a 50% match. Dropped
// here, so overlap only ever measures the actually distinguishing words.
// Confirmed against the real 343-pharmacy file this was built for: without
// this, roughly 40% of genuinely unrelated pharmacies falsely matched each
// other on name alone.
const OVERLAP_STOPWORDS = new Set(["al", "el", "and", "of", "the", "mar", "saint", "new", "modern"]);
// Fraction of the SHORTER meaningful-token set that also appears in the
// other — generous on purpose, since one side is often an abbreviated or
// partial address, but never counts a stopword as a shared word. Requires
// at least 2 meaningful tokens on the shorter side: a single remaining word
// (e.g. "Pharma Care" -> "care" once the generic "pharma" is stripped) is
// too generic on its own to safely fuzzy-match against anything — it's
// only ever compared via the exact/substring "strong" check above this.
function tokenOverlapRatio(a, b) {
  const meaningful = (s) => s.split(" ").filter((t) => t.length >= 2 && !OVERLAP_STOPWORDS.has(t));
  const ta = new Set(meaningful(a));
  const tb = new Set(meaningful(b));
  if (Math.min(ta.size, tb.size) < 2) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / Math.min(ta.size, tb.size);
}
// "strong" / "weak" / "none" — never a raw boolean, since the caller needs
// to combine this with the address signal before deciding DUPLICATE vs
// NEEDS_REVIEW (name alone, even an exact one, is never enough on its own —
// see the decision table in matchImportRow below).
// Whole-word substring containment — e.g. "Rayan" is a real match inside
// "Al Rayan" ("Al Rayan" padded is " al rayan ", which contains " rayan ").
// Plain string .includes() would ALSO match on a coincidental character run
// that straddles two unrelated words — "H&A pharmacy" normalizes to "h a",
// which is a literal substring of "atash and i" purely because "atasH
// Andi" happens to spell "h a" at the word boundary, even though the two
// names share nothing. Padding both sides with spaces and requiring the
// shorter one to appear as a space-delimited chunk rules that out.
function containsWholeWords(haystack, needle) {
  return needle.length > 0 && ` ${haystack} `.includes(` ${needle} `);
}
function nameMatchStrength(aName, aNameAr, bName, bNameAr) {
  const nA = normalizeNameCore(aName);
  const nB = normalizeNameCore(bName);
  if (nA && nB) {
    if (nA === nB) return "strong";
    if (nA.length >= 3 && nB.length >= 3 && (containsWholeWords(nA, nB) || containsWholeWords(nB, nA))) return "strong";
    if (tokenOverlapRatio(nA, nB) >= 0.5) return "weak";
  }
  const arA = normalizeNameCore(aNameAr);
  const arB = normalizeNameCore(bNameAr);
  if (arA && arB && arA === arB) return "strong";
  return "none";
}
// Compares every combination of the two sides' address fields (English vs
// English, Arabic vs Arabic, AND English vs Arabic each way), taking the
// strongest result found rather than stopping at the first pair that has
// text on both sides. Two reasons this can't just compare addressAr to
// addressAr: (1) addressAr is a brand-new field — an existing client
// created before this import feature has it blank, so its real Arabic
// address (if it has one at all) lives in the plain `address` field,
// whichever script it happens to be written in; (2) a weak English-address
// match must not short-circuit before a genuinely strong Arabic match on
// the SAME pair of pharmacies gets a chance to be checked.
function addressMatchStrength(aAddr, aAddrAr, bAddr, bAddrAr) {
  // Normalize each of the 4 raw strings exactly once (normalizeAddressText
  // is memoized anyway, but there's no reason to even do the cache lookup
  // twice per side within a single call).
  const nAddr = normalizeAddressText(aAddr);
  const nAddrAr = normalizeAddressText(aAddrAr);
  const nBddr = normalizeAddressText(bAddr);
  const nBddrAr = normalizeAddressText(bAddrAr);
  const pairs = [
    [nAddr, nBddr],
    [nAddrAr, nBddrAr],
    [nAddrAr, nBddr],
    [nAddr, nBddrAr],
  ];
  let sawWeak = false;
  for (const [nA, nB] of pairs) {
    if (!nA || !nB) continue;
    if (nA === nB) return "strong";
    const ratio = tokenOverlapRatio(nA, nB);
    if (ratio >= 0.6) return "strong";
    if (ratio >= 0.3) sawWeak = true;
  }
  return sawWeak ? "weak" : "none";
}

// Compares one incoming row (from the Excel file OR a not-yet-committed
// earlier row in the same file) against one candidate — existing client or
// prior row — and returns a classification, or null if nothing about this
// pair is worth flagging. `candidateLabel` is what to show as the "matched"
// side of the preview table; `candidateIsExisting` controls the wording
// only (a within-file duplicate is worded differently from a real client
// match) — the decision logic itself is identical either way, since a
// second copy of the same pharmacy is a duplicate regardless of which list
// it was first seen in.
function matchImportRow(row, candidate, candidateLabel, candidateIsExisting) {
  const rowPhone = normalizePhoneDigits(row.phone);
  const candidatePhone = normalizePhoneDigits(candidate.phone);
  if (rowPhone && candidatePhone && rowPhone === candidatePhone) {
    return {
      matchedLabel: candidateLabel,
      matchedClientId: candidateIsExisting ? candidate.id : "",
      reason: candidateIsExisting ? "Same phone number" : "Same phone number as another row in this file",
      status: "DUPLICATE", confidence: "High",
    };
  }
  const nameStrength = nameMatchStrength(row.name, row.nameAr, candidate.name, candidate.nameAr);
  const addrStrength = addressMatchStrength(row.address, row.addressAr, candidate.address, candidate.addressAr);
  if (nameStrength === "strong" && addrStrength === "strong") {
    return {
      matchedLabel: candidateLabel,
      matchedClientId: candidateIsExisting ? candidate.id : "",
      reason: candidateIsExisting ? "Name + address match" : "Name + address match with another row in this file",
      status: "DUPLICATE", confidence: "High",
    };
  }
  if (nameStrength === "strong" || (nameStrength === "weak" && addrStrength !== "none")) {
    return {
      matchedLabel: candidateLabel,
      matchedClientId: candidateIsExisting ? candidate.id : "",
      reason: `Similar name${addrStrength !== "none" ? " and address" : ", different phone/address"}`,
      status: "NEEDS_REVIEW", confidence: nameStrength === "strong" ? "Medium" : "Low",
    };
  }
  if (nameStrength === "weak") {
    return {
      matchedLabel: candidateLabel,
      matchedClientId: candidateIsExisting ? candidate.id : "",
      reason: "Similar name only, different phone/address",
      status: "NEEDS_REVIEW", confidence: "Low",
    };
  }
  return null;
}
const IMPORT_STATUS_RANK = { DUPLICATE: 2, NEEDS_REVIEW: 1 };
const IMPORT_CONFIDENCE_RANK = { High: 3, Medium: 2, Low: 1 };
// Runs the whole file's rows through matchImportRow against both the live
// Clients list and every row already accepted earlier in this SAME batch
// (so the file duplicating itself is caught too, and a same-file duplicate
// pair always keeps only its FIRST occurrence as the "importable" one).
// Never mutates anything — used identically by the preview and the commit,
// so the commit can never accept a row the preview didn't already clear.
function classifyImportRows(rows, existingClients) {
  const acceptedSoFar = []; // rows from this batch classified IMPORTED so far
  return rows.map((row) => {
    let best = null;
    for (const client of existingClients) {
      const m = matchImportRow(row, client, client.name, true);
      if (!m) continue;
      if (!best || IMPORT_STATUS_RANK[m.status] > IMPORT_STATUS_RANK[best.status]
        || (IMPORT_STATUS_RANK[m.status] === IMPORT_STATUS_RANK[best.status] && IMPORT_CONFIDENCE_RANK[m.confidence] > IMPORT_CONFIDENCE_RANK[best.confidence])) {
        best = m;
      }
    }
    for (const priorRow of acceptedSoFar) {
      const m = matchImportRow(row, priorRow, priorRow.name, false);
      if (!m) continue;
      if (!best || IMPORT_STATUS_RANK[m.status] > IMPORT_STATUS_RANK[best.status]
        || (IMPORT_STATUS_RANK[m.status] === IMPORT_STATUS_RANK[best.status] && IMPORT_CONFIDENCE_RANK[m.confidence] > IMPORT_CONFIDENCE_RANK[best.confidence])) {
        best = m;
      }
    }
    if (!best) {
      acceptedSoFar.push(row);
      return { ...row, matchedLabel: "", matchedClientId: "", reason: "No match", status: "IMPORTED", confidence: "High" };
    }
    return { ...row, ...best };
  });
}

app.post("/api/clients/import-preview", requireManager, async (req, res) => {
  // Explicit entry/exit timing — the "Couldn't reach the server" timeout
  // this route hit in production gave no server-side evidence either way of
  // whether the request arrived at all or was just slow, since a clean
  // success path logs nothing on its own. This makes both visible in the
  // Render log regardless of which one it turns out to be next time.
  const startedAt = Date.now();
  const rowCount = Array.isArray(req.body?.rows) ? req.body.rows.length : 0;
  console.log(`import-preview: received, ${rowCount} rows`);
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    const existingClients = await db.getAllRows("Clients");
    const results = classifyImportRows(rows, existingClients);
    const summary = {
      total: results.length,
      imported: results.filter((r) => r.status === "IMPORTED").length,
      duplicate: results.filter((r) => r.status === "DUPLICATE").length,
      needsReview: results.filter((r) => r.status === "NEEDS_REVIEW").length,
    };
    console.log(`import-preview: done in ${Date.now() - startedAt}ms — ${existingClients.length} existing clients compared against`);
    res.json({ results, summary });
  } catch (e) {
    console.log(`import-preview: failed after ${Date.now() - startedAt}ms`);
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Only the import-provided identity/contact/location fields — never tier,
// assignedRep, registrationNumber, coordsLat/Lng, discountRate, or type,
// which have nothing to do with the Excel and belong to the manager's own
// existing business relationship with that client.
function importRowToClientFields(r) {
  return {
    name: r.name, phone: r.phone || "", area: r.area || "",
    subTerritory: r.subTerritory || "", address: r.address || "",
    nameAr: r.nameAr || "", addressAr: r.addressAr || "",
  };
}

// Re-runs the EXACT same classification at commit time (never trusts the
// preview's classification to still hold — the live sheet may have changed
// since, e.g. another manager importing concurrently) and only ever appends
// or updates rows the manager explicitly approved AND that are STILL
// genuinely eligible under a fresh classification. This is also what makes
// the whole import idempotent: running it again with the same file
// re-classifies every previously-imported row as DUPLICATE against the
// now-updated Clients list, so a second run adds zero rows.
//
// A NEEDS_REVIEW row only moves if the manager picked an explicit action on
// it: "add_new" appends it as a separate new client (same as before);
// "replace" instead overwrites the matched EXISTING client's own
// name/phone/area/subTerritory/address fields with the Excel row's values
// (never its tier/assignedRep/registrationNumber/discountRate — those are
// the manager's own business data, unrelated to the Excel), and is only
// honored if that row still has a real matchedClientId after
// re-classification — a within-file collision (matched against another
// Excel row, not a real client) has none, since there is nothing to
// replace. A DUPLICATE is never overridable, at any confidence or action:
// "do not create duplicate records" has no exception in this tool,
// matching what was asked for.
app.post("/api/clients/import-preview/commit", requireManager, async (req, res) => {
  const startedAt = Date.now();
  const rowCount = Array.isArray(req.body?.rows) ? req.body.rows.length : 0;
  console.log(`import-preview/commit: received, ${rowCount} rows`);
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
    const existingClients = await db.getAllRows("Clients");
    const results = classifyImportRows(rows, existingClients);
    const newClients = [];
    const updates = [];
    let blockedAsDuplicate = 0;
    let blockedInvalidReplace = 0;
    results.forEach((r, i) => {
      const action = rows[i]?.action || (rows[i]?.forceImport ? "add_new" : "");
      if (r.status === "DUPLICATE") { if (action) blockedAsDuplicate++; return; }
      if (r.status === "IMPORTED") {
        newClients.push({
          id: `c${crypto.randomUUID()}`,
          ...importRowToClientFields(r),
          tier: "B", assignedRep: "", registrationNumber: "",
          coordsLat: "", coordsLng: "", discountRate: "", type: "pharmacy",
        });
        return;
      }
      // NEEDS_REVIEW
      if (action === "replace") {
        if (r.matchedClientId) updates.push({ id: r.matchedClientId, patch: importRowToClientFields(r) });
        else blockedInvalidReplace++;
        return;
      }
      if (action === "add_new") {
        newClients.push({
          id: `c${crypto.randomUUID()}`,
          ...importRowToClientFields(r),
          tier: "B", assignedRep: "", registrationNumber: "",
          coordsLat: "", coordsLng: "", discountRate: "", type: "pharmacy",
        });
      }
    });
    if (newClients.length > 0) await db.appendRows("Clients", newClients);
    if (updates.length > 0) await db.batchUpdateRows("Clients", updates);
    console.log(`import-preview/commit: done in ${Date.now() - startedAt}ms — added ${newClients.length}, updated ${updates.length}`);
    res.json({ ok: true, added: newClients.length, updated: updates.length, blockedAsDuplicate, blockedInvalidReplace });
  } catch (e) {
    console.log(`import-preview/commit: failed after ${Date.now() - startedAt}ms`);
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// One-time fix for a real bug: the duplicate-safe pharmacy import used to
// map the app's Territory field (`area`) from the Excel's "Area" column,
// but a real production file (343 Baabda-area rows) had that column set to
// the single useless constant "Zahraa" for every row, while the REAL
// district ("Baabda") was sitting in "Governorate/District" instead — which
// the import never read into `area` at all. Every pharmacy that import
// touched (whether newly added or updated via "Replace") ended up with
// area="Zahraa" instead of "Baabda" as a result. "Zahraa" as an exact,
// case-sensitive value is specific enough to this one bug that it's safe to
// list every pharmacy currently carrying it as a likely victim — but this
// still previews the full list and requires an explicit apply, exactly
// like every other bulk-correction tool in this app, rather than silently
// mass-editing records.
app.get("/api/clients/fix-zahraa-territory", requireManager, async (req, res) => {
  try {
    const clients = await db.getAllRows("Clients");
    const candidates = clients
      .filter((c) => (c.type || "pharmacy") === "pharmacy" && c.area === "Zahraa")
      .map((c) => ({ id: c.id, name: c.name, phone: c.phone || "", subTerritory: c.subTerritory || "", address: c.address || "" }));
    res.json({ candidates });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/clients/fix-zahraa-territory/apply", requireManager, async (req, res) => {
  try {
    const ids = new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String));
    if (ids.size === 0) return res.status(400).json({ error: "No ids provided." });
    const clients = await db.getAllRows("Clients");
    // Re-verify each id is STILL mislabeled "Zahraa" right now, in case the
    // live data changed since the preview was fetched — never blindly
    // trust a client-supplied id list for a bulk field write.
    const updates = clients
      .filter((c) => ids.has(String(c.id)) && c.area === "Zahraa")
      .map((c) => ({ id: c.id, patch: { area: "Baabda" } }));
    if (updates.length > 0) await db.batchUpdateRows("Clients", updates);
    res.json({ ok: true, fixed: updates.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Helps a manager find and undo a bulk import made from the WRONG file — in
// particular, the general Mount Lebanon pharmacist reference directory
// (MOUNT_LEBANON_REFERENCE_NAMES, the same file used for Dahiyeh
// sub-territory matching) being mistakenly imported as if it were this
// company's own client roster. Clients has no createdAt/createdBy field, so
// there is no way to know exactly which rows a given import added; instead
// this flags every CURRENT client whose name or phone matches that
// reference file, and separately flags whether it already has real activity
// (a visit, an order, a follow-up, or a manager assignment) — a client with
// any of those is far more likely a genuine pre-existing customer that just
// happens to share a name with a reference-directory entry, not an import
// artifact, so the review UI defaults those to NOT selected. Never deletes
// anything itself — see the apply route below.
app.get("/api/clients/import-review", requireManager, async (req, res) => {
  try {
    const norm = (s) => String(s || "").trim().toLowerCase();
    const normPhone = (s) => String(s || "").replace(/[^0-9]/g, "");
    const [clients, visits, orders, followUps] = await Promise.all([
      db.getAllRows("Clients"),
      db.getAllRows("Visits"),
      db.getAllRows("Orders"),
      db.getAllRows("FollowUps"),
    ]);
    const refNames = new Set(MOUNT_LEBANON_REFERENCE_NAMES.map((r) => norm(r.name)));
    const refPhones = new Set();
    for (const r of MOUNT_LEBANON_REFERENCE_NAMES) {
      if (r.phone) refPhones.add(r.phone);
      if (r.mobile) refPhones.add(r.mobile);
    }
    const visitedNames = new Set(visits.map((v) => norm(v.client)));
    const orderedNames = new Set(orders.map((o) => norm(o.clientName)));
    const followedNames = new Set(followUps.map((f) => norm(f.entityName)));

    const candidates = clients
      .filter((c) => refNames.has(norm(c.name)) || (c.phone && refPhones.has(normPhone(c.phone))))
      .map((c) => {
        const nameNorm = norm(c.name);
        const hasActivity = visitedNames.has(nameNorm) || orderedNames.has(nameNorm) || followedNames.has(nameNorm)
          || !!c.assignedRep || !!c.subTerritory || !!c.discountRate;
        return { id: c.id, name: c.name, phone: c.phone || "", area: c.area || "", type: c.type || "pharmacy", hasActivity };
      });
    res.json({ candidates, referenceTotal: MOUNT_LEBANON_REFERENCE_NAMES.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Removes exactly the client ids a manager picked in the review above.
// Rewrites the whole Clients tab in one batched write instead of one
// Sheets API call per row — deleting up to ~350 rows one at a time would
// burn straight through the Sheets read/write quota (see the 429s this app
// hit earlier from far lighter traffic).
app.post("/api/clients/bulk-remove", requireManager, async (req, res) => {
  try {
    const ids = new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String));
    if (ids.size === 0) return res.status(400).json({ error: "No ids provided." });
    const clients = await db.getAllRows("Clients");
    const kept = clients.filter((c) => !ids.has(c.id));
    const removed = clients.length - kept.length;
    await db.replaceAllRows("Clients", kept);
    res.json({ ok: true, removed });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/clients/:id", async (req, res) => {
  try {
    await db.deleteRowById("Clients", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ClientsView shows nothing until a rep searches, then needs last-visit
// (for the overdue badge) and total collected revenue for each matched
// pharmacy. Rather than N separate requests per visible row (or shipping
// the whole Visits/Orders history to the client just to derive this),
// the view sends the names it's currently showing and gets back one
// small, computed map — a single full Visits+Orders scan server-side,
// same cost as before, but the response is only as big as the search.
app.post("/api/clients/visit-stats", async (req, res) => {
  try {
    const names = Array.isArray(req.body.names) ? req.body.names.map((n) => String(n).toLowerCase().trim()) : [];
    if (names.length === 0) return res.json({ stats: {} });
    const nameSet = new Set(names);
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const [visitRows, orderRows] = await Promise.all([db.getAllRows("Visits"), db.getAllRows("Orders")]);
    const stats = {};
    names.forEach((n) => { stats[n] = { lastVisit: null, revenue: 0 }; });
    visitRows.forEach((v) => {
      if (!isTeamWide && v.repName !== req.repName) return;
      const key = String(v.client || "").toLowerCase().trim();
      if (!nameSet.has(key)) return;
      if (!stats[key].lastVisit || new Date(v.time) > new Date(stats[key].lastVisit)) stats[key].lastVisit = v.time;
    });
    orderRows.forEach((o) => {
      if (!isTeamWide && o.repName !== req.repName) return;
      const key = String(o.clientName || "").toLowerCase().trim();
      if (!nameSet.has(key)) return;
      const total = Number(o.total) || 0;
      const netTotal = o.netTotal !== "" && o.netTotal !== undefined ? Number(o.netTotal) : total;
      stats[key].revenue += netTotal;
    });
    res.json({ stats });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/doctors", async (req, res) => {
  try {
    const { name, hospital, area, phone, specialty, tier, registrationNumber, address, coordsLat, coordsLng, assignedRep } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    const coords = coordsLat && coordsLng ? { lat: coordsLat, lng: coordsLng } : await geocodeAddress(address);
    // Mirrors Clients' resolvedAssignedRep — a rep adding a doctor claims it
    // for themselves by default; a manager can leave it unassigned or set it
    // explicitly.
    const resolvedAssignedRep = req.repName ? req.repName : (assignedRep || "");
    const doctor = {
      id: `doc${crypto.randomUUID()}`,
      name,
      hospital: hospital || "",
      area: area || "",
      phone: phone || "",
      specialty: specialty || "",
      tier: tier || "B",
      registrationNumber: registrationNumber || "",
      address: address || "",
      coordsLat: coords ? coords.lat : "",
      coordsLng: coords ? coords.lng : "",
      assignedRep: resolvedAssignedRep,
    };
    await db.appendRow("Doctors", doctor);
    res.json(doctor);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/nutritionists", async (req, res) => {
  try {
    const { name, workplace, area, phone, specialty, tier, registrationNumber, address, coordsLat, coordsLng, assignedRep, discountRate } = req.body;
    if (!name) return res.status(400).json({ error: "name is required" });
    const coords = coordsLat && coordsLng ? { lat: coordsLat, lng: coordsLng } : await geocodeAddress(address);
    const resolvedAssignedRep = req.repName ? req.repName : (assignedRep || "");
    const nutritionist = {
      id: `nut${crypto.randomUUID()}`,
      name,
      workplace: workplace || "",
      area: area || "",
      phone: phone || "",
      specialty: specialty || "",
      tier: tier || "B",
      registrationNumber: registrationNumber || "",
      address: address || "",
      coordsLat: coords ? coords.lat : "",
      coordsLng: coords ? coords.lng : "",
      assignedRep: resolvedAssignedRep,
      discountRate: discountRate || "",
    };
    await db.appendRow("Nutritionists", nutritionist);
    res.json(nutritionist);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/nutritionists/import-bulk", requireManager, async (req, res) => {
  try {
    const { toAdd } = req.body;
    const addList = Array.isArray(toAdd) ? toAdd : [];
    const existing = await db.getAllRows("Nutritionists");
    const existingNames = new Set(existing.map((n) => n.name.toLowerCase().trim()));
    const seenInRequest = new Set();

    const newNutritionists = [];
    let skipped = 0;
    addList.filter((n) => n.name).forEach((n) => {
      const key = String(n.name).toLowerCase().trim();
      if (existingNames.has(key) || seenInRequest.has(key)) { skipped++; return; }
      seenInRequest.add(key);
      newNutritionists.push({
        id: `nut${crypto.randomUUID()}`,
        name: String(n.name).trim(),
        workplace: n.workplace || "",
        area: n.area || "",
        phone: n.phone || "",
        specialty: n.specialty || "",
        tier: n.tier || "B",
        registrationNumber: n.registrationNumber || "",
        address: n.address || "",
      });
    });

    if (newNutritionists.length > 0) await db.appendRows("Nutritionists", newNutritionists);

    res.json({ ok: true, added: newNutritionists.length, skipped });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/nutritionists/:id", async (req, res) => {
  try {
    await db.deleteRowById("Nutritionists", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/doctors/import-bulk", requireManager, async (req, res) => {
  try {
    const { toAdd } = req.body;
    const addList = Array.isArray(toAdd) ? toAdd : [];

    // See the matching comment in /api/clients/import-bulk — dedup must be
    // authoritative here, not just in the browser's (possibly stale) copy.
    const existing = await db.getAllRows("Doctors");
    const existingNames = new Set(existing.map((d) => d.name.toLowerCase().trim()));
    const seenInRequest = new Set();

    const newDoctors = [];
    let skipped = 0;
    addList.filter((d) => d.name).forEach((d) => {
      const key = String(d.name).toLowerCase().trim();
      if (existingNames.has(key) || seenInRequest.has(key)) { skipped++; return; }
      seenInRequest.add(key);
      newDoctors.push({
        id: `doc${crypto.randomUUID()}`,
        name: String(d.name).trim(),
        hospital: d.hospital || "",
        area: d.area || "",
        phone: d.phone || "",
        specialty: d.specialty || "",
        tier: d.tier || "B",
        registrationNumber: d.registrationNumber || "",
        address: d.address || "",
      });
    });

    if (newDoctors.length > 0) await db.appendRows("Doctors", newDoctors);

    res.json({ ok: true, added: newDoctors.length, skipped });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/doctors/:id", async (req, res) => {
  try {
    await db.deleteRowById("Doctors", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Same idea as /api/clients/visit-stats: DoctorsView/NutritionistsView both
// need last-visit and the "give next visit" sample badge per row currently
// on screen, in one scan instead of one request per row. Entity-name-generic
// already (keys purely off whatever names are passed in), so one handler is
// registered under both /api/doctors/visit-stats and
// /api/nutritionists/visit-stats rather than duplicating it.
async function handleEntityVisitStats(req, res) {
  try {
    const names = Array.isArray(req.body.names) ? req.body.names.map((n) => String(n).toLowerCase().trim()) : [];
    if (names.length === 0) return res.json({ stats: {} });
    const nameSet = new Set(names);
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    const [visitRows, sampleRows] = await Promise.all([db.getAllRows("Visits"), db.getAllRows("Samples")]);
    const stats = {};
    names.forEach((n) => { stats[n] = { lastVisit: null, pendingSamples: [] }; });
    visitRows.forEach((v) => {
      if (!isTeamWide && v.repName !== req.repName) return;
      const key = String(v.client || "").toLowerCase().trim();
      if (!nameSet.has(key)) return;
      if (!stats[key].lastVisit || new Date(v.time) > new Date(stats[key].lastVisit)) stats[key].lastVisit = v.time;
    });
    const latestByDoctorProduct = new Map();
    sampleRows.forEach((s) => {
      if (!isTeamWide && s.repName !== req.repName) return;
      const key = String(s.doctorName || "").toLowerCase().trim();
      if (!nameSet.has(key)) return;
      const mapKey = `${key}::${s.productId}`;
      const existing = latestByDoctorProduct.get(mapKey);
      if (!existing || new Date(s.date) > new Date(existing.date)) latestByDoctorProduct.set(mapKey, s);
    });
    latestByDoctorProduct.forEach((s) => {
      if (s.status !== "next_visit") return;
      const key = String(s.doctorName || "").toLowerCase().trim();
      stats[key].pendingSamples.push({ productName: s.productName });
    });
    res.json({ stats });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
}
app.post("/api/doctors/visit-stats", handleEntityVisitStats);
app.post("/api/nutritionists/visit-stats", handleEntityVisitStats);

// ---------- Doctor Memory / Timeline (doctor-visit redesign) ----------
// Builds the "Last Conversation" card shown before a visit starts. Falls
// back to nulls/blanks for a doctor with no visits, or whose only visits
// predate the structured fields — the client renders those as "Legacy
// note"/"No previous visits yet" rather than inventing anything.
function buildLastVisitCard(v, nextFollowUp) {
  if (!v) return null;
  return {
    date: v.time,
    lastProductDiscussed: v.mentionedItems[0]?.name || null,
    reaction: v.reaction || "",
    insight: v.doctorInsight || v.keyLearning || "",
    commitment: v.commitment || "",
    nextAction: v.nextAction || "",
    nextFollowUpDate: nextFollowUp?.dueDate || null,
  };
}

// Aggregates a doctor's "memory" purely from structured visit/follow-up/
// competitor-sighting history — never persisted, always recomputed, so
// there's nothing for a rep to manually keep in sync.
function buildDoctorMemory(visits, sightings, nextFollowUp) {
  const interestMap = new Map(); // product name -> most recent mention time
  visits.forEach((v) => v.mentionedItems.forEach((it) => {
    if (!it?.name) return;
    if (!interestMap.has(it.name) || new Date(v.time) > new Date(interestMap.get(it.name))) interestMap.set(it.name, v.time);
  }));
  const interests = [...interestMap.entries()].sort((a, b) => new Date(b[1]) - new Date(a[1])).map(([name]) => name);

  const needMap = new Map();
  visits.forEach((v) => v.doctorNeeds.forEach((n) => {
    if (!needMap.has(n) || new Date(v.time) > new Date(needMap.get(n))) needMap.set(n, v.time);
  }));
  const needs = [...needMap.entries()].sort((a, b) => new Date(b[1]) - new Date(a[1])).map(([n]) => n);

  // Two separate vocabularies kept as separately-labeled entries rather than
  // merged into one code: the legacy free-text-derived objectionTag, and the
  // new structured `concern` (only meaningful when reaction === "concerned").
  const objections = [];
  visits.forEach((v) => {
    if (v.objectionTag) objections.push({ label: v.objectionTag, date: v.time, source: "notes" });
    if (v.reaction === "concerned" && v.concern) objections.push({ label: v.concern, date: v.time, source: "structured" });
  });
  objections.sort((a, b) => new Date(b.date) - new Date(a.date));

  const compMap = new Map();
  sightings.forEach((s) => {
    if (!s.competitorName) return;
    const existing = compMap.get(s.competitorName);
    if (!existing || new Date(s.date) > new Date(existing.date)) compMap.set(s.competitorName, s);
  });
  const competitors = [...compMap.values()].sort((a, b) => new Date(b.date) - new Date(a.date));

  const insightTexts = [];
  visits.forEach((v) => { if (v.doctorInsight) insightTexts.push({ text: v.doctorInsight, date: v.time }); });
  visits.forEach((v) => { if (v.keyLearning && v.keyLearning !== v.doctorInsight) insightTexts.push({ text: v.keyLearning, date: v.time }); });
  const insights = insightTexts
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .filter((v, i, arr) => arr.findIndex((x) => x.text === v.text) === i)
    .slice(0, 5);

  // Prefer the rep's own free-text SMARTI goal on the active follow-up
  // (richer, rep-authored); fall back to the last visit's categorical
  // pre-call objective if no SMARTI text was ever set.
  const currentObjective = (nextFollowUp?.smartiObjective || "").trim()
    || (visits[0]?.objective ? TODAYS_OBJECTIVE_LABELS[visits[0].objective] || "" : "");

  return {
    interests, needs, objections, competitors, insights, currentObjective,
    nextFollowUp: nextFollowUp ? { dueDate: nextFollowUp.dueDate, status: nextFollowUp.status, smartiObjective: nextFollowUp.smartiObjective || "" } : null,
  };
}

// One combined read for the Pre-Call brief + full Timeline — same "one
// request, aggregate in memory" shape as /api/recall/categories and
// /api/doctors/visit-stats above, rather than one Sheets call per section.
// Shared by /api/doctors/:name/profile and /api/clients/:name/profile
// (Manager Performance Management redesign, Section 17/18 — "every doctor/
// pharmacy must have a permanent chronological history") so pharmacies get
// the same structured Timeline/Legacy-note rendering doctors already have,
// without a second parallel aggregation implementation. The doctor-only
// structured fields simply stay blank on pharmacy visits, which the
// existing client-side Legacy-note rule already renders correctly.
//
// `repName` scopes the whole profile to one rep's own history with this
// account — pass it for a plain-rep caller so their pre-call brief and
// timeline only ever show visits/notes/objections/competitor sightings they
// personally logged, never another rep's; pass null/undefined for a
// manager/supervisor to see the full team's combined history, same
// isTeamWide convention used everywhere else in this file.
async function buildEntityProfile(entityRow, entityType, name, repName) {
  const [visitRows, followUpRows, sightingRows] = await Promise.all([
    db.getAllRows("Visits"), db.getAllRows("FollowUps"), db.getAllRows("CompetitorSightings"),
  ]);
  const visits = visitRows
    .map(parseVisit)
    .filter((v) => v.client.toLowerCase().trim() === name && (!repName || v.repName === repName))
    .sort((a, b) => new Date(b.time) - new Date(a.time))
    .slice(0, 30);
  const sightings = sightingRows
    .filter((s) => String(s.client || "").toLowerCase().trim() === name && (!repName || s.repName === repName))
    .sort((a, b) => new Date(b.date) - new Date(a.date));
  const nextFollowUp = followUpRows
    .filter((f) => String(f.entityName || "").toLowerCase().trim() === name && f.entityType === entityType
      && (f.status === "pending" || f.status === "reminded") && (!repName || f.repName === repName))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || null;

  return {
    entity: { id: entityRow.id, name: entityRow.name, tier: entityRow.tier || "", entityType },
    doctor: { id: entityRow.id, name: entityRow.name, tier: entityRow.tier || "" }, // kept for existing doctor-profile client callers
    lastVisit: buildLastVisitCard(visits[0], nextFollowUp),
    memory: buildDoctorMemory(visits, sightings, nextFollowUp),
    timeline: visits,
  };
}

app.get("/api/doctors/:name/profile", async (req, res) => {
  try {
    const name = String(req.params.name || "").toLowerCase().trim();
    if (!name) return res.status(400).json({ error: "Doctor name is required." });
    const doctors = await db.getAllRows("Doctors");
    const doctor = doctors.find((d) => d.name.toLowerCase().trim() === name);
    if (!doctor) return res.status(404).json({ error: "Doctor not found." });
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    res.json(await buildEntityProfile(doctor, "doctor", name, isTeamWide ? null : req.repName));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/nutritionists/:name/profile", async (req, res) => {
  try {
    const name = String(req.params.name || "").toLowerCase().trim();
    if (!name) return res.status(400).json({ error: "Nutritionist/dietitian name is required." });
    const nutritionists = await db.getAllRows("Nutritionists");
    const nutritionist = nutritionists.find((n) => n.name.toLowerCase().trim() === name);
    if (!nutritionist) return res.status(404).json({ error: "Nutritionist/dietitian not found." });
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    res.json(await buildEntityProfile(nutritionist, "nutritionist", name, isTeamWide ? null : req.repName));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Pharmacy/supplement-store equivalent — gives ClientsView's History toggle
// the same rich Timeline that DoctorsView already has, instead of the older
// raw 5-visit list.
app.get("/api/clients/:name/profile", async (req, res) => {
  try {
    const name = String(req.params.name || "").toLowerCase().trim();
    if (!name) return res.status(400).json({ error: "Client name is required." });
    const clients = await db.getAllRows("Clients");
    const client = clients.find((c) => c.name.toLowerCase().trim() === name);
    if (!client) return res.status(404).json({ error: "Client not found." });
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    res.json(await buildEntityProfile(client, client.type === "supplement_store" ? "supplement_store" : "pharmacy", name, isTeamWide ? null : req.repName));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Per-entity visit cadence — total visits, when last, and the average gap
// between visits — the numbers behind "am I visiting this pharmacy/doctor
// too often or not enough." Deliberately hands back raw numbers rather than
// an "overdue" verdict: Pharmacies/Doctors already compute that client-side
// from TIER_CADENCE (helpers.js), so this stays the one source of truth
// rather than a second, possibly-drifting copy of that logic.
//
// Scope: manager/supervisor gets every entity across the whole team; a
// plain rep gets only their own — anything they've personally logged a
// visit to, plus any pharmacy assigned to them (even one they haven't
// visited yet, since "never visited" is exactly the kind of gap this is
// for). Doctors have no assignedRep field, so a rep's doctor list here is
// visit-history-only.
app.get("/api/visit-cadence", async (req, res) => {
  try {
    const isTeamWide = req.role === "manager" || req.isSupervisor;
    if (!isTeamWide && !req.repName) return res.status(403).json({ error: "Reps only." });

    const [visitRows, followUpRows, clients, doctors] = await Promise.all([
      db.getAllRows("Visits"),
      db.getAllRows("FollowUps"),
      db.getAllRows("Clients"),
      db.getAllRows("Doctors"),
    ]);

    const visitsByEntity = new Map(); // key -> { name, times: [] }
    visitRows.forEach((v) => {
      if (!isTeamWide && v.repName !== req.repName) return;
      const key = String(v.client || "").toLowerCase().trim();
      if (!key) return;
      if (!visitsByEntity.has(key)) visitsByEntity.set(key, { name: v.client, times: [] });
      visitsByEntity.get(key).times.push(v.time);
    });

    // Latest "stopped" event per entity, only counted if nothing has been
    // visited since — a later visit means the rep resumed, so it reads as
    // active again rather than stuck showing a stale stop reason forever.
    const stopByEntity = new Map();
    followUpRows.filter((f) => f.status === "stopped").forEach((f) => {
      const key = String(f.entityName || "").toLowerCase().trim();
      const existing = stopByEntity.get(key);
      if (!existing || new Date(f.createdAt) > new Date(existing.createdAt)) stopByEntity.set(key, f);
    });

    const entities = new Map(); // key -> { name, type, assignedRep, tier }
    visitsByEntity.forEach((v, key) => {
      const client = clients.find((c) => c.name.toLowerCase().trim() === key);
      const doctor = !client && doctors.find((d) => d.name.toLowerCase().trim() === key);
      entities.set(key, {
        name: v.name,
        type: client ? "pharmacy" : doctor ? "doctor" : "pharmacy",
        assignedRep: client?.assignedRep || "",
        tier: client?.tier || doctor?.tier || "",
      });
    });
    clients.forEach((c) => {
      if (!isTeamWide && c.assignedRep !== req.repName) return;
      const key = c.name.toLowerCase().trim();
      if (!entities.has(key)) entities.set(key, { name: c.name, type: "pharmacy", assignedRep: c.assignedRep || "", tier: c.tier || "" });
    });
    if (isTeamWide) {
      doctors.forEach((d) => {
        const key = d.name.toLowerCase().trim();
        if (!entities.has(key)) entities.set(key, { name: d.name, type: "doctor", assignedRep: "", tier: d.tier || "" });
      });
    }

    const cadence = [...entities.entries()].map(([key, info]) => {
      const times = (visitsByEntity.get(key)?.times || []).slice().sort((a, b) => new Date(a) - new Date(b));
      const totalVisits = times.length;
      const firstVisit = totalVisits ? times[0] : null;
      const lastVisit = totalVisits ? times[times.length - 1] : null;
      let avgDaysBetweenVisits = null;
      if (totalVisits >= 2) {
        const spanDays = (new Date(lastVisit) - new Date(firstVisit)) / 86400000;
        avgDaysBetweenVisits = Math.round((spanDays / (totalVisits - 1)) * 10) / 10;
      }
      const stop = stopByEntity.get(key);
      const stopped = !!stop && (!lastVisit || new Date(stop.createdAt) > new Date(lastVisit));
      return {
        entityName: info.name,
        entityType: info.type,
        tier: info.tier,
        assignedRep: info.assignedRep,
        totalVisits,
        firstVisit,
        lastVisit,
        avgDaysBetweenVisits,
        stopped,
        stopReason: stopped ? (stop.stopReason || "") : "",
        stopDate: stopped ? stop.createdAt : "",
      };
    });

    res.json({ cadence });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Medical Promotion Activity (read-only aggregate dashboard) ----
// Answers "which Alfa/Mason products are being promoted to doctors, and
// where" purely from data the Check-In flow already writes (Visits.
// itemsMentioned + Doctors.area) — no new fields, no new write path, and
// the existing check-in flow is completely untouched by this. This is a
// READ-ONLY reporting layer: it never mutates Visits/Doctors/FollowUps/
// anything else. All the actual aggregation (including every privacy
// guarantee — no doctor/rep names, no notes/addresses, no individual
// timestamps, and small-group suppression) lives in medicalPromotion.js,
// split out specifically so it can be unit-tested directly with plain
// Node against synthetic data (see medicalPromotion.test.js) — this route
// is just "fetch the raw rows, hand them to that function."
app.get("/api/medical-promotion-summary", requireTabAccess("medicalPromotion"), async (req, res) => {
  try {
    const [visitRows, doctors, clients, nutritionists, productCatalog] = await Promise.all([
      db.getAllRows("Visits"), db.getAllRows("Doctors"), db.getAllRows("Clients"),
      db.getAllRows("Nutritionists"), db.getAllRows("ProductCatalog"),
    ]);
    const result = buildMedicalPromotionSummary({
      visitRows, doctors, clients, nutritionists, productCatalog,
      from: req.query.from ? String(req.query.from) : "",
      to: req.query.to ? String(req.query.to) : "",
      brandFilter: req.query.brand ? String(req.query.brand) : "",
      productFilter: req.query.product ? String(req.query.product) : "",
      locationFilter: req.query.location ? String(req.query.location) : "",
    });
    res.json({ ...result, minDoctorsForDisclosure: MIN_DOCTORS_FOR_DISCLOSURE });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/outreach-log", async (req, res) => {
  try {
    const { name, date, templateIndex } = req.body;
    const entry = {
      id: `o${crypto.randomUUID()}`,
      name: name || "Unnamed",
      date: date || todayBeirutStr(),
      templateIndex: templateIndex ?? 0,
    };
    await db.appendRow("OutreachLog", entry);
    res.json(entry);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// requireManager: every caller (client/src/App.jsx's updateSettingsField) is
// manager-only UI already, and this route can write tabVisibility — a rep
// hitting it directly without this guard could grant themselves access to
// any tab, so the gap is worth closing now that this route controls that.
app.patch("/api/settings", requireManager, async (req, res) => {
  try {
    const patch = { ...req.body };
    if (patch.templates) patch.templates = JSON.stringify(patch.templates);
    if (patch.tabVisibility) patch.tabVisibility = JSON.stringify(patch.tabVisibility);
    await db.setSettings(patch);
    const raw = await db.getSettings();
    res.json(parseSettings(raw));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Stock Movement (manager-editable monthly sales history) ----------
// Feeds avgMonthlyMovementFor (see above) — turnover%, slow-mover, and
// at-risk all read from this once a product has any rows here, in
// preference to the cruder 90-day sold90 estimate. Only the current
// settings.stockMovementActiveYear is ever writable; every earlier year is
// permanently locked the moment the manager advances it (see
// "Lock <year>" in Settings — just a PATCH /api/settings
// stockMovementActiveYear bump, no separate endpoint needed) — enforced
// here, not just hidden in the UI, so a locked year's history can't be
// quietly rewritten after the fact.
app.get("/api/stock-movement", requireManager, async (req, res) => {
  try {
    const rows = await db.getAllRows("StockMovement");
    const year = req.query.year ? Number(req.query.year) : null;
    const filtered = year ? rows.filter((r) => Number(r.year) === year) : rows;
    res.json({
      rows: filtered.map((r) => ({ id: r.id, productName: r.productName, year: Number(r.year), month: Number(r.month), qty: Number(r.qty) || 0 })),
    });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Upserts a batch of month/qty entries for one product in one call — a
// manager typically fills in several months at once for a product, and
// this must never leave the sheet half-updated if the request covers, say,
// Jan through Jun. A qty of 0 (or blank) DELETES that month's row instead
// of writing a 0 — a month with no real sales figure yet should count as
// "not reported" for avgMonthlyMovementFor's averaging, not as a reported
// zero that would drag the average down.
app.post("/api/stock-movement", requireManager, async (req, res) => {
  try {
    const { productName, year, entries } = req.body;
    const name = String(productName || "").trim();
    const yearNum = Number(year);
    if (!name || !Number.isInteger(yearNum) || !Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: "productName, year, and at least one month entry are required." });
    }
    const settings = parseSettings(await db.getSettings());
    if (yearNum !== settings.stockMovementActiveYear) {
      return res.status(403).json({ error: `${yearNum} is locked — only ${settings.stockMovementActiveYear} can be edited.` });
    }

    const existing = await db.getAllRows("StockMovement");
    const toAppend = [];
    for (const entry of entries) {
      const month = Number(entry.month);
      if (!Number.isInteger(month) || month < 1 || month > 12) continue;
      const qty = Number(entry.qty) || 0;
      const match = existing.find((r) =>
        String(r.productName || "").trim().toLowerCase() === name.toLowerCase() &&
        Number(r.year) === yearNum && Number(r.month) === month);
      if (qty <= 0) {
        if (match) await db.deleteRowById("StockMovement", match.id);
        continue;
      }
      if (match) {
        await db.updateRowById("StockMovement", match.id, { qty });
      } else {
        toAppend.push({ id: `sm${crypto.randomUUID()}`, productName: name, year: yearNum, month, qty });
      }
    }
    if (toAppend.length) await db.appendRows("StockMovement", toAppend);

    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Recall (medical rep training/knowledge-reference module) ----------
// Structure only — no clinical content ships here. Recall sits on top of
// ProductCatalog (the master product list); it never duplicates it or
// touches Products/Stock. See server/sheetsDb.js for the new tabs' schemas.

// Fixed, stable slug ids — not auto-incrementing row numbers — so a category
// can be referenced safely from RepCategoryAssignments/RecallIngredients
// even if rows get reordered in the sheet.
const RECALL_CATEGORIES_SEED = [
  { id: "b-vitamins-b12", name: "B Vitamins / B12" },
  { id: "vitamin-d", name: "Vitamin D" },
  { id: "vitamin-c", name: "Vitamin C" },
  { id: "magnesium", name: "Magnesium" },
  { id: "calcium", name: "Calcium" },
  { id: "iron", name: "Iron" },
  { id: "zinc", name: "Zinc" },
  { id: "omega-3", name: "Omega-3" },
  { id: "coq10", name: "CoQ10" },
  { id: "multivitamins", name: "Multivitamins" },
  { id: "probiotics", name: "Probiotics" },
  { id: "collagen", name: "Collagen" },
  { id: "hair-skin-nails", name: "Hair / Skin / Nails" },
  { id: "joint-bone-mobility", name: "Joint / Bone / Mobility" },
  { id: "immune-support", name: "Immune Support" },
  { id: "womens-health", name: "Women's Health" },
  { id: "mens-health", name: "Men's Health" },
  { id: "heart-cardiovascular", name: "Heart / Cardiovascular" },
  { id: "digestive-gut-health", name: "Digestive / Gut Health" },
  { id: "liver-detox-metabolic", name: "Liver / Detox / Metabolic" },
  { id: "weight-management", name: "Weight Management" },
  { id: "sports-nutrition-performance", name: "Sports Nutrition & Performance" },
  { id: "sleep-stress-mood", name: "Sleep / Stress / Mood" },
  { id: "eye-health-vision", name: "Eye Health & Vision" },
  { id: "brain-cognitive-health-memory", name: "Brain / Cognitive Health & Memory" },
  { id: "respiratory-allergy-seasonal-support", name: "Respiratory / Allergy / Seasonal Support" },
  { id: "nac", name: "NAC" },
  { id: "nad", name: "NAD" },
  { id: "ashwagandha", name: "Ashwagandha" },
];

// Idempotent — checks before inserting, per the "no duplicates" rule. Runs
// on first request rather than at deploy time, since this dev environment
// has no credentials to write to the real production Sheet directly; this
// makes the real deploy self-seed the first time anyone opens Recall.
let recallCategoriesSeedChecked = false;
// Cold-start/Render-restart races: several independent incoming requests
// can each call the SAME ensure*Seeded()-style function before its first
// run has finished and set its own "already done" flag -- a real risk here
// specifically because a Google Sheets 429 retry can make that first run
// take many seconds, widening the race window. Without this, concurrent
// callers each re-run the full migration -- duplicate Sheets reads AND
// duplicate appendRows -- which only makes an already-rate-limited cold
// start worse (confirmed in production: a burst of "Google API
// rate-limited, retrying..." lines right after every deploy/wake-up).
// Wrapping every one of these functions so concurrent callers share a
// single in-flight promise fixes that at the source, independent of (and in
// addition to) the read/write queue's own throttling below.
function singleFlight(fn) {
  let pending = null;
  return function (...args) {
    if (!pending) pending = fn.apply(this, args).catch((e) => { pending = null; throw e; });
    return pending;
  };
}

const ensureRecallCategoriesSeeded = singleFlight(async function ensureRecallCategoriesSeeded() {
  if (recallCategoriesSeedChecked) return;
  const existing = await db.getAllRows("RecallCategories");
  const existingIds = new Set(existing.map((c) => c.id));
  const missing = RECALL_CATEGORIES_SEED.filter((c) => !existingIds.has(c.id));
  if (missing.length) {
    await db.appendRows("RecallCategories", missing.map((c, i) => ({
      id: c.id, name: c.name, description: "", displayOrder: existing.length + i + 1, active: "true",
    })));
  }
  recallCategoriesSeedChecked = true;
});

// Taxonomy values only — how a product is administered, not clinical
// content. Deliberately NOT auto-assigned to any existing product: a
// product's dosage form must eventually trace to a label/manufacturer/
// retailer source, so until that's entered explicitly it stays NOT
// VERIFIED rather than guessed from the product name.
const RECALL_DOSAGE_FORMS_SEED = [
  "Tablet", "Capsule", "Softgel", "Chewable", "Gummy", "Lozenge", "Quick-Dissolve", "Sublingual",
  "Effervescent", "Powder", "Sachet", "Liquid", "Syrup", "Drop", "Spray", "Oral Solution", "Injection",
  "Intramuscular", "Intravenous", "Topical", "Cream", "Gel", "Patch",
].map((name) => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, ""), name }));

let recallDosageFormsSeedChecked = false;
const ensureRecallDosageFormsSeeded = singleFlight(async function ensureRecallDosageFormsSeeded() {
  if (recallDosageFormsSeedChecked) return;
  const existing = await db.getAllRows("RecallDosageForms");
  const existingIds = new Set(existing.map((f) => f.id));
  const missing = RECALL_DOSAGE_FORMS_SEED.filter((f) => !existingIds.has(f.id));
  if (missing.length) {
    // route/releaseType/administrationMethod/description are left blank —
    // only the name was given; nothing about route or release mechanism
    // should be inferred without a source.
    await db.appendRows("RecallDosageForms", missing.map((f) => ({
      id: f.id, name: f.name, route: "", releaseType: "", administrationMethod: "", description: "",
    })));
  }
  recallDosageFormsSeedChecked = true;
});

app.get("/api/recall/dosage-forms", requireTabAccess("recall"), async (req, res) => {
  try {
    await ensureRecallDosageFormsSeeded();
    const forms = await db.getAllRows("RecallDosageForms");
    res.json({ dosageForms: forms.map((f) => ({ id: f.id, name: f.name })) });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- B12 vertical slice (Recall Phase 2) ----------
// The FIRST real Recall content. Populated only with what was explicitly
// given (named sources, named rules/claims) — never with plausible-sounding
// textbook detail the user didn't state, even where such detail is common
// knowledge. Several evidence topics below are intentionally left with an
// empty `result` and evidenceLevel "NOT_VERIFIED": the user named these as
// topics to cover, but their actual content lives in source documents
// (the NIH ODS fact sheet, NICE NG239) this server cannot fetch — see the
// implementation report for the full list of what's populated vs. pending.
const B12_SOURCES_SEED = [
  {
    id: "src-nih-ods-b12", sourceType: "NIH", sourceName: "NIH Office of Dietary Supplements",
    title: "Vitamin B12 Fact Sheet for Health Professionals",
    url: "https://ods.od.nih.gov/factsheets/VitaminB12-HealthProfessional/",
    sourceQuality: "Government health authority fact sheet",
    notes: "Source URL as given; content used here is limited to what was explicitly stated in the request, not independently re-fetched.",
  },
  {
    id: "src-nice-ng239", sourceType: "Clinical guideline", sourceName: "NICE",
    title: "Vitamin B12 deficiency in over 16s (NG239)",
    url: "https://www.nice.org.uk/guidance/ng239",
    sourceQuality: "National clinical guideline",
    notes: "Named as a core source; no specific guideline recommendation from it has been transcribed here yet.",
  },
  {
    id: "src-pmid-29543316", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Oral vitamin B12 versus intramuscular vitamin B12 for vitamin B12 deficiency",
    pmid: "29543316", url: "https://pubmed.ncbi.nlm.nih.gov/29543316/",
    sourceQuality: "Cochrane systematic review",
    notes: "PMID as given by the requester. URL mechanically derived from the standard PubMed URL pattern for this PMID, not independently fetched/verified in this session.",
  },
  {
    id: "src-pmid-14616423", sourceType: "Study", sourceName: "PubMed",
    title: "Sublingual versus oral vitamin B12",
    pmid: "14616423", url: "https://pubmed.ncbi.nlm.nih.gov/14616423/",
    sourceQuality: "Not specified by requester",
    notes: "PMID as given by the requester. URL mechanically derived from the standard PubMed URL pattern for this PMID, not independently fetched/verified in this session.",
  },
  {
    id: "src-repknowledge-drug-nutrient", sourceType: "Internal reference", sourceName: "KayBee reference content",
    title: "Drug & Nutrient Depletion data (client/src/repKnowledge.js)",
    url: "", sourceQuality: "Existing in-app reference, not independently re-verified in this phase",
    notes: "Already-existing content in this app, reused rather than duplicated per the 'connect to the existing Drug-Nutrient Interaction architecture' instruction.",
  },
];

// Evidence-level assignment methodology (not specified by the requester,
// so applied here using a standard, disclosed convention rather than left
// to guesswork): Cochrane systematic review = A; guideline/fact-sheet
// synthesis and single studies of unstated design = B. Flagged in the
// implementation report for review/override.
const B12_EVIDENCE_SEED = [
  { topic: "A. What vitamin B12 is", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "Vitamin B12 (cobalamin) is a water-soluble vitamin required for red blood cell formation, neurological function, and DNA synthesis." },
  { topic: "B. Cyanocobalamin", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "Cyanocobalamin is a synthetic form of B12 commonly used in supplements and fortified foods; the body converts it into the metabolically active coenzyme forms." },
  { topic: "C. Methylcobalamin", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "Methylcobalamin is one of the two metabolically active coenzyme forms of vitamin B12." },
  { topic: "D. Hydroxocobalamin", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "Hydroxocobalamin is a form of B12 that the body converts into the metabolically active coenzyme forms." },
  { topic: "E. Adenosylcobalamin", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "Adenosylcobalamin (5-deoxyadenosylcobalamin) is one of the two metabolically active coenzyme forms of vitamin B12." },
  { topic: "F. Oral B12 absorption", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
  { topic: "G. High-dose oral B12 and passive diffusion", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    result: "High-dose oral vitamin B12 can still be absorbed through passive diffusion even when intrinsic-factor-mediated absorption is limited." },
  { topic: "H. Oral vs sublingual/quick-dissolve", sourceId: "src-nih-ods-b12", evidenceLevel: "B",
    comparator: "Oral vs. sublingual/quick-dissolve B12",
    result: "Current evidence has not established that supplemental B12 form (e.g., sublingual/quick-dissolve vs. oral) changes efficacy." },
  { topic: "H. Oral vs sublingual/quick-dissolve", sourceId: "src-pmid-14616423", evidenceLevel: "B",
    comparator: "Oral vs. sublingual B12", studyType: "Clinical study",
    result: "Cited comparative study of sublingual vs. oral B12 replacement, consistent with no established efficacy advantage for either route." },
  { topic: "I. Oral vs intramuscular B12", sourceId: "src-pmid-29543316", evidenceLevel: "A", studyType: "Systematic review",
    comparator: "Oral vs. intramuscular B12",
    result: "Cochrane systematic review comparing oral and intramuscular vitamin B12 for treating B12 deficiency. Route selection should account for clinical context (cause of deficiency, malabsorption, surgical history, severity, neurological involvement) rather than assuming the two are universally interchangeable." },
  { topic: "J. B12 deficiency", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
  { topic: "K. Causes of B12 deficiency", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
  { topic: "L. Malabsorption", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
  { topic: "M. Metformin and B12", sourceId: "src-repknowledge-drug-nutrient", evidenceLevel: "B",
    result: "Existing KayBee reference content lists Vitamin B12 among nutrients depleted by oral hypoglycemic (diabetes) medication." },
  { topic: "N. Acid-suppressing medicines and B12", sourceId: "src-repknowledge-drug-nutrient", evidenceLevel: "B",
    result: "Existing KayBee reference content: H2 antagonists deplete vitamin B12 (along with calcium, folic acid, iron, vitamin D); proton-pump inhibitors deplete vitamin B12 (along with magnesium)." },
  { topic: "O. Neurological manifestations of deficiency", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
  { topic: "P. Hematological manifestations of deficiency", sourceId: "src-nih-ods-b12", evidenceLevel: "NOT_VERIFIED", result: "" },
];

const B12_INTERACTIONS_SEED = [
  {
    drugName: "Metformin", drugClass: "Biguanide (oral hypoglycemic)", direction: "depletes",
    clinicalSignificance: "Associated with reduced vitamin B12 status with long-term use.",
    evidenceLevel: "B", sourceId: "src-repknowledge-drug-nutrient",
    pharmacistCheckpoint: "Consider B12 status with long-term metformin use.",
  },
  {
    drugName: "Proton pump inhibitors (PPIs)", drugClass: "Acid-suppressing medication", direction: "depletes",
    clinicalSignificance: "Reduced gastric acid may impair release of B12 from food/protein, lowering B12 status.",
    evidenceLevel: "B", sourceId: "src-repknowledge-drug-nutrient",
    pharmacistCheckpoint: "Consider B12 status with long-term PPI use.",
  },
  {
    drugName: "H2-receptor antagonists", drugClass: "Acid-suppressing medication", direction: "depletes",
    clinicalSignificance: "Reduced gastric acid may impair release of B12 from food/protein, lowering B12 status.",
    evidenceLevel: "B", sourceId: "src-repknowledge-drug-nutrient",
    pharmacistCheckpoint: "Consider B12 status with long-term H2-antagonist use.",
  },
];

const B12_QUIZ_SEED = [
  {
    question: "Which of the following is a metabolically active B12 form?",
    optionA: "Methylcobalamin", optionB: "Sodium ascorbate", optionC: "Calcium carbonate", optionD: "Folic acid",
    correctAnswer: "A",
    explanation: "Methylcobalamin (and adenosylcobalamin) are the metabolically active coenzyme forms of B12; cyanocobalamin and hydroxocobalamin are converted by the body into these active forms.",
    sourceIds: "src-nih-ods-b12",
  },
  {
    question: "Is methylcobalamin proven to have superior absorption compared with cyanocobalamin?",
    optionA: "Yes, always", optionB: "No — current evidence has not established a difference", optionC: "Only at high doses", optionD: "Only sublingually",
    correctAnswer: "B",
    explanation: "NIH ODS states there is no evidence that absorption rates of supplemental B12 differ by form.",
    sourceIds: "src-nih-ods-b12",
  },
  {
    question: "Is sublingual B12 proven more effective than oral B12?",
    optionA: "Yes", optionB: "No — evidence suggests no efficacy difference", optionC: "Only for deficiency", optionD: "Only quick-dissolve forms",
    correctAnswer: "B",
    explanation: "NIH ODS states evidence suggests no difference in efficacy between oral and sublingual B12.",
    sourceIds: "src-nih-ods-b12,src-pmid-14616423",
  },
  {
    question: "Why can high-dose oral B12 still be absorbed when intrinsic-factor-mediated absorption is impaired?",
    optionA: "It cannot be absorbed", optionB: "A small amount is absorbed through passive diffusion", optionC: "It converts to injectable form", optionD: "Stomach acid is not required",
    correctAnswer: "B",
    explanation: "A small amount of B12 can be absorbed through passive diffusion, independent of intrinsic factor, which is why high-dose oral B12 can still work even when intrinsic-factor-mediated absorption is limited.",
    sourceIds: "src-nih-ods-b12",
  },
];

let recallB12SeedChecked = false;
const ensureRecallB12Seeded = singleFlight(async function ensureRecallB12Seeded() {
  if (recallB12SeedChecked) return;
  const existing = await db.getAllRows("RecallIngredients");
  if (!existing.some((i) => i.id === "vitamin-b12")) {
    const sources = await db.getAllRows("RecallResearchSources");
    const existingSourceIds = new Set(sources.map((s) => s.id));
    const newSources = B12_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
    if (newSources.length) {
      await db.appendRows("RecallResearchSources", newSources.map((s) => ({
        id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "", journal: "",
        pmid: s.pmid || "", pmcid: "", doi: "", url: s.url || "", publicationYear: "", sourceDate: "",
        sourceQuality: s.sourceQuality || "", notes: s.notes || "",
      })));
    }

    await db.appendRow("RecallIngredients", {
      id: "vitamin-b12", categoryId: "b-vitamins-b12", name: "Vitamin B12", commonName: "Cobalamin", scientificName: "",
      description: "Vitamin B12 (cobalamin) is a water-soluble vitamin required for red blood cell formation, neurological function, and DNA synthesis.",
      physiologicalRole: "Cofactor for enzymes involved in red blood cell formation, neurological function, and DNA synthesis.",
      clinicalUses: "Prevention and treatment of vitamin B12 deficiency.",
      evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
      evidenceLevel: "NOT_VERIFIED",
      precautions: "", contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
      clinicalCheckpoints: [
        "Is B12 deficiency documented or suspected?",
        "What is the suspected cause?",
        "Is the patient taking metformin?",
        "Is the patient taking a PPI or H2 blocker?",
        "Is malabsorption suspected?",
        "History of bariatric/gastric surgery?",
        "Neurological symptoms?",
        "Hematological findings?",
        "Dietary risk?",
      ].join("\n"),
      repQuickTakeaway: [
        "What is B12? A water-soluble vitamin needed for red blood cells, nerve function, and DNA synthesis.",
        "Major forms: cyanocobalamin, methylcobalamin, hydroxocobalamin, adenosylcobalamin — cyanocobalamin and hydroxocobalamin are converted by the body into the two active coenzyme forms (methylcobalamin, adenosylcobalamin).",
        "Cyanocobalamin vs methylcobalamin: different forms, not a better-vs-worse comparison — no established difference in absorption by form.",
        "Oral vs sublingual: evidence suggests no efficacy difference.",
        "Oral vs injection: route depends on clinical context (cause, malabsorption, severity, neurological involvement) — not universally interchangeable, but not automatically one-size-fits-all either.",
        "Why high-dose oral B12 can work: a small amount is absorbed via passive diffusion even without intrinsic factor.",
        "Medicines linked to lower B12 status: metformin, PPIs, H2-receptor antagonists.",
        "Before discussing B12: check for documented/suspected deficiency, cause, relevant medications, malabsorption risk, and symptoms — see Clinical Checkpoints.",
      ].join("\n"),
      whatNotToClaim: [
        "Do not claim methylcobalamin is universally better than cyanocobalamin.",
        "Do not claim methylcobalamin is proven to be better absorbed.",
        "Do not claim sublingual B12 is proven superior to oral B12.",
        "Do not claim higher-dose B12 is automatically more effective.",
        "Do not claim injections are always superior.",
        "Do not claim B12 gives energy to everyone.",
        "Do not claim B12 treats neuropathy regardless of deficiency status.",
        "Do not claim B12 prevents disease in people who are not deficient.",
      ].join("\n"),
      lastReviewed: new Date().toISOString().slice(0, 10),
    });

    await db.appendRows("RecallIngredientForms", [
      { id: "b12-form-cyanocobalamin", ingredientId: "vitamin-b12", formName: "Cyanocobalamin", chemicalName: "", formType: "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "true",
        absorptionNotes: "", metabolicNotes: "Converted by the body into the metabolically active coenzyme forms.",
        clinicalEvidence: "", evidenceComparison: "No established difference in absorption vs. other supplemental B12 forms (NIH ODS).",
        documentedAdvantages: "", documentedLimitations: "", sourceIds: "src-nih-ods-b12", lastReviewed: new Date().toISOString().slice(0, 10) },
      { id: "b12-form-methylcobalamin", ingredientId: "vitamin-b12", formName: "Methylcobalamin", chemicalName: "", formType: "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "false",
        absorptionNotes: "", metabolicNotes: "One of the two metabolically active coenzyme forms.",
        clinicalEvidence: "", evidenceComparison: "No established difference in absorption vs. other supplemental B12 forms (NIH ODS).",
        documentedAdvantages: "", documentedLimitations: "", sourceIds: "src-nih-ods-b12", lastReviewed: new Date().toISOString().slice(0, 10) },
      { id: "b12-form-hydroxocobalamin", ingredientId: "vitamin-b12", formName: "Hydroxocobalamin", chemicalName: "", formType: "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "true",
        absorptionNotes: "", metabolicNotes: "Converted by the body into the metabolically active coenzyme forms.",
        clinicalEvidence: "", evidenceComparison: "No established difference in absorption vs. other supplemental B12 forms (NIH ODS).",
        documentedAdvantages: "", documentedLimitations: "", sourceIds: "src-nih-ods-b12", lastReviewed: new Date().toISOString().slice(0, 10) },
      { id: "b12-form-adenosylcobalamin", ingredientId: "vitamin-b12", formName: "Adenosylcobalamin", chemicalName: "5-Deoxyadenosylcobalamin", formType: "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "false",
        absorptionNotes: "", metabolicNotes: "One of the two metabolically active coenzyme forms.",
        clinicalEvidence: "", evidenceComparison: "No established difference in absorption vs. other supplemental B12 forms (NIH ODS).",
        documentedAdvantages: "", documentedLimitations: "", sourceIds: "src-nih-ods-b12", lastReviewed: new Date().toISOString().slice(0, 10) },
    ]);

    await db.appendRows("RecallClinicalEvidence", B12_EVIDENCE_SEED.map((e) => ({
      id: `ce-b12-${crypto.randomUUID()}`, ingredientId: "vitamin-b12", productId: "", formId: "",
      condition: e.topic, population: "", intervention: "", dose: "", route: "", duration: "",
      comparator: e.comparator || "", outcome: "", result: e.result || "", clinicalSignificance: "",
      evidenceLevel: e.evidenceLevel, studyType: e.studyType || "", sourceId: e.sourceId,
      publicationYear: "", lastReviewed: new Date().toISOString().slice(0, 10),
    })));

    await db.appendRows("RecallDrugInteractions", B12_INTERACTIONS_SEED.map((i) => ({
      id: `di-b12-${crypto.randomUUID()}`, ingredientId: "vitamin-b12", drugName: i.drugName, drugClass: i.drugClass,
      direction: i.direction, mechanism: "", clinicalSignificance: i.clinicalSignificance, timing: "",
      evidenceLevel: i.evidenceLevel, pharmacistCheckpoint: i.pharmacistCheckpoint, sourceId: i.sourceId,
      lastReviewed: new Date().toISOString().slice(0, 10),
    })));

    await db.appendRows("RecallQuizQuestions", B12_QUIZ_SEED.map((q) => ({
      id: `qz-b12-${crypto.randomUUID()}`, categoryId: "b-vitamins-b12", ingredientId: "vitamin-b12",
      question: q.question, optionA: q.optionA, optionB: q.optionB, optionC: q.optionC, optionD: q.optionD,
      correctAnswer: q.correctAnswer, explanation: q.explanation, sourceIds: q.sourceIds, active: "true",
    })));
  }
  recallB12SeedChecked = true;
});

// ---------- B12 product data layer (Recall Phase 2C) ----------
// Populates the Mason/ALFA ("our products") and Lebanese-competitor B12
// product records using ONLY the facts given in the Phase 2C request. Any
// field not explicitly given is left blank on the record and named in that
// record's own missingFields list instead — never guessed. Matching against
// an existing record happens by NAME at request time (the same idempotent,
// self-healing pattern as every other Recall seed in this file), since this
// environment has no live Sheets credentials to look up a real existing ID
// directly; see the implementation report for that disclosed limitation.
const B12_OUR_PRODUCTS_SEED = [
  {
    matchName: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    catalog: {
      name: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
      price: 34, form: "Quick-Dissolve", packSize: 100, unitsPerDay: "",
      // Structured (not free text) so the general Settings -> Product
      // Catalog ingredients editor can display/edit it like any other
      // product's ingredients, not just show a blob of text.
      ingredients: JSON.stringify([{ name: "Vitamin B12 (Cyanocobalamin)", form: "", amount: 1000, unit: "mcg" }]),
      // Corrected from an earlier 31.12 figure once confirmed: that was the
      // pre-VAT price, and 34 is the real, tax-inclusive (TTC) selling
      // price — the same basis used for every other Mason/ALFA price in
      // this file, not a second disagreeing source.
      notes: "Price confirmed as 34 (TTC, VAT-inclusive) — matches the Mason/ALFA product list import. Administration: dissolves under the tongue, as explicitly stated.",
    },
    link: {
      chemicalForm: "Cyanocobalamin", compoundAmount: 1000, activeAmount: "", unit: "mcg",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
      notes: "Administration: dissolves under the tongue, as explicitly stated (not assumed from 'Quick-Dissolve' alone).",
      missingFields: "serving size, recommended daily use, complete ingredient list, exact manufacturer source URL, exact retailer source URL, SKU",
    },
  },
  {
    matchName: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
    catalog: {
      name: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
      price: 30.50, form: "Quick-Dissolve", packSize: 30, unitsPerDay: "",
      ingredients: JSON.stringify([{ name: "Vitamin B12 (Cyanocobalamin)", form: "", amount: 5000, unit: "mcg" }]),
      notes: "Price is a previously documented Lebanese price, pending re-verification. Administration: dissolves under the tongue, as explicitly stated.",
    },
    link: {
      chemicalForm: "Cyanocobalamin", compoundAmount: 5000, activeAmount: "", unit: "mcg",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
      notes: "Administration: dissolves under the tongue, as explicitly stated (not assumed from 'Quick-Dissolve' alone).",
      missingFields: "serving size, recommended daily use, complete ingredient list, exact source URL, SKU",
    },
  },
  {
    matchName: "Mason Natural Vitamin B12 500 mcg",
    catalog: {
      name: "Mason Natural Vitamin B12 500 mcg",
      price: 30.80, form: "Tablet", packSize: 100, unitsPerDay: "",
      // Calcium's amount is not verified — left blank rather than guessed;
      // it still appears as its own named ingredient row for a manager to
      // fill in once known, instead of being buried in free text.
      ingredients: JSON.stringify([
        { name: "Vitamin B12", form: "", amount: 500, unit: "mcg" },
        { name: "Calcium", form: "", amount: "", unit: "" },
      ]),
      notes: "Price is a previously documented price, pending re-verification. Chemical form is not verified — not assumed.",
    },
    link: {
      chemicalForm: "", compoundAmount: 500, activeAmount: "", unit: "mcg",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
      notes: "Includes calcium per previously documented product identity — a distinct SKU from the plain B12-only products above.",
      missingFields: "chemical form, serving size, recommended daily use, complete ingredients, exact source URL, SKU",
    },
  },
  {
    matchName: "Mason Natural Vitamin B12 100 mcg",
    catalog: {
      name: "Mason Natural Vitamin B12 100 mcg",
      price: 20.56, form: "Tablet", packSize: 100, unitsPerDay: "",
      ingredients: JSON.stringify([{ name: "Vitamin B12", form: "", amount: 100, unit: "mcg" }]),
      notes: "Price is a previously documented price, pending re-verification. Chemical form is not verified — not assumed.",
    },
    link: {
      chemicalForm: "", compoundAmount: 100, activeAmount: "", unit: "mcg",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
      notes: "",
      missingFields: "chemical form, serving size, recommended daily use, complete ingredients, exact source URL, SKU",
    },
  },
  {
    matchName: "ALFA B-Complex Formula",
    catalog: {
      name: "ALFA B-Complex Formula",
      price: 24.20, form: "Tablet", packSize: 100, unitsPerDay: 1,
      // Named ingredients only — amounts were never given and are not
      // guessed; each stays its own row (amount blank) for a manager to
      // fill in once verified.
      ingredients: JSON.stringify([
        "Thiamine", "Riboflavin", "Niacinamide", "Vitamin B6", "Folic Acid", "Vitamin B12", "Biotin", "Pantothenate",
      ].map((name) => ({ name, form: "", amount: "", unit: "" }))),
      notes: "Price is a previously documented Lebanese price, pending re-verification.",
    },
    link: {
      // B12 amount and chemical form must NOT be inferred for this product.
      chemicalForm: "", compoundAmount: "", activeAmount: "", unit: "",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
      notes: "B-complex formula; B12 is one of several listed ingredients.",
      missingFields: "B12 amount, B12 chemical form, complete ingredient amounts, dosage/release information if not verified, exact source URL, SKU if applicable",
    },
  },
];

const B12_COMPETITOR_PRODUCTS_SEED = [
  {
    competitorName: "Suplima", productName: "CoBalance-12",
    genericName: "Cyanocobalamin", form: "Tablet", dosage: "5,000 mcg", packSize: 30,
    notes: "Recommended use: 1 tablet/day.",
    missingFields: "complete ingredients, serving size if different from daily use, exact source URL, SKU",
    retailerListings: [{ retailer: "Nicolas Care", displayedPrice: 25, currency: "USD",
      notes: "Price previously documented. This product remains included even if the retailer page previously showed it as sold out/unavailable — availability is not tracked here." }],
    compareWith: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (5,000 mcg) and same chemical form (Cyanocobalamin) as Mason's 5,000 mcg product; dosage form (tablet) is not confirmed as Quick-Dissolve for this competitor product.",
  },
  {
    competitorName: "Green Made", productName: "Cobalin",
    genericName: "Methylcobalamin", form: "Capsule", dosage: "1,000 mcg", packSize: 30,
    notes: "Recommended use: 1-3 capsules/day.",
    missingFields: "complete ingredients, serving size, exact source URLs, SKU",
    retailerListings: [
      { retailer: "Sohati Care", displayedPrice: 12.45, currency: "USD", notes: "Price previously documented." },
      { retailer: "Nicolas Care", displayedPrice: "", currency: "", notes: "Previously identified on this retailer; price and source URL not verified in this research pass." },
    ],
    compareWith: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (1,000 mcg) as Mason's 1,000 mcg product; different chemical form (Methylcobalamin vs. Cyanocobalamin) and different dosage form (capsule vs. Quick-Dissolve tablet).",
  },
  {
    competitorName: "Citrelax", productName: "B Complete",
    genericName: "Methylcobalamin", form: "Capsule", dosage: "100 mcg", packSize: 30,
    notes: "Recommended use: 1 capsule/day.",
    missingFields: "complete ingredient list, serving size, exact source URL, SKU",
    retailerListings: [{ retailer: "Skin Society", displayedPrice: 17.85, currency: "USD", notes: "Price previously documented." }],
    compareWith: "Mason Natural Vitamin B12 100 mcg",
    comparisonNotes: "Same labeled B12 amount (100 mcg) as Mason's 100 mcg product; Mason's chemical form is not verified, so a chemical-form comparison isn't possible yet.",
  },
  {
    competitorName: "Tribion", productName: "Tribion (oral syrup)",
    genericName: "Cyanocobalamin", form: "Oral Solution", dosage: "1,000 mcg", packSize: "10 mL x 10 vials",
    notes: "Recommended use: 1 vial/day. Also contains folate 600 mcg as Quatrefolic.",
    missingFields: "retailer/source not specified, exact price, complete ingredient list, exact source URL, SKU",
    retailerListings: [],
    compareWith: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (1,000 mcg) and chemical form (Cyanocobalamin) as Mason's 1,000 mcg product; different dosage form (oral liquid vial vs. Quick-Dissolve tablet). Tribion also contains folate, which Mason's B12 product is not documented to contain.",
  },
  {
    competitorName: "Advancis", productName: "Neuro+",
    genericName: "", form: "Tablet", dosage: "", packSize: 30,
    notes: "Recommended use: 1 tablet at breakfast, may increase to 2/day.",
    missingFields: "B12 amount, B12 chemical form, complete ingredients, retailer/source not specified, exact source URL, SKU",
    retailerListings: [],
    compareWith: "ALFA B-Complex Formula",
    comparisonNotes: "Both are multi-ingredient formulas; B12 amount and chemical form are not yet verified for either product.",
  },
  {
    competitorName: "Sundown", productName: "Vitamin B12 1,000 mcg",
    genericName: "", form: "", dosage: "1,000 mcg", packSize: 120,
    notes: "",
    missingFields: "chemical form, dosage form, complete ingredients, serving size, recommended daily use, retailer/source not specified, exact source URL, SKU",
    retailerListings: [],
    compareWith: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (1,000 mcg) as Mason's 1,000 mcg product; Sundown's chemical form and dosage form are not verified, so no further comparison is possible yet.",
  },
  {
    competitorName: "NOW", productName: "B-12 5,000 mcg + Folic Acid",
    genericName: "Cyanocobalamin", form: "Lozenge", dosage: "5,000 mcg", packSize: 60,
    notes: "Recommended use: 1 lozenge/day. Also contains folic acid.",
    missingFields: "complete ingredient list, exact source URL, SKU",
    retailerListings: [{ retailer: "Nicolas Care", displayedPrice: 20, currency: "USD", notes: "Price previously documented." }],
    compareWith: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (5,000 mcg) and chemical form (Cyanocobalamin) as Mason's 5,000 mcg product; different dosage form (lozenge vs. Quick-Dissolve tablet). This product also contains folic acid, which Mason's B12 product is not documented to contain.",
  },
  {
    // Manufacturer-only reference: no Lebanese retailer listing has been
    // verified for this product, so per the Phase 2C instruction, no
    // RecallRetailerListings row is created for it (see retailerListings: []).
    competitorName: "NOW", productName: "Methyl B-12 5,000 mcg",
    genericName: "Methylcobalamin", form: "Lozenge", dosage: "5,000 mcg", packSize: "",
    notes: "No Lebanese retailer listing has been verified for this product — recorded as a manufacturer product reference only, not a Lebanese market listing.",
    missingFields: "pack size, complete ingredient list, Lebanese retailer listing (not yet verified), exact source URL, SKU",
    retailerListings: [],
    compareWith: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
    comparisonNotes: "Same labeled B12 amount (5,000 mcg) as Mason's 5,000 mcg product; different chemical form (Methylcobalamin vs. Cyanocobalamin).",
  },
];

let recallB12ProductDataSeedChecked = false;
const ensureB12ProductDataSeeded = singleFlight(async function ensureB12ProductDataSeeded() {
  if (recallB12ProductDataSeedChecked) return;
  const norm = (s) => String(s || "").trim().toLowerCase();

  // ---- Our products: match-or-create in ProductCatalog, then link ----
  const catalog = await db.getAllRows("ProductCatalog");
  const productIdByName = new Map(catalog.map((p) => [norm(p.name), p.id]));
  const newCatalogRows = [];
  const ourProductIds = new Map(); // matchName -> id

  for (const item of B12_OUR_PRODUCTS_SEED) {
    const existingId = productIdByName.get(norm(item.matchName));
    if (existingId) {
      ourProductIds.set(item.matchName, existingId);
    } else {
      const id = `pc${crypto.randomUUID()}`;
      newCatalogRows.push({
        id, name: item.catalog.name, price: item.catalog.price, form: item.catalog.form,
        packSize: item.catalog.packSize, unitsPerDay: item.catalog.unitsPerDay,
        ingredients: item.catalog.ingredients, notes: item.catalog.notes,
        createdBy: "Recall B12 product seed", createdAt: new Date().toISOString(), updatedBy: "", updatedAt: "",
      });
      ourProductIds.set(item.matchName, id);
    }
  }
  if (newCatalogRows.length) await db.appendRows("ProductCatalog", newCatalogRows);

  // Search for OTHER existing ALFA products that already contain B12 — per
  // instruction, match rather than invent additional ALFA products.
  // Best-effort name/ingredient text search; excludes the B-Complex product
  // already handled above.
  const alfaBComplexId = ourProductIds.get("ALFA B-Complex Formula");
  const otherAlfaB12 = catalog.filter((p) =>
    p.id !== alfaBComplexId && /alfa/i.test(p.name || "") && /\bb-?12\b|cobalamin/i.test(p.ingredients || "")
  );

  const productLinks = await db.getAllRows("RecallProductIngredients");
  const linkedProductIds = new Set(productLinks.filter((l) => l.ingredientId === "vitamin-b12").map((l) => l.productId));
  const newLinks = [];
  for (const item of B12_OUR_PRODUCTS_SEED) {
    const productId = ourProductIds.get(item.matchName);
    if (linkedProductIds.has(productId)) continue;
    newLinks.push({
      id: `pi-b12-${crypto.randomUUID()}`, productId, ingredientId: "vitamin-b12",
      chemicalForm: item.link.chemicalForm, compoundAmount: item.link.compoundAmount, activeAmount: item.link.activeAmount,
      unit: item.link.unit, servingSize: item.link.servingSize, dailyAmount: item.link.dailyAmount,
      amountBasis: item.link.amountBasis, sourceId: item.link.sourceId, verificationStatus: item.link.verificationStatus,
      notes: item.link.notes, missingFields: item.link.missingFields,
    });
  }
  for (const p of otherAlfaB12) {
    if (linkedProductIds.has(p.id)) continue;
    newLinks.push({
      id: `pi-b12-${crypto.randomUUID()}`, productId: p.id, ingredientId: "vitamin-b12",
      chemicalForm: "", compoundAmount: "", activeAmount: "", unit: "",
      servingSize: "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "NOT_VERIFIED",
      notes: "Found via an existing-catalog search for other ALFA products containing B12; fields not independently re-verified in this phase.",
      missingFields: "B12 amount, B12 chemical form, serving size, recommended daily use, complete ingredients, exact source URL, SKU",
    });
  }
  if (newLinks.length) await db.appendRows("RecallProductIngredients", newLinks);

  // ---- Competitor products: match-or-create in CompetitorProducts ----
  const competitorProducts = await db.getAllRows("CompetitorProducts");
  const competitorIdByKey = new Map(competitorProducts.map((p) => [`${norm(p.competitorName)}|${norm(p.productName)}`, p.id]));
  const newCompetitorRows = [];
  const competitorIds = new Map(); // "brand|product" -> id

  for (const item of B12_COMPETITOR_PRODUCTS_SEED) {
    const key = `${norm(item.competitorName)}|${norm(item.productName)}`;
    const existingId = competitorIdByKey.get(key);
    if (existingId) {
      competitorIds.set(key, existingId);
    } else {
      const id = `cp${crypto.randomUUID()}`;
      const row = { id, createdAt: new Date().toISOString(), createdBy: "Recall B12 product seed", updatedBy: "", updatedAt: "" };
      for (const f of COMPETITOR_PRODUCT_FIELDS) row[f] = "";
      for (const f of COMPETITOR_PRODUCT_DETAIL_FIELDS) row[f] = "";
      row.competitorName = item.competitorName;
      row.productName = item.productName;
      row.genericName = item.genericName || "";
      row.form = item.form || "";
      row.dosage = item.dosage || "";
      row.packSize = item.packSize || "";
      // Price stays on the retailer listing, not the master product — see
      // Phase 2C rule 12 ("prices belong to retailer listings").
      row.price = "";
      row.notes = item.notes || "";
      row.researchStatus = "PARTIALLY_VERIFIED";
      row.missingFields = item.missingFields || "";
      newCompetitorRows.push(row);
      competitorIds.set(key, id);
    }
  }
  if (newCompetitorRows.length) await db.appendRows("CompetitorProducts", newCompetitorRows);

  // ---- Retailer listings: one row per (competitor product x retailer) ----
  const existingListings = await db.getAllRows("RecallRetailerListings");
  const listingKey = (competitorProductId, retailer) => `${competitorProductId}|${norm(retailer)}`;
  const existingListingKeys = new Set(existingListings.map((l) => listingKey(l.competitorProductId, l.retailer)));
  const newListings = [];
  for (const item of B12_COMPETITOR_PRODUCTS_SEED) {
    const key = `${norm(item.competitorName)}|${norm(item.productName)}`;
    const competitorProductId = competitorIds.get(key);
    for (const listing of item.retailerListings || []) {
      if (!APPROVED_RETAILERS.includes(listing.retailer)) continue;
      if (existingListingKeys.has(listingKey(competitorProductId, listing.retailer))) continue;
      newListings.push({
        id: `rl-b12-${crypto.randomUUID()}`, competitorProductId, retailer: listing.retailer,
        // No source URL was provided for any listing in this research pass —
        // left blank rather than invented; recorded as missing on the
        // competitor product's own missingFields list instead.
        sourceUrl: "", displayedPrice: listing.displayedPrice === "" ? "" : listing.displayedPrice,
        currency: listing.currency || "", researchDate: "", notes: listing.notes || "",
        createdBy: "Recall B12 product seed", createdAt: new Date().toISOString(),
      });
    }
  }
  if (newListings.length) await db.appendRows("RecallRetailerListings", newListings);

  // ---- Comparison relationships (existing architecture — no ranking) ----
  const existingRels = await db.getAllRows("RecallCompetitorRelationships");
  const relKey = (a, b) => `${a}|${b}`;
  const existingRelKeys = new Set(existingRels.map((r) => relKey(r.ourProductId, r.competitorProductId)));
  const newRels = [];
  for (const item of B12_COMPETITOR_PRODUCTS_SEED) {
    const key = `${norm(item.competitorName)}|${norm(item.productName)}`;
    const competitorProductId = competitorIds.get(key);
    const ourProductId = ourProductIds.get(item.compareWith);
    if (!ourProductId || !competitorProductId) continue;
    if (existingRelKeys.has(relKey(ourProductId, competitorProductId))) continue;
    newRels.push({
      id: `cr-b12-${crypto.randomUUID()}`, ourProductId, competitorProductId,
      comparisonType: "dose-and-form-comparison", notes: item.comparisonNotes || "",
      sourceIds: "", createdAt: new Date().toISOString(),
    });
  }
  if (newRels.length) await db.appendRows("RecallCompetitorRelationships", newRels);

  recallB12ProductDataSeedChecked = true;
});

// ---------- Recall: competitor master data (categories beyond B12) ----------
// Transcribed verbatim from a user-provided Lebanese-market research file
// (73 source rows across ~27 categories). Every NOT VERIFIED / blank field
// from that source stays blank here — never guessed. Two rows needed
// special handling: an exact duplicate (Webber Naturals Calma-D, listed
// under both "Vitamin D" and "Vitamin D / calcium / magnesium") was merged
// into one product record, and one row (Green Made Cobalin 1000 mcg)
// already existed from the earlier B12 seed, so it only appears in
// enrichments (filling in its retailer listing's missing sourceUrl), not
// as a new product. judgmentCalls records every non-mechanical call made
// while transcribing (brand/product-name splits, price ranges, a couple of
// retailer/URL mismatches in the source itself) for review.
//
// IMPORTANT — linking: a competitor product only shows up under a Recall
// category's own "Competitors" table once linked (RecallCompetitorRelationships)
// against one of that category's OWN products. Only b-vitamins-b12 has
// our-products (Mason/ALFA) loaded so far, so only this seed's
// b-vitamins-b12 items are auto-linked below. Every other category's
// competitor products are created and fully populated (visible/editable
// under the Competitors tab) but stay unlinked until Mason/ALFA data exists
// for that category — then linking is a one-click action via the existing
// "Link to Recall category" / "Add existing competitor" UI.
const COMPETITOR_MASTER_SEED = {
  newProducts: [
    // --- B-complex / B vitamins -> b-vitamins-b12 ---
    {
      categoryId: "b-vitamins-b12",
      competitorName: "HealthAid",
      productName: "Vitamin B Complex",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/energy-supplements",
      retailer: "Nicolas Care",
      displayedPrice: 24.42,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "PiLeJe",
      productName: "Neurobiane",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 18.83,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "Health Aid",
      productName: "Neuroforte Multivitamin",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 28.86,
    },

    // --- B12 -> b-vitamins-b12 ---
    // (Green Made Cobalin 1000 mcg / Sohati Care omitted here - see enrichments)
    {
      categoryId: "b-vitamins-b12",
      competitorName: "Green Made",
      productName: "Cobalin SL 5000 mcg",
      genericName: "Methylcobalamin",
      form: "",
      dosage: "5,000 mcg",
      packSize: "",
      notes:
        "Recommended use: 1 tablet/week. Pack size conflict: source page shows '10 capsules/tablets' (wording conflict) - left unrecorded, see raw text here.",
      sourceUrl: "https://sohaticare.com/products/cobalin-sl",
      retailer: "Sohati Care",
      displayedPrice: 16.85,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "NOW",
      productName: "B12 1000 mcg Lozenges",
      genericName: "",
      form: "Lozenge",
      dosage: "1,000 mcg",
      packSize: "",
      notes: "Recommended use: Not verified from current source. Pack size: Not verified.",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 13,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "NOW",
      productName: "B12 5000 mcg Lozenges",
      genericName: "",
      form: "Lozenge",
      dosage: "5,000 mcg",
      packSize: "",
      notes:
        "Recommended use: Not verified from current source. Pack size: Not verified. Possible overlap with existing NOW 5,000 mcg B12 entries (NOW B-12 5,000 mcg + Folic Acid Lozenge, or NOW Methyl B-12 5,000 mcg Lozenge), but NOT confirmed the same SKU - this source only says 'Vitamin B12 5,000 mcg' with no mention of folic acid or methyl-/cyano- form, so kept as its own separate entry.",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 19,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "Medvial",
      productName: "Cobast",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 19,
    },
    {
      categoryId: "b-vitamins-b12",
      competitorName: "Dietaroma",
      productName: "Mix B12",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vendors?q=dietaroma",
      retailer: "Nicolas Care",
      displayedPrice: 15,
    },

    // --- Multivitamin -> multivitamins ---
    {
      categoryId: "multivitamins",
      competitorName: "ESI",
      productName: "Multicomplex Senior 30 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes:
        "Recommended use: Daily dose shown on product page. Broad multivitamin/mineral; detailed daily nutrient profile previously captured but not itemized here. Retailer/URL mismatch: source table lists retailer as 'Nicolas Care', but the source URL is mazenonline.com - retailer recorded as 'Mazen Online' to match the URL, per explicit instruction for this row.",
      sourceUrl: "https://mazenonline.com/collections/esi/products/multicomplex-senior-1",
      retailer: "Mazen Online",
      displayedPrice: 16,
    },
    {
      categoryId: "multivitamins",
      competitorName: "Advancis",
      productName: "Essential Vitamins 30 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/multivitamin",
      retailer: "Nicolas Care",
      displayedPrice: 20.33,
    },
    {
      categoryId: "multivitamins",
      competitorName: "Vitabiotics",
      productName: "Wellwoman",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Women's multivitamin/mineral. Serving/dosage and pack size not fully captured from source.",
      sourceUrl: "https://nicolas-care.com/collections/multivitamin",
      retailer: "Nicolas Care",
      displayedPrice: 21.64,
    },
    {
      categoryId: "multivitamins",
      competitorName: "Webber Naturals",
      productName: "MultiSure Men 60 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "Men's multivitamin/mineral. Recommended use not fully captured.",
      sourceUrl: "https://nicolas-care.com/collections/multivitamin",
      retailer: "Nicolas Care",
      displayedPrice: 28,
    },
    {
      categoryId: "multivitamins",
      competitorName: "Valuemed",
      productName: "Centramin Multivitamin 30 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes: "Adult multivitamin/mineral. Recommended use not fully captured.",
      sourceUrl: "https://nicolas-care.com/collections/multivitamin",
      retailer: "Nicolas Care",
      displayedPrice: 10,
    },
    {
      categoryId: "multivitamins",
      competitorName: "Green Made",
      productName: "MaxiVit 15 caps",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 15,
      notes: "",
      sourceUrl: "https://sohaticare.com/products/maxivit-15-caps",
      retailer: "Sohati Care",
      displayedPrice: 9.45,
    },
    {
      categoryId: "multivitamins",
      competitorName: "PiLeJe",
      productName: "Multibiane 30 capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://sohaticare.com/products/pileje-multibiane",
      retailer: "Sohati Care",
      displayedPrice: 11.75,
    },

    // --- Folic acid / prenatal & conception -> womens-health ---
    {
      categoryId: "womens-health",
      competitorName: "Pregnacare",
      productName: "30 Tabs",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes:
        "Recommended use: Not fully captured. Contains 19 vitamins/minerals; folic acid 400 mcg; vitamin D 10 mcg.",
      sourceUrl: "https://sohaticare.com/products/pregnacare",
      retailer: "Sohati Care",
      displayedPrice: 20,
    },
    {
      categoryId: "womens-health",
      competitorName: "Pregnacare",
      productName: "Conception",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://sohaticare.com/products/pregnacare-conception",
      retailer: "Sohati Care",
      displayedPrice: "",
    },

    // --- Folic acid / iron -> iron ---
    {
      categoryId: "iron",
      competitorName: "Webber Naturals",
      productName: "Acifer Complex iron & folic acid 60 Cap",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://mazenonline.com/en-iraq/collections/supplements-1",
      retailer: "Mazen Online",
      displayedPrice: 19,
    },

    // --- Folic acid (no qualifier) -> b-vitamins-b12 ---
    {
      categoryId: "b-vitamins-b12",
      competitorName: "Folate",
      productName: "Folic Acid 800 mcg - 100 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "800 mcg",
      packSize: 100,
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },

    // --- Vitamin D -> vitamin-d ---
    {
      categoryId: "vitamin-d",
      competitorName: "Nutrilabs",
      productName: "NuD3 10000 IU 30 capsules",
      genericName: "",
      form: "Capsule",
      dosage: "10000 IU",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamin-d",
      retailer: "Nicolas Care",
      displayedPrice: 14,
    },
    {
      categoryId: "vitamin-d",
      competitorName: "Webber Naturals",
      productName: "Calma-D Forte 60 tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamin-d",
      retailer: "Nicolas Care",
      displayedPrice: 25,
    },
    {
      categoryId: "vitamin-d",
      competitorName: "Solgar",
      productName: "D3 400 IU 100 softgels",
      genericName: "",
      form: "Softgel",
      dosage: "400 IU",
      packSize: 100,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamin-d",
      retailer: "Nicolas Care",
      displayedPrice: 39.8,
    },
    {
      // Deduped: this row appears twice in the source table, identically,
      // once under "Vitamin D" and once under "Vitamin D / calcium / magnesium".
      // Treated as ONE product; category set to Vitamin D (its first listing).
      categoryId: "vitamin-d",
      competitorName: "Webber Naturals",
      productName: "Calma-D 60 tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 60,
      notes:
        "Recommended use: 1-2 tablets/day. Contains calcium 500 mg elemental + magnesium 250 mg elemental + vitamin D3 200 IU. NOTE: this row appears twice in the source table (once under 'Vitamin D', once under 'Vitamin D / calcium / magnesium') with identical name/retailer/price/URL - deduplicated into a single entry here; it is equally relevant to the Calcium/Magnesium category.",
      sourceUrl: "https://mazenonline.com/products/calma-d-1",
      retailer: "Mazen Online",
      displayedPrice: 20,
    },
    {
      categoryId: "vitamin-d",
      competitorName: "Fresh Pharma",
      productName: "Acti-D 30 tablets",
      genericName: "",
      form: "Tablet",
      dosage: "1,000 IU",
      packSize: 30,
      notes: "Recommended use: Not verified.",
      sourceUrl: "https://mazenonline.com/products/acti-d-30-tablets",
      retailer: "Mazen Online",
      displayedPrice: 22,
    },
    {
      categoryId: "vitamin-d",
      competitorName: "NOW",
      productName: "D3 Max Potency 50,000 IU",
      genericName: "Vitamin D3",
      form: "",
      dosage: "50,000 IU",
      packSize: "",
      notes: "Recommended use: Not verified. Pack size: Not verified.",
      sourceUrl: "https://mazenonline.com/ar-iraq/products/vitamin-d-3-max-potency-50-000-iu",
      retailer: "Mazen Online",
      displayedPrice: 13,
    },

    // --- Vitamin D / calcium -> calcium ---
    {
      categoryId: "calcium",
      competitorName: "Osteocare",
      productName: "Chewable",
      genericName: "",
      form: "Chewable",
      dosage: "",
      packSize: "",
      notes:
        "Recommended use: Adults 2/day. Contains vitamin D + calcium + magnesium + zinc + copper + manganese + selenium + boron. Pack size ambiguous/conflicting: source shows '3 tablets' alongside 'Adults 2/day' dosing guidance.",
      sourceUrl: "https://sohaticare.com/products/osteocare",
      retailer: "Sohati Care",
      displayedPrice: 13,
    },

    // --- Magnesium -> magnesium ---
    {
      categoryId: "magnesium",
      competitorName: "Magnesium B6",
      productName: "30 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes: "Recommended use: Not fully captured. Contains magnesium + vitamin B6.",
      sourceUrl: "https://sohaticare.com/products/magnesium-b6-30-tablets",
      retailer: "Sohati Care",
      displayedPrice: 8.55,
    },
    {
      categoryId: "magnesium",
      competitorName: "Magnesal",
      productName: "Plus x30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "Recommended use: Not fully captured. Magnesium combination formula (specific ingredients not itemized).",
      sourceUrl: "https://sohaticare.com/products/magnesal-plus",
      retailer: "Sohati Care",
      displayedPrice: 12.5,
    },
    {
      categoryId: "magnesium",
      competitorName: "MagneCalm",
      productName: "60 capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "Recommended use: Not fully captured. Magnesium formula (specific ingredients not itemized).",
      sourceUrl: "https://sohaticare.com/products/magnecalm",
      retailer: "Sohati Care",
      displayedPrice: 21.85,
    },
    {
      categoryId: "magnesium",
      competitorName: "Green Made",
      productName: "SupraMag 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "Recommended use: Not fully captured. Magnesium formula (specific ingredients not itemized).",
      sourceUrl: "https://nicolas-care.com/collections/essential-vitamins?page=2",
      retailer: "Nicolas Care",
      displayedPrice: 14.86,
    },
    {
      categoryId: "magnesium",
      competitorName: "Sole Pharma",
      productName: "Magnefol 30 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes: "Recommended use: Not fully captured. Magnesium + folate combination formula.",
      sourceUrl: "https://nicolas-care.com/collections/essential-vitamins?page=2",
      retailer: "Nicolas Care",
      displayedPrice: 15.54,
    },
    {
      categoryId: "magnesium",
      competitorName: "Polski Lek",
      productName: "Magnesium Cardio 60 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 60,
      notes: "Recommended use: Not fully captured. Magnesium cardiovascular-support formula.",
      sourceUrl: "https://nicolas-care.com/collections/essential-vitamins?page=2",
      retailer: "Nicolas Care",
      displayedPrice: 20,
    },

    // --- Omega-3 -> omega-3 ---
    {
      categoryId: "omega-3",
      competitorName: "Excellium",
      productName: "Omega 3 60 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "Recommended use: Not fully captured. EPA/DHA details need product-page verification.",
      sourceUrl: "https://sohaticare.com/products/omega-3-excellium-60-capsules",
      retailer: "Sohati Care",
      displayedPrice: 11.77,
    },
    {
      categoryId: "omega-3",
      competitorName: "Advancis",
      productName: "Omega-3 Super EPA 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "Recommended use: Not fully captured. EPA-focused omega-3 formula.",
      sourceUrl: "https://sohaticare.com/collections/omega-3-supplements",
      retailer: "Sohati Care",
      displayedPrice: 22.92,
    },
    {
      categoryId: "omega-3",
      competitorName: "Advancis",
      productName: "Omega 3 Junior",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Recommended use: Not fully captured. Pack size not fully captured. Omega-3 junior (children's) formula.",
      sourceUrl: "https://sohaticare.com/products/omega-3-junior",
      retailer: "Sohati Care",
      displayedPrice: 17.92,
    },

    // --- Omega-3 / flax -> omega-3 ---
    {
      categoryId: "omega-3",
      competitorName: "Alfa 369",
      productName: "Omega 369 Organic Flax Oil 1000 mg",
      genericName: "",
      form: "",
      dosage: "1000 mg",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },

    // --- Collagen -> collagen ---
    {
      categoryId: "collagen",
      competitorName: "Grass-fed Collagen with Probiotic",
      productName: "",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes:
        "Recommended use: 1 scoop. Contains hydrolyzed collagen peptides 10 g + hyaluronic acid 50 mg + 10 probiotic strains + biotin 30 mcg. Pack size not fully captured. Retailer/URL mismatch: source table lists retailer as 'Sohati Care', but the source URL is mazenonline.com - retailer recorded as given ('Sohati Care'), mismatch flagged for review.",
      sourceUrl: "https://mazenonline.com/ar-iraq/products/grass-fed-collagen-with-probiotic",
      retailer: "Sohati Care",
      displayedPrice: 60,
    },
    {
      categoryId: "collagen",
      competitorName: "Pure",
      productName: "Collagen Plus 4000MG",
      genericName: "",
      form: "",
      dosage: "4000 mg",
      packSize: "",
      notes: "",
      sourceUrl: "https://sohaticare.com/products/pure-collagen-plus-4000mg",
      retailer: "Sohati Care",
      displayedPrice: 43.29,
    },
    {
      categoryId: "collagen",
      competitorName: "ESI",
      productName: "Biocollagenix 120 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 120,
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/food-supplements",
      retailer: "Mazen Online",
      displayedPrice: 49,
    },
    {
      categoryId: "collagen",
      competitorName: "Trenker",
      productName: "NC2 Native Collagen II 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vendors?q=trenker",
      retailer: "Nicolas Care",
      displayedPrice: 35,
    },

    // --- Biotin -> hair-skin-nails ---
    {
      categoryId: "hair-skin-nails",
      competitorName: "Dietpharm",
      productName: "Biotin x30 Tabs",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://sohaticare.com/products/biotin-x30-tabs",
      retailer: "Sohati Care",
      displayedPrice: 9.92,
    },
    {
      categoryId: "hair-skin-nails",
      competitorName: "Green Made",
      productName: "HMS D-Biotin 100mg",
      genericName: "",
      form: "",
      dosage: "100 mg",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/nerves",
      retailer: "Mazen Online",
      displayedPrice: 27.81,
    },

    // --- Biotin / hair -> hair-skin-nails ---
    {
      categoryId: "hair-skin-nails",
      competitorName: "Arkopharma",
      productName: "Forcapil Hair & Nails",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Public price shown as a range: $17.76-$36.63 (likely reflects multiple pack sizes/variants); no single clean price recorded.",
      sourceUrl: "https://mazenonline.com/en-iraq/collections/supplements-1",
      retailer: "Mazen Online",
      displayedPrice: "",
    },

    // --- Hair / skin / nails -> hair-skin-nails ---
    {
      categoryId: "hair-skin-nails",
      competitorName: "Dietaroma",
      productName: "Capilea Strong Hair & Nails 60 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vendors?q=dietaroma",
      retailer: "Nicolas Care",
      displayedPrice: 27,
    },

    // --- Apple cider vinegar -> digestive-gut-health ---
    {
      categoryId: "digestive-gut-health",
      competitorName: "Holland & Barrett",
      productName: "Apple Cider Vinegar",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/en-iraq/products/t-apple-cider-vinegar",
      retailer: "Mazen Online",
      displayedPrice: 20,
    },
    {
      categoryId: "digestive-gut-health",
      competitorName: "NOW",
      productName: "Apple Cider Vinegar 450 mg 180 Veg Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "450 mg",
      packSize: 180,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/digestive-enzymes",
      retailer: "Nicolas Care",
      displayedPrice: 30,
    },
    {
      categoryId: "digestive-gut-health",
      competitorName: "21st Century",
      productName: "Apple Cider Vinegar 300 mg - 250 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "300 mg",
      packSize: 250,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamins-supplements?page=2",
      retailer: "Nicolas Care",
      displayedPrice: 33.3,
    },
    {
      categoryId: "digestive-gut-health",
      competitorName: "Swanson",
      productName: "Apple Vinegar 120 Tabs",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 120,
      notes: "",
      sourceUrl: "https://nicolas-care.com/products/swanson-apple-vinegar-120-tabs",
      retailer: "Nicolas Care",
      displayedPrice: 39.33,
    },

    // --- Ashwagandha -> sleep-stress-mood ---
    {
      categoryId: "sleep-stress-mood",
      competitorName: "Biotech USA",
      productName: "Ashwagandha 60 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/stress-relief",
      retailer: "Nicolas Care",
      displayedPrice: 18.62,
    },
    {
      categoryId: "sleep-stress-mood",
      competitorName: "Novadiet",
      productName: "Ashwagandha",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Public price shown as 'From $23' (starting price; exact price not captured).",
      sourceUrl: "https://nicolas-care.com/collections/stress-support",
      retailer: "Nicolas Care",
      displayedPrice: "",
    },
    {
      categoryId: "sleep-stress-mood",
      competitorName: "Marinas",
      productName: "Ashwagandha",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/vendors?q=Marinas",
      retailer: "Mazen Online",
      displayedPrice: 22,
    },

    // --- 5-HTP -> sleep-stress-mood ---
    {
      categoryId: "sleep-stress-mood",
      competitorName: "Solaray",
      productName: "5-HTP with Vitamin C 100 mg 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "100 mg",
      packSize: 30,
      notes: "Dosage '100 mg' as listed in product name - unclear whether this refers to the 5-HTP or the vitamin C content; not further verified.",
      sourceUrl: "https://nicolas-care.com/collections/stress-support",
      retailer: "Nicolas Care",
      displayedPrice: 52.46,
    },

    // --- Melatonin -> sleep-stress-mood ---
    {
      categoryId: "sleep-stress-mood",
      competitorName: "Vitarmonyl",
      productName: "Melaforte Melatonin 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://sohaticare.com/products/melaforte-melatonin-30-capsules",
      retailer: "Sohati Care",
      displayedPrice: 7.7,
    },

    // --- Calcium/Magnesium/Zinc -> calcium ---
    {
      categoryId: "calcium",
      competitorName: "Sundown",
      productName: "Calcium, Magnesium & Zinc 100 Caplets",
      genericName: "",
      form: "Caplet",
      dosage: "",
      packSize: 100,
      notes: "",
      sourceUrl: "https://mazenonline.com/en-iraq/collections/supplements-1",
      retailer: "Mazen Online",
      displayedPrice: 17.01,
    },
    {
      categoryId: "calcium",
      competitorName: "Calcium Magnesium & Zinc",
      productName: "Caplets",
      genericName: "",
      form: "Caplet",
      dosage: "",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },

    // --- Vitamin C -> vitamin-c ---
    {
      categoryId: "vitamin-c",
      competitorName: "Juvamine",
      productName: "Vitamin C 1000 mg 30 Effervescent Tablets",
      genericName: "",
      form: "Effervescent",
      dosage: "1000 mg",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamins-supplements",
      retailer: "Nicolas Care",
      displayedPrice: 9.99,
    },
    {
      categoryId: "vitamin-c",
      competitorName: "Biorga",
      productName: "Sana+ Vita C Extra 1000 mg 20 Effervescent Tablets",
      genericName: "",
      form: "Effervescent",
      dosage: "1,000 mg",
      packSize: 20,
      notes: "Recommended use: Not verified.",
      sourceUrl: "https://nicolas-care.com/collections/immune-support",
      retailer: "Nicolas Care",
      displayedPrice: 8.33,
    },
    {
      categoryId: "vitamin-c",
      competitorName: "Solaray",
      productName: "Buffered Vitamin C 800 mg 100 VegCaps",
      genericName: "",
      form: "Capsule",
      dosage: "800 mg",
      packSize: 100,
      notes: "Recommended use: Not verified. Buffered vitamin C formulation.",
      sourceUrl: "https://nicolas-care.com/collections/immune-support",
      retailer: "Nicolas Care",
      displayedPrice: 41.63,
    },

    // --- CoQ10 -> coq10 ---
    {
      categoryId: "coq10",
      competitorName: "Advancis",
      productName: "Coenzyme Q10 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/advancis",
      retailer: "Nicolas Care",
      displayedPrice: 21,
    },
    {
      categoryId: "coq10",
      competitorName: "Med-Vial",
      productName: "Mega Q10 30 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamins-supplements?page=2",
      retailer: "Nicolas Care",
      displayedPrice: 30,
    },
    {
      categoryId: "coq10",
      competitorName: "Webber Naturals",
      productName: "QuTen Forte 30 Softgels",
      genericName: "",
      form: "Softgel",
      dosage: "",
      packSize: 30,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vitamins-supplements",
      retailer: "Nicolas Care",
      displayedPrice: 36,
    },

    // --- Turmeric/curcumin -> joint-bone-mobility ---
    {
      categoryId: "joint-bone-mobility",
      competitorName: "Turmera",
      productName: "",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured'). Single-word product name in source; no distinguishable brand/product split available.",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },

    // --- Probiotic -> probiotics ---
    {
      categoryId: "probiotics",
      competitorName: "Green Made",
      productName: "ProbioLife",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/food-supplements",
      retailer: "Mazen Online",
      displayedPrice: 10.86,
    },
    {
      categoryId: "probiotics",
      competitorName: "Priotic",
      productName: "Plus",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://nicolas-care.com/products/3761-sku-3761-1",
      retailer: "Nicolas Care",
      displayedPrice: 9.99,
    },

    // --- Memory / ginkgo -> brain-cognitive-health-memory ---
    {
      categoryId: "brain-cognitive-health-memory",
      competitorName: "Dietaroma",
      productName: "Capital Memoire 40 Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 40,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vendors?q=dietaroma",
      retailer: "Nicolas Care",
      displayedPrice: 25,
    },

    // --- Memory -> brain-cognitive-health-memory ---
    {
      categoryId: "brain-cognitive-health-memory",
      competitorName: "Lifeplan",
      productName: "AlzAid 60 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://mazenonline.com/collections/fatigue-energy",
      retailer: "Mazen Online",
      displayedPrice: 9.99,
    },

    // --- Joint -> joint-bone-mobility ---
    {
      categoryId: "joint-bone-mobility",
      competitorName: "Trenker",
      productName: "Biocondil 60 Tablets",
      genericName: "",
      form: "Tablet",
      dosage: "",
      packSize: 60,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/vendors?q=trenker",
      retailer: "Nicolas Care",
      displayedPrice: 34,
    },
    {
      categoryId: "joint-bone-mobility",
      competitorName: "Arthrosamine",
      productName: "Plus",
      genericName: "",
      form: "",
      dosage: "",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },
    {
      categoryId: "joint-bone-mobility",
      competitorName: "Chondrosamine",
      productName: "900mg",
      genericName: "",
      form: "",
      dosage: "900 mg",
      packSize: "",
      notes: "Public price not captured from source (listed as 'Not captured').",
      sourceUrl: "https://skinsociety.me/pages/avada-sitemap-products",
      retailer: "Skin Society",
      displayedPrice: "",
    },

    // --- Weight management -> weight-management ---
    {
      categoryId: "weight-management",
      competitorName: "NOW",
      productName: "Glucomannan 180 Veg Capsules",
      genericName: "",
      form: "Capsule",
      dosage: "",
      packSize: 180,
      notes: "",
      sourceUrl: "https://nicolas-care.com/collections/digestive-enzymes",
      retailer: "Nicolas Care",
      displayedPrice: 40,
    },
    {
      categoryId: "weight-management",
      competitorName: "Sweet Bear",
      productName: "Fat Burner Gummies",
      genericName: "",
      form: "Gummy",
      dosage: "",
      packSize: "",
      notes: "",
      sourceUrl: "https://nicolas-care.com/products/sweet-bear-fat-burner-gummies",
      retailer: "Nicolas Care",
      displayedPrice: 33.3,
    },
  ],

  enrichments: [
    {
      competitorKey: "Green Made|Cobalin",
      retailer: "Sohati Care",
      field: "sourceUrl",
      value: "https://sohaticare.com/products/cobalin-1000-mcg",
    },
  ],

  judgmentCalls: [
    "ROW COUNT DISCREPANCY: the source table as given contains 73 data rows, not 94 as stated in the task instructions. Verified by manual line-by-line enumeration and by summing per-category subtotals (both give 73). Proceeded with the actual 73 rows: 71 newProducts + 1 enrichment + 1 merged-duplicate-pair-counted-once = 73.",
    "'Pregnacare 30 Tabs' / 'Pregnacare Conception': no separate company brand given in source, so 'Pregnacare' was used as competitorName and the remainder as productName.",
    "'Magnesium B6 30 Tablets': no distinguishable brand token in source; used 'Magnesium B6' as competitorName and '30 Tablets' as productName.",
    "'Magnesal Plus x30 Capsules' and 'MagneCalm 60 capsules': treated the leading single word as competitorName ('Magnesal', 'MagneCalm') with the remainder as productName, though these read more like single fused brand+product names.",
    "'Omega 3 Excellium 60 Capsules': assumed 'Excellium' is the brand (placed after the category word 'Omega 3' in the source string) and set competitorName='Excellium', productName='Omega 3 60 Capsules' — word order is unusual and this split is uncertain.",
    "'Grass-fed Collagen with Probiotic': no brand token identifiable; used the full descriptive name as competitorName and left productName empty.",
    "'Pure Collagen Plus 4000MG': treated 'Pure' as competitorName and 'Collagen Plus 4000MG' as productName; 'Pure' may not be an actual distinct brand.",
    "'Calcium Magnesium & Zinc Caplets' and 'Turmera': no brand/product split possible (single descriptive phrase or single word) — competitorName set to the full name (or the single word), productName left empty for 'Turmera'.",
    "'Priotic Plus' and 'Arthrosamine Plus': split as competitorName + 'Plus' product line; could alternatively be a single fused brand name.",
    "'Chondrosamine 900mg': productName kept verbatim as '900mg' while dosage field normalized to '900 mg'.",
    "Form 'Caplet' used for 'Caplets' (Sundown Calcium/Magnesium/Zinc; generic Calcium Magnesium & Zinc Caplets) even though the task's form-mapping example list did not explicitly include 'Caplet' — treated as an unambiguous, clearly stated dosage form analogous to the listed examples.",
    "genericName 'Vitamin D3' was recorded for 'NOW D3 Max Potency 50,000 IU' (verified details column explicitly says 'Vitamin D3 50,000 IU'), but genericName was left blank for plain 'Vitamin D' or 'Vitamin B12' mentions elsewhere (rows for Fresh Pharma Acti-D, NOW B12 Lozenges) since those don't specify a distinct vitamer/ester — this line is a judgment call on what counts as a sufficiently specific 'chemical/generic' name.",
    "'ESI Multicomplex Senior 30 Tablets': per the explicit task exception, retailer was recorded as 'Mazen Online' (matching the source URL) instead of the table's literal 'Nicolas Care', with a note flagging the mismatch.",
    "'Grass-fed Collagen with Probiotic' also has a retailer/URL mismatch (table says 'Sohati Care', URL is mazenonline.com), but since the task only specified an explicit override for the ESI Multicomplex Senior row, the literal table retailer ('Sohati Care') was kept here and the mismatch was only flagged in notes rather than overridden.",
    "Webber Naturals Calma-D 60 tablets (Vitamin D / Vitamin D+calcium+magnesium duplicate pair): merged into a single entry under categoryId 'vitamin-d' (its first listing), with a note that it is equally relevant to the Calcium/Magnesium category.",
  ],
};

let competitorMasterDataSeedChecked = false;
// Reconciles an incoming fact set against an already-existing record —
// fills in whichever fields are currently blank, and records an open
// RecallFieldConflicts row for any field where the two sources actually
// disagree. Never overwrites a value that's already there, and never picks
// a winner itself. Used whenever a seed's "this already exists" match
// shouldn't mean "nothing more to learn from this row" — a pre-existing
// record (from an earlier seed, or a manager's own prior data entry) is
// very often only partially filled in.
function reconcileRecordFields({ entityType, entityId, existing, incoming, sourceLabel, existingConflictKeys }) {
  const patch = {};
  const conflicts = [];
  for (const [field, rawValue] of Object.entries(incoming)) {
    if (rawValue === "" || rawValue == null) continue; // nothing new to contribute for this field
    const existingValue = existing[field];
    const existingFilled = existingValue !== "" && existingValue != null;
    if (!existingFilled) {
      patch[field] = rawValue;
    } else if (String(existingValue) !== String(rawValue)) {
      const conflictKey = `${entityType}|${entityId}|${field}`;
      if (existingConflictKeys.has(conflictKey)) continue; // already flagged on an earlier run
      existingConflictKeys.add(conflictKey);
      conflicts.push({
        id: `fc-recon-${crypto.randomUUID()}`, entityType, entityId, fieldName: field,
        sourceALabel: "Existing data", sourceAValue: String(existingValue),
        sourceBLabel: sourceLabel, sourceBValue: String(rawValue),
        status: "CONFLICT", notes: "", createdAt: new Date().toISOString(),
        resolution: "", resolvedBy: "", resolvedAt: "",
      });
    }
  }
  return { patch, conflicts };
}

const ensureCompetitorMasterDataSeeded = singleFlight(async function ensureCompetitorMasterDataSeeded() {
  if (competitorMasterDataSeedChecked) return;
  // Self-sufficient rather than trusting every call site to sequence
  // prerequisites correctly — this seed's per-category linking step (below)
  // needs each category's own our-products to already exist, for B12 AND
  // every Phase 1+ category. All are idempotent (no-op after their first
  // run), so calling them here is always safe.
  await ensureRecallCategoriesSeeded();
  await ensureRecallB12Seeded();
  await ensureB12ProductDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  const norm = (s) => String(s || "").trim().toLowerCase();

  const existingProducts = await db.getAllRows("CompetitorProducts");
  const productIdByKey = new Map(existingProducts.map((p) => [`${norm(p.competitorName)}|${norm(p.productName)}`, p.id]));

  // ---- Enrichments: fill a blank field on an already-existing record ----
  // (only ever fills a currently-blank field — never overwrites a value
  // that's already there, per the "never silently overwrite" rule).
  const existingListings = await db.getAllRows("RecallRetailerListings");
  for (const enr of COMPETITOR_MASTER_SEED.enrichments) {
    const productId = productIdByKey.get(norm(enr.competitorKey));
    if (!productId) continue; // the record it refers to doesn't exist — skip rather than guess
    if (enr.field === "sourceUrl" && enr.retailer) {
      const listing = existingListings.find((l) => l.competitorProductId === productId && norm(l.retailer) === norm(enr.retailer));
      if (listing && !listing.sourceUrl) {
        await db.updateRowById("RecallRetailerListings", listing.id, { sourceUrl: enr.value });
      }
    }
  }

  // ---- New competitor products + retailer listings ----
  // A name match against an EXISTING row (from an earlier seed, or a
  // manager's own prior data entry — this table can predate this seed
  // entirely) is never just skipped: whatever fields are still blank on
  // that record get filled in, and a genuine disagreement is recorded as an
  // open conflict, never silently overwritten.
  const existingConflictRows = await db.getAllRows("RecallFieldConflicts");
  const existingConflictKeys = new Set(existingConflictRows.map((c) => `${c.entityType}|${c.entityId}|${c.fieldName}`));
  const newProductRows = [];
  const newListingRows = [];
  const reconcilePatches = [];
  const newConflictRows = [];
  const createdIdByKey = new Map();
  const listingKey = (competitorProductId, retailer) => `${competitorProductId}|${norm(retailer)}`;
  const existingListingByKey = new Map(existingListings.map((l) => [listingKey(l.competitorProductId, l.retailer), l]));

  for (const item of COMPETITOR_MASTER_SEED.newProducts) {
    const key = `${norm(item.competitorName)}|${norm(item.productName)}`;
    const existingId = productIdByKey.get(key) || createdIdByKey.get(key);

    if (existingId) {
      const existingRow = existingProducts.find((p) => p.id === existingId);
      if (existingRow) {
        const { patch, conflicts } = reconcileRecordFields({
          entityType: "CompetitorProducts", entityId: existingId, existing: existingRow,
          incoming: { genericName: item.genericName, form: item.form, dosage: item.dosage, packSize: item.packSize, sourceUrl: item.sourceUrl },
          sourceLabel: "Competitor master data import", existingConflictKeys,
        });
        if (Object.keys(patch).length) {
          patch.updatedBy = "Recall competitor master data seed"; patch.updatedAt = new Date().toISOString();
          reconcilePatches.push({ id: existingId, patch });
        }
        newConflictRows.push(...conflicts);
      }
    } else {
      const id = `cp${crypto.randomUUID()}`;
      const row = { id, createdAt: new Date().toISOString(), createdBy: "Recall competitor master data seed", updatedBy: "", updatedAt: "" };
      for (const f of COMPETITOR_PRODUCT_FIELDS) row[f] = "";
      for (const f of COMPETITOR_PRODUCT_DETAIL_FIELDS) row[f] = "";
      row.competitorName = item.competitorName;
      row.productName = item.productName;
      row.genericName = item.genericName || "";
      row.form = item.form || "";
      row.dosage = item.dosage || "";
      row.packSize = item.packSize;
      // Price stays on the retailer listing, not the master product — see
      // Phase 2C rule 12 ("prices belong to retailer listings").
      row.price = "";
      row.notes = item.notes || "";
      row.researchStatus = "PARTIALLY_VERIFIED";
      row.missingFields = "";
      row.sourceLabel = "";
      row.sourceUrl = item.sourceUrl || "";
      newProductRows.push(row);
      createdIdByKey.set(key, id);
    }

    if (!item.retailer) continue;
    const targetId = existingId || createdIdByKey.get(key);
    const existingListing = existingListingByKey.get(listingKey(targetId, item.retailer));
    if (!existingListing) {
      newListingRows.push({
        id: `rl-cm-${crypto.randomUUID()}`, competitorProductId: targetId, retailer: item.retailer,
        sourceUrl: item.sourceUrl || "", displayedPrice: item.displayedPrice === "" ? "" : item.displayedPrice,
        currency: item.displayedPrice === "" ? "" : "USD", researchDate: "", notes: "",
        createdBy: "Recall competitor master data seed", createdAt: new Date().toISOString(),
      });
    } else {
      const { patch, conflicts } = reconcileRecordFields({
        entityType: "RecallRetailerListings", entityId: existingListing.id, existing: existingListing,
        incoming: { displayedPrice: item.displayedPrice, sourceUrl: item.sourceUrl },
        sourceLabel: "Competitor master data import", existingConflictKeys,
      });
      if (Object.keys(patch).length) {
        patch.updatedBy = "Recall competitor master data seed";
        reconcilePatches.push({ id: existingListing.id, patch, table: "RecallRetailerListings" });
      }
      newConflictRows.push(...conflicts);
    }
  }
  if (newProductRows.length) await db.appendRows("CompetitorProducts", newProductRows);
  if (newListingRows.length) await db.appendRows("RecallRetailerListings", newListingRows);
  // Grouped by table and sent as one batched write per table (see
  // sheetsDb.batchUpdateRows) instead of one Sheets API call per patch.
  const reconcilePatchesByTable = new Map();
  for (const { id, patch, table } of reconcilePatches) {
    const t = table || "CompetitorProducts";
    if (!reconcilePatchesByTable.has(t)) reconcilePatchesByTable.set(t, []);
    reconcilePatchesByTable.get(t).push({ id, patch });
  }
  for (const [table, updates] of reconcilePatchesByTable) await db.batchUpdateRows(table, updates);
  if (newConflictRows.length) await db.appendRows("RecallFieldConflicts", newConflictRows);

  // ---- Link competitor products into EVERY category that has our-products loaded ----
  // Generalized from the original B12-only version of this step: any
  // category with at least one of our own products linked (RecallIngredients
  // -> RecallProductIngredients) gets an anchor product, and every
  // COMPETITOR_MASTER_SEED item tagged with that SAME categoryId gets linked
  // against it. The Analysis/Competitors tables don't group rows by
  // "compared against X" (see the Recall simplification pass), so which
  // specific our-product is picked as the anchor has no visible effect.
  const links = await db.getAllRows("RecallProductIngredients");
  const allIngredients = await db.getAllRows("RecallIngredients");
  const categoryIdByIngredientId = new Map(allIngredients.map((i) => [i.id, i.categoryId]));
  const anchorProductIdByCategory = new Map();
  for (const link of links) {
    const categoryId = categoryIdByIngredientId.get(link.ingredientId);
    if (categoryId && !anchorProductIdByCategory.has(categoryId)) anchorProductIdByCategory.set(categoryId, link.productId);
  }
  if (anchorProductIdByCategory.size) {
    const existingRels = await db.getAllRows("RecallCompetitorRelationships");
    const existingRelKeys = new Set(existingRels.map((r) => `${r.ourProductId}|${r.competitorProductId}`));
    const newRels = [];
    for (const item of COMPETITOR_MASTER_SEED.newProducts) {
      const anchorProductId = anchorProductIdByCategory.get(item.categoryId);
      if (!anchorProductId) continue; // no our-product loaded for this category yet — nothing to compare against
      const key = `${norm(item.competitorName)}|${norm(item.productName)}`;
      const competitorProductId = productIdByKey.get(key) || createdIdByKey.get(key);
      if (!competitorProductId) continue;
      const relKey = `${anchorProductId}|${competitorProductId}`;
      if (existingRelKeys.has(relKey)) continue;
      newRels.push({
        id: `cr-cm-${crypto.randomUUID()}`, ourProductId: anchorProductId, competitorProductId,
        comparisonType: "dose-and-form-comparison", notes: "", sourceIds: "", createdAt: new Date().toISOString(),
      });
      existingRelKeys.add(relKey);
    }
    if (newRels.length) await db.appendRows("RecallCompetitorRelationships", newRels);
  }

  competitorMasterDataSeedChecked = true;
});

// ---------- Recall: infer generic name / form / dosage from a competitor
// product's own name text ----------
// The bulk retail price-list import that built most of CompetitorProducts
// left genericName/form/dosage blank on the large majority of rows (no
// generic/form/dosage column existed in that source) — same situation as
// this seed's own "unambiguous from the product name" rule already used
// elsewhere. This is that same rule, generalized to run over every
// CompetitorProducts row, not just the ones this file's seed constants
// know about. Deliberately conservative: reads only the name string, never
// a real label or retailer page, and only ever fills a field that's
// currently blank — an existing value (verified or not) is never touched.
const COMPETITOR_GENERIC_NAME_KEYWORDS = [
  // Bare "B6"/"B12"-style tokens (no "Vitamin" prefix, e.g. "Magne B6") are
  // trusted here too — in this exclusively supplement/vitamin product
  // catalog a bare B-number token is unambiguous, unlike a bare single
  // letter (A/C/D/E/K), which stays gated behind the full "Vitamin X" word.
  [/vitamin\s*b\s*-?\s*12|\bb[\s-]?12\b|cobalamin/i, "Vitamin B12"],
  [/vitamin\s*b\s*-?\s*1\b|\bb[\s-]?1\b|thiamine|thiamin\b/i, "Vitamin B1"],
  [/vitamin\s*b\s*-?\s*2\b|\bb[\s-]?2\b|riboflavin/i, "Vitamin B2"],
  [/vitamin\s*b\s*-?\s*6\b|\bb[\s-]?6\b|pyridoxine/i, "Vitamin B6"],
  [/\bb[\s-]?complex\b/i, "B-complex"],
  [/vitamin\s*c\b|ascorbic/i, "Vitamin C"],
  [/vitamin\s*d\s*-?\s*3?\b|cholecalciferol/i, "Vitamin D"],
  [/vitamin\s*e\b|tocopherol/i, "Vitamin E"],
  [/vitamin\s*k\b/i, "Vitamin K"],
  [/vitamin\s*a\b/i, "Vitamin A"],
  [/omega[\s-]?3/i, "Omega-3"],
  [/fish\s*oil/i, "Fish oil"],
  [/cod\s*liver\s*oil/i, "Cod liver oil"],
  [/salmon\s*oil/i, "Salmon oil"],
  [/evening\s*primrose/i, "Evening primrose oil"],
  [/magnesium|magnesie|\bmagne\b/i, "Magnesium"],
  [/calcium/i, "Calcium"],
  [/\bzinc\b/i, "Zinc"],
  [/\biron\b/i, "Iron"],
  [/selenium/i, "Selenium"],
  [/chromium/i, "Chromium"],
  [/co\s*-?\s*enzyme\s*q\s*-?\s*10|co\s*-?\s*q\s*-?\s*10|ubiquinone/i, "Coenzyme Q10"],
  [/collagen/i, "Collagen"],
  [/biotin/i, "Biotin"],
  [/ashwagandha/i, "Ashwagandha"],
  [/ginkgo/i, "Ginkgo biloba"],
  [/ginseng/i, "Ginseng"],
  [/melatonin/i, "Melatonin"],
  [/probiotic/i, "Probiotic"],
  [/l[\s-]?carnitine/i, "L-carnitine"],
  [/l[\s-]?glutamine/i, "L-glutamine"],
  [/l[\s-]?arginine/i, "L-arginine"],
  // Word-boundary-safe against false positives like "Echinacea"/"Maternace",
  // which contain "nac" as a plain substring (caught during this session's
  // manual Excel review before this regex existed).
  [/\bN-?Acetyl[\s-]?(L-?)?Cystein|(^|[^a-zA-Z])NAC(?![a-zA-Z])/i, "NAC"],
  [/\bNAD\+?\b|Nicotinamide\s+(Mononucleotide|Riboside|Adenine\s+Dinucleotide)/i, "NAD+"],
  // Word-boundary-safe against "Niacinamide" (a different, related-but-distinct
  // B3 form already seen in multivitamin ingredient text in this catalog).
  [/\bNiacin\b(?!amide)/i, "Niacin (High-Dose)"],
  [/berberine/i, "Berberine"],
  [/bitter\s*orange|synephrine|citrus\s*aurantium/i, "Bitter Orange (Synephrine)"],
  [/garcinia/i, "Garcinia Cambogia"],
  [/\bbcaa\b/i, "BCAA"],
  [/creatine/i, "Creatine"],
  [/apple\s*cider\s*vinegar/i, "Apple cider vinegar"],
  [/\bcla\b/i, "CLA"],
  [/echinacea/i, "Echinacea"],
  [/folate|folic\s*acid/i, "Folate/Folic acid"],
  [/\bgarlic\b/i, "Garlic"],
  [/turmeric|curcumin/i, "Turmeric/Curcumin"],
  [/milk\s*thistle/i, "Milk thistle"],
  [/spirulina/i, "Spirulina"],
  [/resveratrol/i, "Resveratrol"],
  [/saw\s*palmetto/i, "Saw palmetto"],
  [/methylcobalamin/i, "Methylcobalamin"],
  [/cyanocobalamin/i, "Cyanocobalamin"],
  [/\bdhea\b|dehydroepiandrosterone/i, "DHEA"],
  [/horny\s*goat\s*weed|epimedium|icariin/i, "Horny Goat Weed"],
  [/guarana/i, "Guarana"],
  [/\bmaca\b/i, "Maca"],
  [/glucosamine.{0,20}chondroitin|chondroitin.{0,20}glucosamine/i, "Glucosamine & Chondroitin"],
  [/\bginger\b|zingiber/i, "Ginger"],
  [/pancreatin|papain|bromelain/i, "Digestive Enzymes"],
  [/beta[\s-]?carotene/i, "Beta Carotene (Vitamin A)"],
];
// Tier 1: words that unambiguously name a physical dosage-unit form. Tier 2:
// words that often double as an INGREDIENT descriptor rather than the
// product's actual form (e.g. "Fish Oil ... Softgels" — the real form is
// Softgel, not "Oil"), so they're only trusted when no tier-1 form word is
// present anywhere else in the name.
const COMPETITOR_FORM_KEYWORDS_TIER1 = [
  [/soft\s*-?\s*gels?\b/i, "Softgel"],
  [/cap(sule)?s?\b/i, "Capsule"],
  [/caplets?\b/i, "Caplet"],
  [/chewables?\b/i, "Chewable"],
  [/gum(m)?(y|ies)\b/i, "Gummy"],
  [/effervescent\b/i, "Effervescent"],
  [/lozenges?\b/i, "Lozenge"],
  [/sachets?\b/i, "Sachet"],
  [/sublingual\b/i, "Sublingual"],
  [/syrup\b|sirop\b/i, "Syrup"],
  [/tab(let)?s?\b|comp(rim[ée])?s?\.?\b/i, "Tablet"],
];
const COMPETITOR_FORM_KEYWORDS_TIER2 = [
  [/drops?\b/i, "Drop"],
  [/powder\b|poudre\b/i, "Powder"],
  [/cream\b/i, "Cream"],
  [/\bgel\b/i, "Gel"],
  [/spray\b/i, "Spray"],
  [/\boil\b/i, "Oil"],
];
// A number immediately followed by one of these count/container words is a
// pack-size or container token, not a dose — excluded from dosage matching.
const COMPETITOR_DOSE_EXCLUDE_UNITS = "tab(let)?s?|cap(sule)?s?|caplets?|comp(rim[ée])?s?\\.?|softgels?|chewables?|gum(m)?(y|ies)|sachets?|lozenges?|pcs?|pieces?|drops?|amp(oules?)?";
const COMPETITOR_DOSE_RE_SOURCE = "(?<![\\w.])\\d{1,6}(?:[.,]\\d+)?\\s*(?:mcg|mg|ug|g|i\\.?u\\.?|ui)\\b\\.?(?!\\s*(?:" + COMPETITOR_DOSE_EXCLUDE_UNITS + "))";

function earliestKeywordMatch(name, keywords) {
  let best = null;
  for (const [rx, label] of keywords) {
    const m = rx.exec(name);
    if (m && (!best || m.index < best[0])) best = [m.index, label];
  }
  return best ? best[1] : "";
}
function inferCompetitorGenericName(name) {
  const found = [];
  const seen = new Set();
  for (const [rx, label] of COMPETITOR_GENERIC_NAME_KEYWORDS) {
    const m = rx.exec(name);
    if (m && !seen.has(label)) { found.push([m.index, label]); seen.add(label); }
  }
  if (!found.length) return "";
  found.sort((a, b) => a[0] - b[0]);
  return found.map((f) => f[1]).join(", ");
}
function inferCompetitorForm(name) {
  return earliestKeywordMatch(name, COMPETITOR_FORM_KEYWORDS_TIER1) || earliestKeywordMatch(name, COMPETITOR_FORM_KEYWORDS_TIER2);
}
function inferCompetitorDosage(name) {
  const matches = name.match(new RegExp(COMPETITOR_DOSE_RE_SOURCE, "gi"));
  if (!matches || !matches.length) return "";
  return [...new Set(matches)].join(" + ");
}

const COMPETITOR_NAME_DERIVED_NOTE = "Generic/form/dosage/pack values added only where unambiguous from the product name; exact label verification still required.";
let competitorNameDerivedFieldsChecked = false;
const ensureCompetitorNameDerivedFieldsBackfilled = singleFlight(async function ensureCompetitorNameDerivedFieldsBackfilled() {
  if (competitorNameDerivedFieldsChecked) return;
  const rows = await db.getAllRows("CompetitorProducts");
  // Collected and sent as ONE batched write (see sheetsDb.batchUpdateRows)
  // instead of one Sheets API call per row -- this table is large enough
  // (thousands of rows, hundreds potentially patched in a single pass) that
  // a per-row updateRowById loop blows through the Sheets API's per-minute
  // quota in one page load.
  const updates = [];
  for (const row of rows) {
    const name = row.productName || "";
    const patch = {};
    if (!row.genericName) {
      const g = inferCompetitorGenericName(name);
      if (g) patch.genericName = g;
    }
    if (!row.form) {
      const f = inferCompetitorForm(name);
      if (f) patch.form = f;
    }
    if (!row.dosage) {
      const d = inferCompetitorDosage(name);
      if (d) patch.dosage = d;
    }
    if (Object.keys(patch).length) {
      if (!String(row.notes || "").includes(COMPETITOR_NAME_DERIVED_NOTE)) {
        patch.notes = [row.notes, COMPETITOR_NAME_DERIVED_NOTE].filter(Boolean).join(" ");
      }
      patch.updatedBy = "Name-derived field backfill";
      patch.updatedAt = new Date().toISOString();
      updates.push({ id: row.id, patch });
    }
  }
  if (updates.length) await db.batchUpdateRows("CompetitorProducts", updates);
  competitorNameDerivedFieldsChecked = true;
});

// ---------- Recall: our own product catalog (Mason + ALFA master list) ----------
// Transcribed from a user-provided Excel export (100 rows: 55 Alfa Vitamins
// + 45 Mason, once fully researched — an earlier version of this file had
// no dose/serving/pack/URL data for any Mason row; this one does).
// Ingredient/dose text is kept VERBATIM as given, never split into
// separate name/amount/unit facts by guesswork — the source column already
// states the full fact as one string, and re-parsing it risks
// mis-attributing an amount to the wrong nutrient.
const OUR_PRODUCTS_MASTER_SEED = [
  {
    name: "ALFA ALFAHYDROXY FAT BURNER & WEIGHT CONTROL 90CAPS",
    price: 29.4,
    form: "Capsule",
    packSize: 90,
    ingredients: "[{\"name\": \"Chromium 400 mcg + 225 mg bitter orange + 225 mg apple cider vinegar powder + 195 mg garcinia + 90 mg green tea + 90 mg uva ursi + 90 mg cascara + 45 mg caffeine + 45 mg grapefruit\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/alfahydroxy-90-capsules",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Alflexil 60 Caps",
    price: 24.54,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"glucosamine sulfate 1500 mg + chondroitin sulfate 750 mg + MSM 300 mg + collagen hydrolysate 300 mg + hyaluronic acid 10 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/alflexil-glucosamine-60-capsules",
    notes: "Labeled serving size: 4 capsules.",
  },
  {
    name: "ALFA Apple Cider Vinegar 1000 Mg 60 Caps.",
    price: 22.5,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"1000 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/apple-cider-vinegar",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA ASHWAGANDHA 2100MG 60 CAPS",
    price: 40.4,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"2,100 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/ashwagandha",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Biotin 10,000 Mcg 60 Tabs",
    price: 32.12,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"10,000 mcg biotin/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/biotin-10000-mcg-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Biotin 5000 Mcg 100 Tabs",
    price: 29,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"5,000 mcg biotin/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/biotin-5000-mcg",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Calcium Magnesium Zinc + Vit.d",
    price: 22.5,
    form: "",
    packSize: "",
    ingredients: "[{\"name\": \"Ca 300 mg + Mg 133 mg + Zn 5 mg + D3 3.325 mcg (133 IU)/caplet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/calcium-magnesium-zinc",
    notes: "Labeled serving size: 1 caplet.",
  },
  {
    name: "ALFA Chromium Picolinate 400 Mcg 100tab",
    price: 19.6,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Chromium 400 mcg + calcium 92 mg/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/chromium-picolinate",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Co Q-10 100mg 30 Softgels",
    price: 62,
    form: "Softgel",
    packSize: 30,
    ingredients: "[{\"name\": \"CoQ10 100 mg (ubiquinone)/softgel\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/coq10-30-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "ALFA Cod Liver Oil 100 Softgels",
    price: 32,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A 1,250 IU + Vitamin D 135 IU + cod liver oil 415 mg/softgel; EPA 32 mg + DHA 32 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/cod-liver-oil",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "ALFA Collagen C Hydrolysate 3000mg With C 1000mg Pouches",
    price: 83.38,
    form: "Sachet/Pouch",
    packSize: "",
    ingredients: "[]",
    sourceUrl: "",
    notes: "",
  },
  {
    name: "ALFA Collagen Hydrolysate+c 60 Caps",
    price: 24.15,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin C 90 mg + Biotin 1,000 mcg + Collagen hydrolysate 1,000 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "Source URL field held page-title text instead of a link (\"CollagenC Hydrolysate + Biotin Supplement | Alfa Vitamins Store\") - left out. Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Dhea 50 Mg 60 Caps.",
    price: 18,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"DHEA 50 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/dhea",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Echinacea 1200mg 90 Capsules",
    price: 24.4,
    form: "Capsule",
    packSize: 90,
    ingredients: "[{\"name\": \"Echinacea purpurea 1,200 mg/3 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/echinacea",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Folic Acid 800mcg 100 tabs",
    price: 19.6,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Folic acid 800 mcg (1,360 mcg DFE)/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/folic-acid",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Garlic (odorless) 2000 Mg 100 Softgel",
    price: 26.2,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Garlic oil concentrate 20 mg equivalent to 2,000 mg odorless garlic/2 softgels\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/garlic-odorless",
    notes: "Labeled serving size: 2 softgels.",
  },
  {
    name: "ALFA Ginkgo Biloba 120 Mg 60 Caps.",
    price: 22.9,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Ginkgo biloba extract 120 mg/capsule\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/ginkgo-biloba-60",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA Ginseng & Ginkgo Biloba 90 Caps",
    price: 23.9,
    form: "Capsule",
    packSize: 90,
    ingredients: "[{\"name\": \"Korean ginseng powder 600 mg + ginkgo powder 100 mg + ginkgo extract 60 mg/2 tablets\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/ginseng-ginkgo",
    notes: "Labeled serving size: 2 tablets.",
  },
  {
    name: "ALFA HAIR NAILS SKIN 60 CAPS",
    price: 24,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Multiple vitamins/minerals including B12, biotin, zinc and copper; exact amounts not captured in page text\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/hair-skin-nails-60-capsules",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Korean Ginseng 1000 mg 60 Caps",
    price: 22.35,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Korean ginseng 1,000 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/korean-ginseng-1000-mg-60-capsules",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Libi Max 30 Caps",
    price: 29.8,
    form: "Capsule",
    packSize: 30,
    ingredients: "[{\"name\": \"Vitamin B6: 5 mg (as pyridoxine hydrochloride)\\nProprietary Blend: 800 mg\\nHorny goat weed\\nGuarana extract (seed)\\nMaca (root)\\nHydrolyzed collagen:\\nL-Arginine\\nL-Lysine\\nL-Glutamic acid\\nL-Proline\\nL-Glycine\\nL-Alanine\\nL-Cystine\\nL-Valine\\nL-Methionine\\nL-Isoleucine\\nL-Leucine\\nL-Tyrosine\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/libimax-aphrodisiac-30-capsules",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA MAGNESIUM + MELATONIN 60 CAPS",
    price: 35,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Magnesium citrate + magnesium oxide blend 1,400 mg = 420 mg elemental Mg + melatonin 10 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/magnesium-plus-melatonin-10-mg-60-capsules",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA MAGNESIUM + VITAMIN B6",
    price: 21.65,
    form: "",
    packSize: "",
    ingredients: "[{\"name\": \"Magnesium oxide 500 mg = 300 mg elemental Mg + vitamin B6 50 mg/capsule\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/magnesium-plus-b-6-500-mg-100-tablets",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA MAGNESIUM CITRATE 60 CAPS",
    price: 31.9,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Magnesium citrate + magnesium oxide blend 1,400 mg = 420 mg elemental Mg + L-taurine 150 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/magnesium-citrate",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA MAGNESIUM GLYCINATE 2500mg 90CAPS",
    price: 47.53,
    form: "Capsule",
    packSize: 90,
    ingredients: "[{\"name\": \"Magnesium glycinate 2,500 mg (350 mg elemental Mg )\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/magnesium-glycinate",
    notes: "Labeled serving size: 3 veggie capsules.",
  },
  {
    name: "ALFA Maximum Amino 60 Capsules",
    price: 32,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Soy Protein Isolate\\nAmino acid profile per serving (2 capsules):\\nAlanine \\u2014 38 mg\\nArginine \\u2014 68 mg\\nAspartic Acid \\u2014 104 mg\\nCystine \\u2014 12 mg\\nGlutamic Acid \\u2014 171 mg\\nGlycine \\u2014 37 mg\\nHistidine \\u2014 23 mg\\nIsoleucine \\u2014 44 mg\\nLeucine \\u2014 73 mg\\nLysine \\u2014 56 mg\\nMethionine \\u2014 12 mg\\nPhenylalanine \\u2014 47 mg\\nProline \\u2014 46 mg\\nSerine \\u2014 47 mg\\nThreonine \\u2014 35 mg\\nTryptophan \\u2014 12 mg\\nTyrosine \\u2014 35 mg\\nValine \\u2014 45 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/amino-supplement-anti-catabolic-muscle-builder",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Maximum Bcaa 100 Capsules",
    price: 31.5,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"L-Leucine \\u2014 500 mg\\nL-Isoleucine \\u2014 320 mg\\nL-Valine \\u2014 440 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/bcaa-100-capsules-muscle-mass-builder",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Maximum CLA 2000 Mg 100 Softgels",
    price: 47,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Safflower oil 2,000 mg; typically 80% CLA (serving size not captured)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/cla-2000mg",
    notes: "Labeled serving size: 2 Softgels.",
  },
  {
    name: "ALFA Maximum Creatine 1200 Mg 100 Caps.",
    price: 45.7,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"Creatine monohydrate 1,200 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/creatine-1200-mg-pre-workout-supplement-muscle-growth",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Maximum L-arginine 1000mc 100 Caps",
    price: 31,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"L-arginine 1,000 mg (as L-arginine HCl)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/l-arginine-1000-mg-muscle-mass-builder-pre-workout-supplement",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Maximum L-carnitine 500 Mg 60 Caps",
    price: 31.2,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"L-carnitine 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA Maximum L-glutamine 1000mg 100 Capsules",
    price: 30.32,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"L-glutamine 1,000 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/maximum-l-glutamine-1000-mg-100-capsules",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Memorin 60 Caps.",
    price: 21,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin B1 (as thiamine mononitrate): 100 mg \\u2014 6,667% DV\\nVitamin B6 (as pyridoxine hydrochloride): 15 mg \\u2014 750% DV\\nFolic Acid (as folate): 500 mcg \\u2014 125% DV\\nVitamin B12 (as cyanocobalamin): 500 mcg \\u2014 8,333% DV\\nCalcium (as calcium glycerophosphate): 3 mg \\u2014 <1% DV\\nGinkgo Biloba Powder (leaves): 300 mg\\nGlutamic Acid: 200 mg\\nCholine Bitartrate: 50 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/memory-supplement-memorin",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA Milk Thistle 500 mg 120 Capsules",
    price: 32.4,
    form: "Capsule",
    packSize: 120,
    ingredients: "[{\"name\": \"Milk thistle extract 500 mg/capsule\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/milk-thistle-800mg-120caps",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA MULTI COMPLEX SENIOR 100 CAPS",
    price: 27.5,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A (as acetate) \\u2014 1,500 mcg RAE (5,000 IU)\\nVitamin C (as calcium ascorbate) \\u2014 67 mg\\nVitamin D3 (as cholecalciferol) \\u2014 30 mcg (1,200 IU)\\nVitamin E (as d-alpha tocopheryl succinate) \\u2014 13.5 mg (30 IU)\\nVitamin K (as phytonadione) \\u2014 80 mcg\\nVitamin B1 (as thiamine mononitrate) \\u2014 1.5 mg\\nVitamin B2 (as riboflavin) \\u2014 1.7 mg\\nVitamin B3 (as niacinamide) \\u2014 20 mg\\nVitamin B6 (as pyridoxine hydrochloride) \\u2014 2 mg\\nFolate (as folic acid) \\u2014 667 mcg DFE\\nVitamin B12 (as cyanocobalamin) \\u2014 6 mcg\\nBiotin \\u2014 300 mcg\\nPantothenic Acid (as d-calcium pantothenate) \\u2014 10 mg\\nCalcium (as calcium citrate) \\u2014 300 mg\\nIron (as ferrous fumarate) \\u2014 18 mg\\nPhosphorus (as dicalcium phosphate) \\u2014 22.5 mg\\nIodine (as potassium iodide) \\u2014 150 mcg\\nMagnesium (as magnesium oxide) \\u2014 25 mg\\nZinc (as zinc oxide) \\u2014 10 mg\\nSelenium (as selenomethionine) \\u2014 70 mcg\\nCopper (as copper oxide) \\u2014 2 mg\\nManganese (as manganese sulfate) \\u2014 2 mg\\nChromium (as chromium picolinate) \\u2014 120 mcg\\nMolybdenum (as sodium molybdate) \\u2014 75 mcg\\nBoron (as boron amino acid chelate) \\u2014 50 mcg\\nGrape Seed Extract \\u2014 20 mg\\nSoy Flavonoid Extract (soybean seed) \\u2014 20 mg\\nGinkgo Biloba Extract (Ginkgo biloba leaves) \\u2014 20 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/multi-complex-senior",
    notes: "Labeled serving size: 2 Tablets.",
  },
  {
    name: "ALFA Multi Men 100 Tabs",
    price: 28,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A (as acetate) \\u2014 5,000 IU\\nVitamin C (as ascorbic acid) \\u2014 60 mg\\nVitamin D (as cholecalciferol) \\u2014 400 IU\\nVitamin E (as dl-alpha tocopheryl acetate) \\u2014 30 IU\\nVitamin K (as phytonadione) \\u2014 80 mcg\\nVitamin B1 (as thiamine mononitrate) \\u2014 1.5 mg\\nVitamin B2 (as riboflavin) \\u2014 1.7 mg\\nVitamin B3 (as niacinamide) \\u2014 20 mg\\nVitamin B6 (as pyridoxine hydrochloride) \\u2014 2 mg\\nFolate (as folic acid) \\u2014 400 mcg\\nVitamin B12 (as cyanocobalamin) \\u2014 6 mcg\\nBiotin \\u2014 300 mcg\\nPantothenic Acid (as dicalcium pantothenate) \\u2014 10 mg\\nCalcium (as dicalcium phosphate) \\u2014 126 mg\\nIron (as ferrous fumarate) \\u2014 18 mg\\nPhosphorus (as dicalcium phosphate) \\u2014 97 mg\\nIodine (as potassium iodide) \\u2014 150 mcg\\nMagnesium (as magnesium oxide) \\u2014 25 mg\\nZinc (as zinc oxide) \\u2014 15 mg\\nSelenium (as selenium amino acid chelate) \\u2014 70 mcg\\nCopper (as copper oxide) \\u2014 2 mg\\nManganese (as manganese sulfate) \\u2014 2 mg\\nChromium (as chromium picolinate) \\u2014 120 mcg\\nMolybdenum (as molybdenum amino acid chelate) \\u2014 75 mcg\\nBoron (as boron amino acid chelate) \\u2014 150 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/multi-men",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Multi Women 100 Tabs",
    price: 28,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A (as acetate) \\u2014 5,000 IU\\nVitamin C (as ascorbic acid) \\u2014 60 mg\\nVitamin D (as cholecalciferol) \\u2014 400 IU\\nVitamin E (as dl-alpha tocopheryl acetate) \\u2014 30 IU\\nVitamin K (as phytonadione) \\u2014 80 mcg\\nVitamin B1 (as thiamine mononitrate) \\u2014 1.5 mg\\nVitamin B2 (as riboflavin) \\u2014 1.7 mg\\nVitamin B3 (as niacinamide) \\u2014 20 mg\\nVitamin B6 (as pyridoxine hydrochloride) \\u2014 2 mg\\nFolate (as folic acid) \\u2014 800 mcg\\nVitamin B12 (as cyanocobalamin) \\u2014 6 mcg\\nBiotin \\u2014 300 mcg\\nPantothenic Acid (as dicalcium pantothenate) \\u2014 10 mg\\nCalcium (as dicalcium phosphate) \\u2014 162 mg\\nIron (as ferrous fumarate) \\u2014 18 mg\\nPhosphorus (as dicalcium phosphate) \\u2014 125 mg\\nIodine (as potassium iodide) \\u2014 150 mcg\\nMagnesium (as magnesium oxide) \\u2014 25 mg\\nZinc (as zinc oxide) \\u2014 15 mg\\nSelenium (as selenium amino acid chelate) \\u2014 70 mcg\\nCopper (as copper oxide) \\u2014 2 mg\\nManganese (as manganese sulfate) \\u2014 2 mg\\nChromium (as chromium picolinate) \\u2014 120 mcg\\nMolybdenum (as molybdenum amino acid chelate) \\u2014 75 mcg\\nBoron (as boron amino acid chelate) \\u2014 150 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/multi-women",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Multivitamins GUMMIES Adult",
    price: 32,
    form: "Gummy",
    packSize: "",
    ingredients: "[{\"name\": \"Vitamin A (as acetate) \\u2014 450 mcg RAE\\nVitamin C (as ascorbic acid) \\u2014 36 mg\\nVitamin D (as cholecalciferol) \\u2014 25 mcg\\nVitamin E (as dl-alpha tocopheryl acetate) \\u2014 15 mg\\nNiacin (as niacinamide) \\u2014 8 mg NE\\nVitamin B6 (as pyridoxine HCl) \\u2014 1.7 mg\\nFolate (as folic acid) \\u2014 400 mcg DFE (240 mcg folic acid)\\nVitamin B12 (as cyanocobalamin) \\u2014 4.8 mcg\\nBiotin \\u2014 30 mcg\\nPantothenic Acid (as d-calcium pantothenate) \\u2014 3 mg\\nSodium (as sodium citrate) \\u2014 5 mg\\nInositol \\u2014 1.5 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/multivitamins-gummies",
    notes: "Labeled serving size: 2 gummies.",
  },
  {
    name: "ALFA NAD+ PLUS RESVERATROL 60 CAPS",
    price: 81,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"NAD+ 600 mg + nicotinamide ribose 300 mg + resveratrol 100 mg/3 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/nad-plus-resveratrol",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA NIACIN 500mg 60 TABS",
    price: 25,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Niacin 500 mg + inositol 100 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/niacin-vitamin-b3",
    notes: "Labeled serving size: 2 tablets.",
  },
  {
    name: "ALFA Omega 3.6.9 Flax Oil 1000 Mg",
    price: 23.6,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Alpha-Linolenic Acid (Omega-3) \\u2014 500 mg\\nLinoleic Acid (Omega-6) \\u2014 120 mg\\nOleic Acid (Omega-9) \\u2014 150 mg\\nOther Fatty Acids and Phytonutrients \\u2014 72 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "Source URL field held page-title text instead of a link (\"Alfa 369 - Omega 369 - Flax Oil 1000 mg - 100 Softgels | Alfa Vitamins \u2013 Alfa Vitamins Store\") - left out. Labeled serving size: 1 softgel .",
  },
  {
    name: "ALFA Omega-3 Fish Oil 60 Softgels",
    price: 32,
    form: "Softgel",
    packSize: 60,
    ingredients: "[{\"name\": \"Fish oil 1,000 mg + omega-3 300 mg + EPA 180 mg + DHA 120 mg/softgel (60-count label)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/omega-3-fish-oil-1000-mg",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "ALFA Resveratrol 500 Mg 60 Caps",
    price: 48,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Polygonum cuspidatum extract 1,000 mg equivalent to 500 mg resveratrol/3 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/resveratrol",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Salmon Oil Omega 3 100 Softgels",
    price: 46,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Salmon oil 1,000 mg/softgel; EPA/DHA listed on label but exact amounts not captured\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/salmon-oil-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "ALFA Saw Palmetto 60 capsules",
    price: 22.74,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Saw palmetto extract 200 mg + saw palmetto powder 100 mg/2 capsules\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/saw-palmetto",
    notes: "Labeled serving size: 2 capsules.",
  },
  {
    name: "ALFA SELENIUM 200 MCG 100 CAPS",
    price: 24,
    form: "Capsule",
    packSize: 100,
    ingredients: "[{\"name\": \"Selenium 200 mcg/capsule (selenium amino acid chelate)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/selenium",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "ALFA Soy Lecithin Soy Bean 1200mg 100 Softgels",
    price: 38.4,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Soy lecithin 1,200 mg/softgel\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/soy-lecithin-1200-mg-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "ALFA SPIRULINA 2000mg 60 tabs",
    price: 20.9,
    form: "Tablet",
    packSize: 60,
    ingredients: "[]",
    sourceUrl: "",
    notes: "",
  },
  {
    name: "ALFA Super Gummy Bears 60 Gummies",
    price: 32.1,
    form: "Gummy",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin A (as retinyl acetate) \\u2014 1,248 IU\\nVitamin C (as ascorbic acid) \\u2014 9 mg\\nVitamin D (as cholecalciferol) \\u2014 30 IU\\nVitamin E (as dl-alpha tocopheryl acetate) \\u2014 7.5 IU\\nVitamin B6 (as pyridoxine hydrochloride) \\u2014 0.35 mg\\nFolate (as folic acid) \\u2014 120 mcg\\nVitamin B12 (as cyanocobalamin) \\u2014 2 mcg\\nBiotin \\u2014 30 mcg\\nVitamin B5 (as calcium pantothenate) \\u2014 2.5 mg\\nIodine (as potassium iodide) \\u2014 18.5 mcg\\nZinc (as zinc citrate) \\u2014 1.1 mg\\nCholine Bitartrate \\u2014 5 mcg\\nInositol \\u2014 5 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "Source URL field held page-title text instead of a link (\"Multivitamin Gummy Bears - Kids Complete Vitamins \u2013 Alfa Vitamins Store\") - left out. Labeled serving size: 1 gummy.",
  },
  {
    name: "ALFA TURMERIC CURCUMIN 2000MG 90 CAPS",
    price: 38.5,
    form: "Capsule",
    packSize: 90,
    ingredients: "[{\"name\": \"Turmeric Powder (Curcuma longa L.) (root) \\u2014 1,800 mg\\nTurmeric Extract (Curcuma longa L.) (root) \\u2014 200 mg\\nBlack Pepper Powder (Piper nigrum) (fruit) \\u2014 10 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "Labeled serving size: 3 capsules.",
  },
  {
    name: "ALFA Vitamin B-1 100 MG 100 TABS",
    price: 24.4,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B1 100 mg/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/vitamin-b1-supplement-blood-circulation-metabolism-digestive-system-muscle-antioxidant",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Vitamin B-2 50 Mg 100 Tablets",
    price: 20.36,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B2 (riboflavin) 50 mg/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/vitamin-b2",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Vitamin B-6 100 MG 100 TABLETS",
    price: 20.4,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B6 100 mg + calcium 48 mg/tablet\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/vitamin-b6-100mg-100-tabs",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "ALFA Vitamin E-400 100 Softgels",
    price: 40.1,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin E 180 mg (400 IU), dl-alpha tocopheryl acetate/softgel\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://alfavitamins.com/products/vitamin-e-400-iu-with-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural BERBERINE CEYLON CINNAMON COMPLEX 60 CAPSULES",
    price: 57.5,
    form: "Veggie Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"200 mg Berberine-Ceylon Complex + 2 mg BioPerine black pepper extract\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-berberine-ceylon-cinnamon-complex-spports-normal-glucose-metabolism-heart-health-weight-management-60-veggie-capsules",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Beta Carotene Vit A",
    price: 34.4,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A 3,750 mcg, as 100% beta-carotene\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-a-beta-carotene-25-000-iu-supports-healthy-vision-cell-function-immune-function-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Calcium 500+vit D3 - Oyster Shell 60 tabs",
    price: 16.4,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Calcium 500 mg from oyster shell + Vitamin D3 400 IU\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-calcium-500-mg-oyster-shell-with-vitamin-d3-strengthens-muscle-function-supports-healthy-bones-and-overall-health-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Calcium 600MG 100tab",
    price: 28,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Calcium 600 mg as calcium carbonate\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-calcium-600-mg-strengthens-muscle-function-supports-healthy-bones-and-overall-health-100-tablets/",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Calcium Citrate+vit.d3 60 Caplets",
    price: 27.3,
    form: "Caplet",
    packSize: 60,
    ingredients: "[{\"name\": \"Calcium 315 mg as calcium citrate + Vitamin D3 5 mcg (200 IU)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-calcium-citrate-plus-vitamin-d3-strengthens-muscle-function-supports-healthy-bones-and-overall-health-60-caplets/",
    notes: "Labeled serving size: 1 caplet.",
  },
  {
    name: "Mason Natural Calcium Magnesium Zinc100tab",
    price: 22.5,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Calcium 334 mg + Magnesium 134 mg + Zinc 5 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-calcium-magnesium-zinc-supports-healthy-bones-enhances-muscle-and-nerve-function-immune-system-booster-100-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Chewable Calcium 600 + Vitamin D3 100tab",
    price: 32,
    form: "Chewable",
    packSize: 100,
    ingredients: "[{\"name\": \"Calcium 600 mg + Vitamin D3 10 mcg (400 IU)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-calcium-600-mg-with-vitamin-d3-supports-healthy-bones-strengthens-muscle-function-coffee-mocha-flavor-100-chewables/",
    notes: "Labeled serving size: 1 chewable.",
  },
  {
    name: "Mason Natural Chewable Papaya 100tab",
    price: 21,
    form: "Chewable",
    packSize: 100,
    ingredients: "[{\"name\": \"Pancreatin 40 mg + Papain 10 mg + Papaya fruit powder 10 mg + Bromelain 6 mg + Amylase 4 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-papaya-digestive-enzyme-complex-healthy-digestive-function-promotes-nutrient-absorption-peach-flavor-100-chewables",
    notes: "Labeled serving size: 1 chewable.",
  },
  {
    name: "Mason Natural Chromium Picolinate 200mcg 100tab",
    price: 27.3,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Chromium 200 mcg as Chromax chromium picolinate + Calcium 51 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-chromium-picolinate-200-mcg-with-calcium-healthy-fat-metabolism-blood-sugar-support-100-tablets/",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Cod Liver Oil 100 Softgels",
    price: 34.5,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Cod liver oil 415 mg + Vitamin A 1,250 IU + Vitamin D3 135 IU\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-cod-liver-oil-plus-vitamin-a-d3-healthy-heart-and-brain-function-improved-immunity-supports-overall-health-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Daily Multi Vitamins Iron Free 100 Tabs",
    price: 24.5,
    form: "Caplet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin A \\u2014 900 mcg RAE (3,000 IU)\\nVitamin C \\u2014 60 mg\\nVitamin D3 (cholecalciferol) \\u2014 10 mcg (400 IU)\\nVitamin E \\u2014 13.5 mg (30 IU)\\nVitamin B1 (thiamine) \\u2014 1.5 mg\\nVitamin B2 (riboflavin) \\u2014 1.7 mg\\nNiacin \\u2014 20 mg NE\\nVitamin B6 \\u2014 2 mg\\nFolate \\u2014 667 mcg DFE (400 mcg folic acid)\\nVitamin B12 (cyanocobalamin) \\u2014 6 mcg\\nPantothenic Acid \\u2014 10 mg\\nCalcium \\u2014 21 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitrum-50-adult-multi-iron-free-vitamins-a-c-d-e-k-b-folate-calcium-iron-zinc-potassium-magnesium-100-tablets",
    notes: "Labeled serving size: 1 caplet.",
  },
  {
    name: "Mason Natural Fat Burner 60 Tab",
    price: "",
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Calcium \\u2014 180 mg\\nChromium \\u2014 200 mcg\\nGarcinia Cambogia \\u2014 500 mg\\nGriffonia Seed Extract \\u2014 50 mg\\nThermogenic Herbal Blend \\u2014 600 mg\\nYerba Mate Extract \\u2014 amount not individually stated\\nGuarana Seed Extract \\u2014 amount not individually stated (supplying 40 mg caffeine)\\nGreen Tea Extract \\u2014 amount not individually stated\\nGreen Coffee Extract \\u2014 amount not individually stated\\nCinnulin PF\\u00ae (cinnamon bark extract) \\u2014 amount not individually stated\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-fat-burner-with-garcinia-cambogia-chromium-picolinate-5-htp-thermogenic-herbals-appetite-suppressant-weight-loss-supplement-60-tablets",
    notes: "Price shown as 0 in the source file (likely not yet entered, not a genuine free price) - left blank. Labeled serving size: 2 tablets.",
  },
  {
    name: "Mason Natural Folic Acid 400mcg 100 tabs",
    price: 15.75,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Folic acid 400 mcg (667 mcg folate)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-folic-acid-400-mcg-100-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Ginger 500 Mg 60 Caps.",
    price: 22.2,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Whole herb ginger 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-whole-herb-ginger-500-mg-natural-herbal-supplement-60-capsules",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Highly Concentrated Cranberry with Probiotic 60 tabs",
    price: 40,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin C (as ascorbic acid) \\u2014 30 mg\\nCalcium (as dicalcium phosphate) \\u2014 80 mg\\nCranberry Fruit Concentrate (Vaccinium macrocarpon) \\u2014 480 mg\\n120 mg of 4:1 fruit concentrate\\nCranberry Fruit Powder \\u2014 20 mg\\nBacillus coagulans \\u2014 100 million CFU (at time of manufacture)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-cranberry-with-probiotic-calcium-and-vitamin-c-highly-concentrated-supports-antioxidant-and-immune-health-maintains-a-healthy-urinary-system-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Korean Ginseng 100 Caps",
    price: 31,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Korean ginseng 1,000 mg total: 600 mg red ginseng root + 400 mg white ginseng extract + Calcium 110 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-korean-ginseng-1000-mg-supports-overall-energy-and-performance-improved-endurance-and-vitality-60-tablets/",
    notes: "Labeled serving size: 1 daily serving.",
  },
  {
    name: "Mason Natural Little Animals Children's Chewable",
    price: 18.65,
    form: "Chewable",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin A \\u2014 750 mcg RAE (2,500 IU)\\nVitamin C \\u2014 60 mg\\nVitamin D \\u2014 10 mcg (400 IU)\\nVitamin E \\u2014 7 mg (15 IU)\\nVitamin B1 (thiamine) \\u2014 1.5 mg\\nVitamin B2 (riboflavin) \\u2014 1.2 mg\\nNiacin \\u2014 13.5 mg NE\\nVitamin B6 \\u2014 1.5 mg\\nFolate \\u2014 500 mcg DFE (300 mcg folic acid)\\nVitamin B12 \\u2014 4 mcg\\nTotal Carbohydrate \\u2014 <1 g\\nTotal Sugars \\u2014 <1 g\\nAdded Sugars \\u2014 1 g\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-little-animals-kids-chewable-multivitamins-animal-shaped-childrens-daily-multivitamin-with-vitamin-a-c-d-b1-b2-b3-b6-folate-b12-60-tablets",
    notes: "Labeled serving size: 1 chewable.",
  },
  {
    name: "Mason Natural Maca 500 Mg 60 Caps",
    price: 32,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Maca 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-maca-500-mg-improved-stamina-endurance-enhanced-performance-and-vitality-60-capsules/",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural MAGNESIUM CITRATE 250MG 60 SOFTGELS",
    price: 44,
    form: "Softgel",
    packSize: 60,
    ingredients: "[{\"name\": \"Magnesium citrate 250 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/magnesium-citrate-250-mg-fast-absorption-60softgels",
    notes: "Labeled serving size: 2 softgels.",
  },
  {
    name: "Mason Natural Magnesium Gluconate 550mg 100tab",
    price: 25.4,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"30 mg elemental magnesium (from 500 mg magnesium gluconate)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-magnesium-gluconate-550-mg-healthy-heart-and-nervous-system-improved-muscle-function-and-blood-pressure-levels-100-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural MAGNESIUM GLYCINATE with BIOPERINE 60 CAPSULES",
    price: 44.65,
    form: "Caplet",
    packSize: 60,
    ingredients: "[{\"name\": \"Magnesium glycinate 240 mg + BioPerine 2 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/collections/mason-natural-mineral-supplements",
    notes: "Labeled serving size: Not verified.",
  },
  {
    name: "Mason Natural MEGA BIOTIN 10000 MCG 50 SOFTGELS",
    price: 58.8,
    form: "Softgel",
    packSize: 50,
    ingredients: "[{\"name\": \"Biotin 10,000 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-mega-biotin-10000-mcg-extra-strength-beauty-supplement-for-healthy-hair-skin-nails-50-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Melatonin 3mg 60 Tabs",
    price: 21,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Melatonin 3 mg + Vitamin B6 1 mg + Calcium 55 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-melatonin-3-mg-with-b6-and-calcium-natural-sleep-aid-supports-healthy-sleep-rest-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Melatonin 5mg 60 Tabs",
    price: 29,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Melatonin 5 mg + Vitamin B6 1 mg + Calcium 55 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-melatonin-5-mg-with-b6-and-calcium-natural-sleep-aid-supports-healthy-sleep-rest-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Milk Thistle 500 Mg 60 Caps.",
    price: 28.3,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Milk thistle whole herb 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-milk-thistle-500-mg-support-healthy-liver-function-cleanse-and-detox-herbal-dietary-supplement-60-capsules",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Moringa 500mg 60caps",
    price: 40,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Moringa 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-moringa-500-mg-supports-energy-metabolism-and-inflammatory-response-antioxidant-immune-support-herbal-supplement-60-capsules/",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural MUSHROOM POWER EGCG & MATCHA 60 SOFTGELS",
    price: 89,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Calcium 50 mg + Green Tea Extract 300 mg (95% EGCG) + Shiitake 100 mg + Maitake 100 mg + Reishi 100 mg + Matcha 10 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://www.masonvitamins.com/products/mason-natural-mushroom-power-with-95-egcg-matcha-for-optimal-wellness-stress-support-and-healthy-inflammatory-response-60-plant-based-tablets/",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural N-Acetyl-L-Cysteine (NAC) 60 caps",
    price: 47,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"N-acetyl-L-cysteine 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-nac-n-acetyl-l-cysteine-500-mg-supports-cellular-health-immune-system-booster-for-general-wellness-60-capsules",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Odor Free Garlic 100cap",
    price: 20.6,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Garlic oil 500 mg (Allium sativum)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-garlic-oil-500-mg-odorless-allium-sativum-supplement-supports-healthy-circulatory-function-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Omega-3 Fish Oil 60 Caps",
    price: 33.1,
    form: "Softgel",
    packSize: 60,
    ingredients: "[{\"name\": \"Fish oil 1,000 mg providing EPA 180 mg + DHA 120 mg = 300 mg omega-3\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-fish-oil-1-000-mg-with-300-mg-omega-3-healthy-heart-supports-circulatory-function-improved-cardiovascular-health-60-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Selenium 200mcg 60tab",
    price: "",
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Selenium 200 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-selenium-200-mcg-antioxidant-supplement-for-immune-support-prostate-health-essential-trace-mineral-60-tablets/",
    notes: "Price shown as 0 in the source file (likely not yet entered, not a genuine free price) - left blank. Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Stress B-Complex 60 Tab",
    price: 29.55,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin C (as ascorbic acid) \\u2014 500 mg\\nVitamin E (as dl-alpha tocopheryl acetate) \\u2014 13.5 mg (30 IU)\\nVitamin B1 (as thiamine mononitrate) \\u2014 10 mg\\nVitamin B2 (riboflavin) \\u2014 10 mg\\nNiacin (as niacinamide) \\u2014 100 mg NE\\nVitamin B6 (as pyridoxine hydrochloride) \\u2014 5 mg\\nFolate \\u2014 667 mcg DFE (400 mcg folic acid)\\nVitamin B12 (as cyanocobalamin) \\u2014 12 mcg\\nBiotin \\u2014 45 mcg\\nPantothenic Acid (as d-calcium pantothenate) \\u2014 20 mg\\nCalcium (as dicalcium phosphate) \\u2014 77 mg\\nZinc (as zinc sulfate) \\u2014 24 mg\\nCopper (as cupric oxide) \\u2014 3 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-stress-b-complex-with-antioxidants-zinc-healthy-energy-metabolism-improved-immune-health-dual-action-formula-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural TURMERIC 500MG WITH BLACK PEPPER 60 SOFTGELS",
    price: 45,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Turmeric 500 mg total (450 mg turmeric powder + 50 mg turmeric extract) + BioPerine 2.5 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/turmeric-500-mg-with-bioperine",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Valerian Root 60 Cap",
    price: 24.1,
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Valerian root 500 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-valerian-root-500-mg-natural-sleep-aid-promotes-healthy-and-restful-sleep-herbal-supplement-60-capsules/",
    notes: "Labeled serving size: 1 capsule.",
  },
  {
    name: "Mason Natural Vitamin B-1 250mg 100 tabs",
    price: 37,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B1 (thiamine) 250 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-b1-thiamin-250-mg-healthy-conversion-of-food-into-energy-supports-nerve-and-immune-health-100-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin B12 100 mcg",
    price: 20.56,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B12 100 mcg + Calcium 83 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-b12-100-mcg-with-calcium-healthy-conversion-of-food-into-energy-supports-nerve-function-and-health-100-tablets/",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    price: 34,
    form: "Quick-Dissolve",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B12 1,000 mcg as cyanocobalamin\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-b12-1000-mcg-with-calcium-extended-release-healthy-conversion-of-food-into-energy-supports-nerve-function-and-health-200-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin B12 5,000 mcg Quick Dissolve",
    price: 30.5,
    form: "Quick-Dissolve",
    packSize: 30,
    ingredients: "[{\"name\": \"Vitamin B12 5,000 mcg as cyanocobalamin\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/collections/mason-natural-energy-metabolism-supplements/products/mason-natural-vitamin-b12-5-000-mcg-cyanocobalamin-supports-conversion-of-food-into-energy-dissolves-under-tongue-raspberry-flavor-30-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin B12 500 mcg",
    price: 30.8,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B12 500 mcg + Calcium 65 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-b12-500-mcg-with-calcium-healthy-conversion-of-food-into-energy-supports-nerve-function-and-health-100-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin B-6 50 Mg 100tab",
    price: 19.5,
    form: "Tablet",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin B6 50 mg as pyridoxine HCl + Calcium 36 mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-b6-50-mg-with-calcium-healthy-heart-supports-muscle-and-nerve-function-improved-energy-metabolism-100-tablets/",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin C 1,000 mg plus Rose Hips and Bioflavonoids Complex 60 tablets",
    price: 37,
    form: "Tablet",
    packSize: 60,
    ingredients: "[{\"name\": \"Vitamin C 1,000 mg as ascorbic acid + 64 mg of blend: rose hips/citrus bioflavonoids/rutin/acerola/hesperidin\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-c-1-000-mg-plus-rose-hips-and-bioflavonoids-complex-supports-a-healthy-immune-system-antioxidant-and-essential-nutrient-60-tablets",
    notes: "Labeled serving size: 1 tablet.",
  },
  {
    name: "Mason Natural Vitamin D3 1000 CHEWABLE Tabs",
    price: 29,
    form: "Chewable",
    packSize: 50,
    ingredients: "[{\"name\": \"Vitamin D3 25 mcg (1,000 IU)\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-d3-25-mcg-1000-iu-supports-overall-health-strengthens-bones-and-muscles-peach-vanilla-flavor-50-chewables",
    notes: "Labeled serving size: 1 chewable.",
  },
  {
    name: "Mason Natural Vitamin E-1000 50 Softgels",
    price: 45,
    form: "Softgel",
    packSize: 50,
    ingredients: "[{\"name\": \"Vitamin E 450 mg (1,000 IU) as dl-alpha tocopheryl acetate\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-e-450-mg-1-000-iu-antioxidant-and-essential-nutrient-healthy-immune-system-skin-and-eyes-whole-body-supplement-50-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Vitamin E-400 *100 Softgels",
    price: 34,
    form: "Softgel",
    packSize: 100,
    ingredients: "[{\"name\": \"Vitamin E 180 mg (400 IU) as dl-alpha tocopheryl acetate\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-vitamin-e-180-mg-400-iu-antioxidant-and-essential-nutrient-healthy-immune-system-skin-and-eyes-whole-body-supplement-100-softgels",
    notes: "Labeled serving size: 1 softgel.",
  },
  {
    name: "Mason Natural Women's Daily Formula 90caplets",
    price: 32,
    form: "Caplet",
    packSize: 90,
    ingredients: "[{\"name\": \"Vitamin A \\u2014 750 mcg RAE (2,500 IU)\\nVitamin C (as ascorbic acid) \\u2014 60 mg\\nVitamin D3 (cholecalciferol) \\u2014 25 mcg (1,000 IU)\\nVitamin E (d-alpha tocopheryl acetate) \\u2014 10 mg (22.5 IU)\\nVitamin K (phytonadione) \\u2014 25 mcg\\nVitamin B1 (thiamine mononitrate) \\u2014 1.5 mg\\nVitamin B2 (riboflavin) \\u2014 1.7 mg\\nNiacinamide (Vitamin B3) \\u2014 10 mg NE\\nVitamin B6 (pyridoxine hydrochloride) \\u2014 2 mg\\nFolate \\u2014 667 mcg DFE (400 mcg folic acid)\\nVitamin B12 (cyanocobalamin) \\u2014 6 mcg\\nBiotin \\u2014 30 mcg\\nPantothenic Acid (d-calcium pantothenate) \\u2014 5 mg\\nCalcium (calcium carbonate) \\u2014 500 mg\\nIron (ferrous fumarate) \\u2014 18 mg\\nMagnesium (magnesium oxide) \\u2014 50 mg\\nZinc (zinc oxide) \\u2014 15 mg\\nSelenium (sodium selenate) \\u2014 20 mcg\\nCopper (cupric sulfate) \\u2014 2 mg\\nManganese (sulfate) \\u2014 2 mg\\nChromium (chromic chloride) \\u2014 120 mcg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "https://masonnatural.com/products/mason-natural-womens-daily-multi-formula-with-21-essential-vitamins-and-nutrients-supports-general-wellness-and-overall-health-90-caplets",
    notes: "Labeled serving size: 1 caplet.",
  },
];


// The Mason B12 rows (100 mcg / 500 mcg / 1,000 mcg / 5,000 mcg) now carry
// full research data too, and flow through the normal new-products loop
// above like everything else — their raw name text ("...Sublingual...")
// is overridden to the already-established canonical catalog name so
// reconcileRecordFields() matches and reconciles them there (an earlier
// version of this file had no dose/serving/form data for Mason at all,
// which is why they used to need bespoke handling here; that data — and
// with it, an earlier "Sublingual vs Quick-Dissolve" conflict this seed
// used to record from name-text alone — turned out to just be incomplete,
// not a real disagreement, once the real "Dosage form" column came in).
//
// ALFA B-Complex Formula still needs its own entry: the new source gives
// every ingredient's exact amount (including the B12 amount, 10 mcg — one
// of the two facts the original seed explicitly flagged as missing), and
// filling that in also means updating the RecallProductIngredients link's
// compoundAmount, which the generic ProductCatalog-only reconciliation
// above doesn't touch.
const OUR_PRODUCTS_EXISTING_MATCH_ENRICHMENTS = {
  "ALFA B-Complex Formula": {
    ingredients: JSON.stringify([
      { name: "Thiamine", form: "", amount: 10, unit: "mg" },
      { name: "Riboflavin", form: "", amount: 10, unit: "mg" },
      { name: "Niacinamide", form: "", amount: 40, unit: "mg" },
      { name: "Vitamin B6", form: "", amount: 10, unit: "mg" },
      { name: "Folic Acid", form: "", amount: 400, unit: "mcg" },
      { name: "Vitamin B12", form: "", amount: 10, unit: "mcg" },
      { name: "Biotin", form: "", amount: 300, unit: "mcg" },
      { name: "Pantothenate", form: "", amount: 10, unit: "mg" },
    ]),
    notesAppend: "Ingredient amounts confirmed via Mason/ALFA product list import (per tablet). Folate labeled as 680 mcg DFE (400 mcg folic acid) — folic acid amount recorded as 400 mcg.",
    linkCompoundAmount: 10,
    linkUnit: "mcg",
  },
};

// Corrected knowledge, not a second disagreeing source: a field where an
// earlier seed run (or a pre-existing live record) may still hold a value
// that's since been directly confirmed wrong by the person who owns this
// data. Applied during reconciliation below instead of left as an open
// CONFLICT for a manager to click through -- but still recorded (as an
// already-RESOLVED conflict, both values kept) rather than silently
// overwritten with no trace.
const OUR_PRODUCTS_CONFIRMED_RESOLUTIONS = [
  {
    productName: "Mason Natural Vitamin B12 1,000 mcg Quick Dissolve",
    fieldName: "price",
    confirmedValue: 34,
    resolution: "31.12 was the pre-VAT price; 34 is the real tax-inclusive (TTC) selling price used throughout the Mason/ALFA import (31.12 x 1.11 VAT ~= 34) -- confirmed directly, not a genuine second source.",
  },
];

let ourProductsMasterDataSeedChecked = false;
const ensureOurProductsMasterDataSeeded = singleFlight(async function ensureOurProductsMasterDataSeeded() {
  if (ourProductsMasterDataSeedChecked) return;
  // Self-sufficient for the same reason as ensureCompetitorMasterDataSeeded
  // above — the enrichment/conflict matching below needs the B12 seed's
  // Mason/ALFA catalog rows to already exist.
  await ensureRecallCategoriesSeeded();
  await ensureRecallB12Seeded();
  await ensureB12ProductDataSeeded();
  const norm = (s) => String(s || "").trim().toLowerCase();

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogIdByName = new Map(catalog.map((p) => [norm(p.name), p.id]));

  // ---- New products: reconcile a name match instead of skipping ----
  // A match here can be an earlier seed's own row OR pre-existing data that
  // predates any of this — either way, fill in whatever's still blank
  // rather than treating "already exists" as "nothing more to learn".
  const existingConflictRowsPC = await db.getAllRows("RecallFieldConflicts");
  const existingConflictKeysPC = new Set(existingConflictRowsPC.map((c) => `${c.entityType}|${c.entityId}|${c.fieldName}`));
  const newRows = [];
  const reconcilePatchesPC = [];
  const newConflictRowsPC = [];
  for (const item of OUR_PRODUCTS_MASTER_SEED) {
    const existingId = catalogIdByName.get(norm(item.name));
    if (existingId) {
      const existingRow = catalog.find((p) => p.id === existingId);
      if (existingRow) {
        const { patch, conflicts } = reconcileRecordFields({
          entityType: "ProductCatalog", entityId: existingId, existing: existingRow,
          incoming: { price: item.price, form: item.form, packSize: item.packSize },
          sourceLabel: "Mason/ALFA product list import", existingConflictKeys: existingConflictKeysPC,
        });
        // Apply any confirmed correction directly instead of leaving it as
        // an open conflict — see OUR_PRODUCTS_CONFIRMED_RESOLUTIONS above.
        const settledConflicts = conflicts.map((conflict) => {
          const resolved = OUR_PRODUCTS_CONFIRMED_RESOLUTIONS.find(
            (r) => norm(r.productName) === norm(item.name) && r.fieldName === conflict.fieldName
          );
          if (!resolved) return conflict;
          patch[conflict.fieldName] = resolved.confirmedValue;
          return {
            ...conflict, status: "RESOLVED", resolution: resolved.resolution,
            resolvedBy: "Mason/ALFA product list import (confirmed)", resolvedAt: new Date().toISOString(),
          };
        });
        // Ingredients is a JSON array, not a plain field — handled
        // separately so an existing "[]" (semantically empty) doesn't get
        // treated as a filled value by the generic string comparison above.
        const currentIngredients = (() => { try { return JSON.parse(existingRow.ingredients || "[]"); } catch { return []; } })();
        if (currentIngredients.length === 0 && item.ingredients) patch.ingredients = item.ingredients;
        if (Object.keys(patch).length) {
          patch.updatedBy = "Mason/ALFA product list import"; patch.updatedAt = new Date().toISOString();
          reconcilePatchesPC.push({ id: existingId, patch });
        }
        newConflictRowsPC.push(...settledConflicts);
      }
      continue;
    }
    newRows.push({
      id: `pc${crypto.randomUUID()}`, name: item.name, price: item.price,
      form: item.form, packSize: item.packSize, unitsPerDay: "",
      ingredients: item.ingredients, notes: item.notes,
      createdBy: "Mason/ALFA product list import", createdAt: new Date().toISOString(),
      updatedBy: "", updatedAt: "",
    });
  }
  if (newRows.length) await db.appendRows("ProductCatalog", newRows);
  if (reconcilePatchesPC.length) await db.batchUpdateRows("ProductCatalog", reconcilePatchesPC);
  if (newConflictRowsPC.length) await db.appendRows("RecallFieldConflicts", newConflictRowsPC);

  // ---- Enrichment: fill blank fields on an already-existing product ----
  for (const [productName, enrich] of Object.entries(OUR_PRODUCTS_EXISTING_MATCH_ENRICHMENTS)) {
    const productId = catalogIdByName.get(norm(productName));
    if (!productId) continue;
    const product = catalog.find((p) => p.id === productId);
    const currentIngredients = (() => { try { return JSON.parse(product.ingredients || "[]"); } catch { return []; } })();
    const hasAnyAmount = currentIngredients.some((i) => i.amount !== "" && i.amount != null);
    const patch = {};
    if (!hasAnyAmount) {
      patch.ingredients = enrich.ingredients;
      patch.notes = [product.notes, enrich.notesAppend].filter(Boolean).join(" ");
    }
    if (Object.keys(patch).length) {
      patch.updatedBy = "Mason/ALFA product list import";
      patch.updatedAt = new Date().toISOString();
      await db.updateRowById("ProductCatalog", productId, patch);
    }

    const links = await db.getAllRows("RecallProductIngredients");
    const link = links.find((l) => l.productId === productId);
    if (link && !isFieldFilled(link.compoundAmount) && enrich.linkCompoundAmount) {
      await db.updateRowById("RecallProductIngredients", link.id, {
        compoundAmount: enrich.linkCompoundAmount, unit: enrich.linkUnit,
      });
      await recomputeOurProductResearchStatus(link.id);
    }
  }

  ourProductsMasterDataSeedChecked = true;
});

// A product's brand (Alfa/Mason) is derivable from its own name for every
// product this company actually carries — but almost always as a
// parenthesized SUFFIX ("Biotin 5000 Mcg 100 Tabs (alfa)"), not a prefix;
// matched as a whole word anywhere in the name so this backfills correctly
// for rows that predate the field, rather than asking a manager to
// re-enter it by hand. Never overwrites a brand a manager already
// set/edited.
function inferProductCatalogBrand(name) {
  const n = String(name || "");
  if (/\balfa\b/i.test(n)) return "Alfa";
  if (/\bmason\b/i.test(n)) return "Mason";
  return "";
}

let productCatalogBrandBackfillChecked = false;
const ensureProductCatalogBrandBackfilled = singleFlight(async function ensureProductCatalogBrandBackfilled() {
  if (productCatalogBrandBackfillChecked) return;
  const rows = await db.getAllRows("ProductCatalog");
  const updates = [];
  for (const row of rows) {
    if (row.brand) continue;
    const brand = inferProductCatalogBrand(row.name);
    if (brand) updates.push({ id: row.id, patch: { brand } });
  }
  if (updates.length) await db.batchUpdateRows("ProductCatalog", updates);
  productCatalogBrandBackfillChecked = true;
});

// ---------- Product Catalog image matching ("Find Missing Images") ----------
// Two tiers, both fail closed rather than guess:
//  Tier A (high confidence): OUR_PRODUCTS_MASTER_SEED already carries a
//    human-picked sourceUrl for ~99 real Mason/ALFA products — an exact
//    SKU/strength/form/pack-size match done by a person. Reused directly,
//    never re-derived.
//  Tier B (fallback): no seed entry — search the brand's own site and only
//    accept a result whose own page title contains every numeric
//    strength/pack-size token from our product name. Anything short of that
//    is left unmatched; a network failure (the site blocking/refusing the
//    request) is reported distinctly as "blocked" rather than "not found",
//    since that's a different, actionable finding for a manager reviewing
//    the pilot.
const PRODUCT_IMAGE_FETCH_TIMEOUT_MS = 10000;

async function fetchWithTimeout(url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PRODUCT_IMAGE_FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function brandSiteFor(brand) {
  if (brand === "Alfa") return "https://alfavitamins.com";
  if (brand === "Mason") return "https://masonnatural.com";
  return "";
}

// Numeric strength/pack-size tokens (e.g. "2100mg", "60") — the most
// discriminating part of a product name, and what "exact strength/pack size
// match" actually means in practice since there's no real SKU on these
// supplier sites to compare against.
function numericTokensOf(name) {
  return [...String(name || "").toLowerCase().matchAll(/\d+(?:\.\d+)?\s*(?:mg|mcg|g|iu)?/g)].map((m) => m[0].replace(/\s+/g, ""));
}

function pageTitleContainsAllTokens(pageTitle, tokens) {
  const t = String(pageTitle || "").toLowerCase().replace(/\s+/g, "");
  return tokens.length > 0 && tokens.every((tok) => t.includes(tok));
}

function extractBottleImageUrl(html, baseUrl) {
  const og = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (og) return new URL(og[1], baseUrl).href;
  const jsonLd = html.match(/"image"\s*:\s*"([^"]+)"/i);
  if (jsonLd) return new URL(jsonLd[1].replace(/\\\//g, "/"), baseUrl).href;
  const firstImg = html.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (firstImg) return new URL(firstImg[1], baseUrl).href;
  return "";
}

function extractSupplementFactsImageUrl(html, baseUrl, excludeUrl) {
  const imgTagRe = /<img[^>]+>/gi;
  const keywordRe = /fact|label|nutrition|ingredient/i;
  for (const tag of html.match(imgTagRe) || []) {
    const srcMatch = tag.match(/src=["']([^"']+)["']/i);
    if (!srcMatch) continue;
    const altMatch = tag.match(/alt=["']([^"']*)["']/i);
    if (!keywordRe.test(srcMatch[1]) && !keywordRe.test(altMatch?.[1] || "")) continue;
    const url = new URL(srcMatch[1], baseUrl).href;
    if (url !== excludeUrl) return url;
  }
  return "";
}

async function downloadImageToR2(imageUrl, keyPrefix) {
  const resp = await fetchWithTimeout(imageUrl);
  if (!resp.ok) throw new Error(`Image fetch failed: ${resp.status}`);
  const buffer = Buffer.from(await resp.arrayBuffer());
  const contentType = resp.headers.get("content-type") || "image/jpeg";
  const originalname = sanitizeFilename(imageUrl.split("/").pop().split("?")[0] || "image.jpg");
  const key = `${keyPrefix}-${originalname}`;
  await uploadObjectToR2(buffer, key, contentType);
  return { key, name: originalname, mimeType: contentType };
}

// Locates the confirmed product page for one ProductCatalog row, Tier A then
// Tier B. Returns { url } on a match, or { blocked: true } / {} (not found).
async function locateProductPage(product) {
  const norm = (s) => String(s || "").trim().toLowerCase();
  const seedMatch = OUR_PRODUCTS_MASTER_SEED.find((item) => norm(item.name) === norm(product.name) && item.sourceUrl);
  if (seedMatch) return { url: seedMatch.sourceUrl };

  const brand = product.brand || inferProductCatalogBrand(product.name);
  const site = brandSiteFor(brand);
  if (!site) return {};

  const tokens = numericTokensOf(product.name);
  try {
    const searchResp = await fetchWithTimeout(`${site}/search?q=${encodeURIComponent(product.name)}`);
    if (!searchResp.ok) return { blocked: true };
    const searchHtml = await searchResp.text();
    const candidateLinks = [...new Set(
      [...searchHtml.matchAll(/href=["'](\/products\/[^"'#?]+)["']/gi)].map((m) => new URL(m[1], site).href)
    )].slice(0, 5);

    for (const candidateUrl of candidateLinks) {
      const pageResp = await fetchWithTimeout(candidateUrl);
      if (!pageResp.ok) continue;
      const pageHtml = await pageResp.text();
      const titleMatch = pageHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
      if (pageTitleContainsAllTokens(titleMatch?.[1], tokens)) return { url: candidateUrl };
    }
    return {};
  } catch (e) {
    return { blocked: true };
  }
}

async function findImageForOneProduct(product) {
  if (product.imageApprovalStatus === "approved") {
    return { id: product.id, name: product.name, outcome: "skipped_approved" };
  }
  try {
    const located = await locateProductPage(product);
    if (located.blocked) return { id: product.id, name: product.name, outcome: "blocked" };
    if (!located.url) return { id: product.id, name: product.name, outcome: "not_found" };

    const pageResp = await fetchWithTimeout(located.url);
    if (!pageResp.ok) return { id: product.id, name: product.name, outcome: "blocked", sourceUrl: located.url };
    const pageHtml = await pageResp.text();
    const bottleUrl = extractBottleImageUrl(pageHtml, located.url);
    const factsUrl = bottleUrl ? extractSupplementFactsImageUrl(pageHtml, located.url, bottleUrl) : "";

    const patch = {
      updatedBy: "Find Missing Images (auto)", updatedAt: new Date().toISOString(),
      imageMatchedBy: "auto", imageMatchedAt: new Date().toISOString(), imageSourceUrl: located.url,
    };
    if (bottleUrl) {
      const uploaded = await downloadImageToR2(bottleUrl, `product-catalog/${product.id}-bottle-auto`);
      patch.bottleImageKey = uploaded.key; patch.bottleImageName = uploaded.name; patch.bottleImageMimeType = uploaded.mimeType;
    }
    if (factsUrl) {
      const uploaded = await downloadImageToR2(factsUrl, `product-catalog/${product.id}-facts-auto`);
      patch.supplementFactsImageKey = uploaded.key; patch.supplementFactsImageName = uploaded.name; patch.supplementFactsImageMimeType = uploaded.mimeType;
    }

    if (!bottleUrl && !factsUrl) return { id: product.id, name: product.name, outcome: "not_found", sourceUrl: located.url };

    patch.imageApprovalStatus = "pending_review";
    patch.imageNotes = factsUrl ? "" : "Bottle image found; Supplement Facts image not found on the product page — needs manual upload.";
    await db.updateRowById("ProductCatalog", product.id, patch);
    return { id: product.id, name: product.name, sourceUrl: located.url, outcome: bottleUrl && factsUrl ? "matched" : "partial" };
  } catch (e) {
    logErr(e);
    return { id: product.id, name: product.name, outcome: "blocked" };
  }
}

async function findImagesForProductCatalogIds(ids, onProgress) {
  const results = [];
  const catalog = await db.getAllRows("ProductCatalog");
  const targets = catalog.filter((p) => ids.includes(p.id));
  for (const product of targets) {
    const result = await findImageForOneProduct(product);
    results.push(result);
    if (onProgress) onProgress(results.length, result);
  }
  return results;
}

// A manager's "Find Missing Images" click used to await the ENTIRE sequential
// scan (one HTTP fetch + up to two image downloads PER product) inside a
// single request/response cycle — with more than a handful of products this
// routinely outran the client's own 60s request timeout, so the browser
// reported "couldn't reach the server" while the server kept grinding away
// in the background regardless, also starving other concurrent requests
// (e.g. Product Catalog's own thumbnail loads) of the same event loop.
// Fixed by returning immediately and running the scan as a background job;
// the client polls GET .../find-images/status for live progress instead of
// blocking on one giant request. Single in-memory job is enough here — this
// is a manager-only, one-at-a-time admin action, not something run
// concurrently by many users.
let findImagesJob = { running: false, total: 0, completed: 0, results: [] };

app.post("/api/product-catalog/find-images", requireManager, async (req, res) => {
  try {
    if (findImagesJob.running) return res.status(409).json({ error: "A Find Missing Images run is already in progress." });
    const catalog = await db.getAllRows("ProductCatalog");
    const ids = Array.isArray(req.body.ids) && req.body.ids.length
      ? req.body.ids
      : catalog.filter((p) => p.imageApprovalStatus !== "approved" && (!p.bottleImageKey || !p.supplementFactsImageKey)).map((p) => p.id);

    findImagesJob = { running: true, total: ids.length, completed: 0, results: [] };
    res.json({ started: true, total: ids.length });

    findImagesForProductCatalogIds(ids, (completed, result) => {
      findImagesJob.completed = completed;
      findImagesJob.results.push(result);
    })
      .catch((e) => logErr(e))
      .finally(() => { findImagesJob.running = false; });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/product-catalog/find-images/status", requireManager, (req, res) => {
  res.json(findImagesJob);
});

// ---------- Recall Phase 1: Vitamin D, Vitamin C, Magnesium, Calcium ----------
// Extends the SAME architecture the B12 category already uses (RecallIngredients
// / RecallIngredientForms / RecallClinicalEvidence / RecallDrugInteractions /
// RecallProductIngredients) to four more categories — no new tables, no new
// UI, no per-vitamin page. RecallCategories rows for all 23 target
// categories (plus Iron/Zinc, deliberately left unpopulated per instruction
// — they surface only as ingredients inside multivitamins/combinations, not
// as their own category) already exist via RECALL_CATEGORIES_SEED; this is
// purely the data-population step for four of them.
//
// Evidence sources below were looked up live via PubMed (see each
// src-pmid-* entry's pmid/doi) rather than recalled from training — a wrong
// PMID is indistinguishable from a fabricated one, so nothing here is typed
// from memory. Evidence deliberately keeps conflicting findings visible
// (e.g. vitamin D fracture-prevention trials do not agree with each other)
// rather than resolving them into one verdict — the same "never silently
// pick a winner" rule this file already applies to competing data sources,
// applied here to competing STUDIES.
const PHASE1_SOURCES_SEED = [
  { id: "src-nih-ods-vitamind", sourceType: "NIH", sourceName: "NIH Office of Dietary Supplements",
    title: "Vitamin D Fact Sheet for Health Professionals", url: "https://ods.od.nih.gov/factsheets/VitaminD-HealthProfessional/",
    sourceQuality: "Government health authority fact sheet" },
  { id: "src-nih-ods-vitaminc", sourceType: "NIH", sourceName: "NIH Office of Dietary Supplements",
    title: "Vitamin C Fact Sheet for Health Professionals", url: "https://ods.od.nih.gov/factsheets/VitaminC-HealthProfessional/",
    sourceQuality: "Government health authority fact sheet" },
  { id: "src-nih-ods-magnesium", sourceType: "NIH", sourceName: "NIH Office of Dietary Supplements",
    title: "Magnesium Fact Sheet for Health Professionals", url: "https://ods.od.nih.gov/factsheets/Magnesium-HealthProfessional/",
    sourceQuality: "Government health authority fact sheet" },
  { id: "src-nih-ods-calcium", sourceType: "NIH", sourceName: "NIH Office of Dietary Supplements",
    title: "Calcium Fact Sheet for Health Professionals", url: "https://ods.od.nih.gov/factsheets/Calcium-HealthProfessional/",
    sourceQuality: "Government health authority fact sheet" },
  { id: "src-pmid-30415629", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Vitamin D Supplements and Prevention of Cancer and Cardiovascular Disease (the VITAL trial)",
    pmid: "30415629", doi: "10.1056/NEJMoa1809944", journal: "New England Journal of Medicine", publicationYear: "2018",
    url: "https://pubmed.ncbi.nlm.nih.gov/30415629/", sourceQuality: "Large nationwide RCT, n=25,871" },
  { id: "src-pmid-29279934", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Association Between Calcium or Vitamin D Supplementation and Fracture Incidence in Community-Dwelling Older Adults",
    pmid: "29279934", doi: "10.1001/jama.2017.19344", journal: "JAMA", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/29279934/", sourceQuality: "Meta-analysis of 33 RCTs, n=51,145" },
  { id: "src-pmid-26510847", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Calcium plus vitamin D supplementation and risk of fractures: an updated meta-analysis from the National Osteoporosis Foundation",
    pmid: "26510847", doi: "10.1007/s00198-015-3386-5", journal: "Osteoporosis International", publicationYear: "2015",
    url: "https://pubmed.ncbi.nlm.nih.gov/26510847/", sourceQuality: "Meta-analysis of 8 RCTs, n=30,970" },
  { id: "src-pmid-24119980", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effects of vitamin D supplements on bone mineral density: a systematic review and meta-analysis",
    pmid: "24119980", doi: "10.1016/S0140-6736(13)61647-5", journal: "The Lancet", publicationYear: "2013",
    url: "https://pubmed.ncbi.nlm.nih.gov/24119980/", sourceQuality: "Meta-analysis of 23 RCTs, n=4,082" },
  { id: "src-pmid-17720017", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Use of calcium or calcium in combination with vitamin D supplementation to prevent fractures and bone loss in people aged 50 years and older",
    pmid: "17720017", doi: "10.1016/S0140-6736(07)61342-7", journal: "The Lancet", publicationYear: "2007",
    url: "https://pubmed.ncbi.nlm.nih.gov/17720017/", sourceQuality: "Meta-analysis of 29 RCTs, n=63,897" },
  { id: "src-pmid-23440782", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Vitamin C for preventing and treating the common cold",
    pmid: "23440782", doi: "10.1002/14651858.CD000980.pub4", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2013",
    url: "https://pubmed.ncbi.nlm.nih.gov/23440782/", sourceQuality: "Cochrane systematic review" },
  { id: "src-pmid-27402922", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effects of Magnesium Supplementation on Blood Pressure: A Meta-Analysis of Randomized Double-Blind Placebo-Controlled Trials",
    pmid: "27402922", doi: "10.1161/HYPERTENSIONAHA.116.07664", journal: "Hypertension", publicationYear: "2016",
    url: "https://pubmed.ncbi.nlm.nih.gov/27402922/", sourceQuality: "Meta-analysis of 34 RCTs, n=2,028" },
  { id: "src-pmid-29131326", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Magnesium in Migraine Prophylaxis — Is There an Evidence-Based Rationale? A Systematic Review",
    pmid: "29131326", doi: "10.1111/head.13217", journal: "Headache", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/29131326/", sourceQuality: "Systematic review of 5 RCTs" },
  { id: "src-pmid-35041150", sourceType: "Study", sourceName: "PubMed",
    title: "Effects of short-term magnesium supplementation on ionized, total magnesium and other relevant electrolytes levels",
    pmid: "35041150", doi: "10.1007/s10534-022-00363-y", journal: "Biometals", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/35041150/", sourceQuality: "Small short-term RCT, n=61, healthy young women" },
  { id: "src-pmid-19437082", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Comparison of the absorption of calcium carbonate and calcium citrate after Roux-en-Y gastric bypass",
    pmid: "19437082", doi: "10.1007/s11695-009-9850-6", journal: "Obesity Surgery", publicationYear: "2009",
    url: "https://pubmed.ncbi.nlm.nih.gov/19437082/", sourceQuality: "Randomized crossover trial, n=18, gastric bypass patients only" },
];

// productMatch entries are matched by EXACT ProductCatalog name (as already
// transcribed in OUR_PRODUCTS_MASTER_SEED/B12_OUR_PRODUCTS_SEED above) —
// never fuzzy-matched, never a new product — and every amount below is
// copied verbatim from that product's own already-recorded ingredients
// text, never computed or unit-converted here. A combination product (e.g.
// calcium + vitamin D) gets one productMatch entry per relevant ingredient,
// because it genuinely belongs in both categories' comparison tables.
const PHASE1_INGREDIENTS_SEED = [
  {
    id: "vitamin-d", categoryId: "vitamin-d", name: "Vitamin D", commonName: "Calciferol", scientificName: "",
    description: "Vitamin D is a fat-soluble vitamin that functions like a prohormone, regulating intestinal absorption of calcium and phosphate and supporting bone mineralization.",
    physiologicalRole: "Promotes intestinal calcium and phosphate absorption; supports bone mineralization; contributes to immune and cell-growth regulation.",
    clinicalUses: "Prevention and treatment of vitamin D deficiency/insufficiency; commonly combined with calcium for bone-health formulations.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Adult Tolerable Upper Intake Level (UL) is 4,000 IU (100 mcg)/day per NIH ODS. Excess intake can raise serum calcium (hypercalcemia).",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "Is vitamin D deficiency/insufficiency documented (25(OH)D level) or suspected?",
      "Limited sun exposure, higher skin pigmentation, or northern latitude?",
      "History of malabsorption or bariatric surgery?",
      "Is the patient on a thiazide diuretic, corticosteroid, orlistat, or an anticonvulsant?",
      "Is calcium being taken together, and at what dose?",
      "Renal or hepatic impairment that could affect vitamin D activation?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: a fat-soluble vitamin/prohormone that regulates calcium and phosphate absorption and bone mineralization.",
      "Main role: enables the body to absorb and use calcium; without adequate vitamin D, dietary calcium is poorly absorbed.",
      "Why people use it: documented deficiency/insufficiency, limited sun exposure, or as part of a bone-health regimen alongside calcium.",
      "Form distinction: D3 (cholecalciferol) vs. D2 (ergocalciferol) — some evidence suggests D3 may be more effective at raising and maintaining serum 25(OH)D, though findings are not fully consistent.",
      "Safety point: large RCTs (VITAL, JAMA 2017 meta-analysis) have not shown vitamin D supplementation reduces fracture, cancer, or cardiovascular risk in general (non-deficient) populations — evidence is mixed, not settled.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim vitamin D supplementation prevents fractures in the general population — the largest meta-analyses disagree with each other.",
      "Do not claim vitamin D prevents cancer or cardiovascular disease — the VITAL trial found no reduction in either.",
      "Do not claim D3 is proven superior to D2 — evidence suggests a possible advantage, not an established one.",
      "Do not claim vitamin D gives energy or improves mood in people who are not deficient.",
    ].join("\n"),
    absorptionTimingNotes: [
      "Fat-soluble — absorption is improved when taken with a meal containing some fat, rather than on an empty stomach.",
      "Obesity/malabsorption/bariatric surgery can reduce absorption and may warrant higher or monitored dosing (NIH ODS).",
    ].join("\n"),
    repTakeawayQuestions: [
      "Has a 25(OH)D level actually been tested, or is this empiric?",
      "Is the patient on a thiazide, corticosteroid, orlistat, or anticonvulsant?",
      "Is calcium being taken at the same time, and at what dose?",
      "Any malabsorption, bariatric surgery, renal, or hepatic history?",
    ].join("\n"),
    repTakeaway30Second: "Vitamin D helps the body absorb calcium and supports bone mineralization. D3 and D2 are both used, with some evidence favoring D3 for raising and sustaining blood levels — but that evidence isn't fully consistent. The Upper Limit for adults is 4,000 IU/day. Large trials have not shown that supplementing vitamin D in people who aren't deficient reduces fractures, cancer, or cardiovascular events, so this is a deficiency-correction and bone-health-support product, not a general prevention claim.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "vitamind-form-d3", formName: "Cholecalciferol (D3)", chemicalName: "Cholecalciferol", formType: "chemical form",
        metabolicNotes: "Produced in skin from UV exposure; also the form typically derived from animal sources in supplements.",
        evidenceComparison: "Some evidence suggests D3 may be more effective than D2 at raising and maintaining serum 25(OH)D, though findings are not fully consistent (NIH ODS).",
        sourceIds: "src-nih-ods-vitamind" },
      { id: "vitamind-form-d2", formName: "Ergocalciferol (D2)", chemicalName: "Ergocalciferol", formType: "chemical form",
        metabolicNotes: "Plant/fungal-derived form, often used in vegan formulations and some prescription-strength products.",
        evidenceComparison: "Some evidence suggests D3 may be more effective than D2 at raising and maintaining serum 25(OH)D, though findings are not fully consistent (NIH ODS).",
        sourceIds: "src-nih-ods-vitamind" },
    ],
    evidence: [
      { topic: "Cardiovascular disease and cancer prevention", sourceId: "src-pmid-30415629", evidenceLevel: "B", studyType: "Randomized controlled trial",
        population: "US adults, men ≥50 / women ≥55, general population (not selected for deficiency)", sampleSize: "25,871", intervention: "Vitamin D3 2,000 IU/day", comparator: "Placebo",
        result: "No reduction in invasive cancer incidence (HR 0.96) or major cardiovascular events (HR 0.97) vs. placebo over a median 5.3 years.",
        limitations: "General healthy-adult population, not selected for vitamin D deficiency; single fixed dose tested." },
      { topic: "Fracture prevention", sourceId: "src-pmid-29279934", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Community-dwelling older adults", sampleSize: "51,145 (33 RCTs)", intervention: "Calcium, vitamin D, or both", comparator: "Placebo/no treatment",
        result: "No significant association between calcium, vitamin D, or combined supplementation and reduced risk of hip, vertebral, nonvertebral, or total fractures.",
        limitations: "Heterogeneous doses and populations across pooled trials; findings conflict with the 2015 NOF and 2007 Lancet meta-analyses below." },
      { topic: "Fracture prevention (combined with calcium)", sourceId: "src-pmid-26510847", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Community-dwelling and institutionalized middle-aged to older adults", sampleSize: "30,970 (8 RCTs)", intervention: "Calcium + vitamin D", comparator: "Placebo/no treatment",
        result: "15% reduction in total fractures and 30% reduction in hip fractures with combined calcium + vitamin D supplementation.",
        limitations: "Relied partly on subgroup data from the Women's Health Initiative; conflicts with the 2017 JAMA meta-analysis above — this question remains genuinely unsettled in the literature." },
      { topic: "Bone mineral density", sourceId: "src-pmid-24119980", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "92% women, average age 59, mostly white populations", sampleSize: "4,082 (23 RCTs)", intervention: "Vitamin D (D2 or D3), without calcium co-administration", comparator: "Placebo/no treatment",
        result: "Only a small benefit at the femoral neck (+0.8%) and no significant effect at other measured sites (total hip, spine, total body, forearm).",
        limitations: "Most included trials used vitamin D doses under 800 IU/day; authors concluded routine use for osteoporosis prevention in adults without risk factors appears inappropriate." },
    ],
    interactions: [
      { drugName: "Thiazide diuretics", drugClass: "Diuretic", direction: "interacts",
        clinicalSignificance: "Thiazides reduce urinary calcium excretion; combined with vitamin D (and calcium), this raises the risk of hypercalcemia.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitamind", pharmacistCheckpoint: "Check for concurrent calcium/vitamin D use in patients on thiazides; watch for hypercalcemia symptoms." },
      { drugName: "Corticosteroids", drugClass: "Glucocorticoid", direction: "reduces effectiveness",
        clinicalSignificance: "Long-term corticosteroid use can impair calcium absorption and vitamin D metabolism, contributing to bone loss.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitamind", pharmacistCheckpoint: "Consider vitamin D/calcium status in patients on chronic corticosteroid therapy." },
      { drugName: "Orlistat", drugClass: "Lipase inhibitor (weight management)", direction: "reduces absorption",
        clinicalSignificance: "Orlistat reduces fat absorption and can reduce absorption of fat-soluble vitamins, including vitamin D.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitamind", pharmacistCheckpoint: "Advise separating vitamin D dosing from orlistat administration; consider monitoring in long-term users." },
      { drugName: "Anticonvulsants (e.g. phenytoin, phenobarbital)", drugClass: "Antiepileptic", direction: "reduces effectiveness",
        clinicalSignificance: "Some anticonvulsants accelerate vitamin D catabolism, which can contribute to lower vitamin D status with long-term use.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitamind", pharmacistCheckpoint: "Consider vitamin D status in patients on long-term enzyme-inducing anticonvulsants." },
    ],
    productMatches: [
      { productName: "Mason Natural Vitamin D3 1000 CHEWABLE Tabs", chemicalForm: "Cholecalciferol (D3)", compoundAmount: 25, activeAmount: "", unit: "mcg", servingSize: "1 tablet", notes: "Labeled as 25 mcg (1,000 IU) per tablet." },
      { productName: "Mason Natural Chewable Calcium 600 + Vitamin D3 100tab", chemicalForm: "Cholecalciferol (D3)", compoundAmount: 10, activeAmount: "", unit: "mcg", servingSize: "", notes: "Combination product; also linked under Calcium. Labeled as 10 mcg (400 IU) D3 per the product's own ingredient text." },
      { productName: "Mason Natural Calcium Citrate+vit.d3 60 Caplets", chemicalForm: "Cholecalciferol (D3)", compoundAmount: 5, activeAmount: "", unit: "mcg", servingSize: "", notes: "Combination product; also linked under Calcium. Labeled as 5 mcg (200 IU) D3 per the product's own ingredient text." },
      { productName: "Mason Natural Calcium 500+vit D3 - Oyster Shell 60 tabs", chemicalForm: "Cholecalciferol (D3)", compoundAmount: 400, activeAmount: "", unit: "IU", servingSize: "", notes: "Combination product; also linked under Calcium. Source text gives 400 IU only, no accompanying mcg figure — stored as given, not converted." },
      { productName: "ALFA Calcium Magnesium Zinc + Vit.d", chemicalForm: "Cholecalciferol (D3)", compoundAmount: 3.325, activeAmount: "", unit: "mcg", servingSize: "1 caplet", notes: "Combination product; also linked under Calcium and Magnesium. Labeled as 3.325 mcg (133 IU) D3 per caplet." },
    ],
  },
  {
    id: "vitamin-c", categoryId: "vitamin-c", name: "Vitamin C", commonName: "Ascorbic acid", scientificName: "L-ascorbic acid",
    description: "Vitamin C is a water-soluble vitamin and antioxidant required for collagen synthesis and several enzymatic reactions.",
    physiologicalRole: "Cofactor for collagen, carnitine, and neurotransmitter (norepinephrine) synthesis; antioxidant; enhances non-heme (plant-source) iron absorption.",
    clinicalUses: "Prevention/treatment of vitamin C deficiency (scurvy is rare in developed countries); general antioxidant supplementation; commonly paired with iron products to support absorption.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Adult UL is 2,000 mg/day (NIH ODS). Doses above roughly 1,000 mg commonly cause GI upset (diarrhea, nausea, abdominal cramping). High intake may increase kidney stone risk in predisposed individuals.",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "Is this being taken alongside an iron supplement (to aid absorption) or independently?",
      "Any personal/family history of kidney stones (oxalate-forming)?",
      "Is the patient a smoker or under heavy physical stress (may affect requirement)?",
      "Dose relative to the 2,000 mg/day Upper Limit?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: a water-soluble vitamin and antioxidant needed for collagen synthesis and several enzyme reactions.",
      "Main role: collagen formation, antioxidant defense, and enhancing absorption of non-heme (plant-source) iron.",
      "Why people use it: general antioxidant support, paired with iron products, or during periods of increased physical stress.",
      "Formulation distinction: plain ascorbic acid vs. mineral ascorbates (\"buffered\" sodium/calcium ascorbate, marketed as gentler on the stomach) — no verified evidence differentiates their effectiveness.",
      "Safety point: regular high-dose vitamin C does not prevent colds in the general population (Cochrane); doses above the 2,000 mg/day UL commonly cause GI upset.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim vitamin C prevents the common cold in the general population — Cochrane found no reduction in incidence.",
      "Do not claim high-dose vitamin C cures or shortens colds once symptoms start — therapeutic (post-onset) trials showed no consistent benefit.",
      "Do not claim buffered/mineral ascorbate forms are proven better absorbed or tolerated than ascorbic acid — not established here.",
      "Do not claim vitamin C is a substitute for iron therapy in diagnosed iron-deficiency anemia — it is an absorption aid, not an iron source.",
    ].join("\n"),
    absorptionTimingNotes: [
      "Water-soluble; absorption does not require a fat-containing meal.",
      "Taking vitamin C together with a meal containing non-heme iron (e.g. plant/fortified sources) can improve iron absorption from that meal (NIH ODS).",
      "Very large single doses show diminishing absorption efficiency and are more likely to cause GI effects — splitting doses is commonly recommended clinically, though head-to-head dose-splitting trials are limited.",
    ].join("\n"),
    repTakeawayQuestions: [
      "Is this meant to support iron absorption, general antioxidant use, or something else specific?",
      "Any personal or family history of kidney stones?",
      "What's the total daily dose relative to the 2,000 mg/day Upper Limit?",
    ].join("\n"),
    repTakeaway30Second: "Vitamin C is a water-soluble antioxidant vitamin involved in collagen synthesis and it improves absorption of non-heme iron from food. Cochrane's review found regular supplementation does not reduce cold incidence in the general population, though it modestly shortened cold duration and helped people under brief intense physical stress. The Upper Limit is 2,000 mg/day; higher doses commonly cause GI upset. This is a supportive/antioxidant and iron-absorption-aid product, not a proven cold-prevention product.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "vitaminc-form-ascorbic", formName: "Ascorbic acid", chemicalName: "L-ascorbic acid", formType: "chemical form",
        metabolicNotes: "The standard, most common supplemental form of vitamin C.",
        evidenceComparison: "No verified evidence in this file distinguishes ascorbic acid from mineral ascorbate forms on absorption or effectiveness.",
        sourceIds: "src-nih-ods-vitaminc" },
      { id: "vitaminc-form-mineral-ascorbate", formName: "Mineral ascorbates (sodium/calcium ascorbate)", chemicalName: "", formType: "chemical form",
        metabolicNotes: "Marketed as \"buffered\", non-acidic vitamin C, intended to be gentler on the stomach.",
        evidenceComparison: "NOT_VERIFIED — no evidence reviewed here confirms improved tolerability or absorption vs. ascorbic acid.",
        sourceIds: "src-nih-ods-vitaminc" },
    ],
    evidence: [
      { topic: "Common cold prevention and duration", sourceId: "src-pmid-23440782", evidenceLevel: "A", studyType: "Systematic review (Cochrane)",
        population: "General community population (prevention trials) vs. marathon runners/skiers/soldiers under acute physical/cold stress (subgroup)",
        sampleSize: "11,306 (29 comparisons, incidence); 9,745 episodes (duration)", intervention: "Regular vitamin C supplementation (≥0.2 g/day)", comparator: "Placebo",
        result: "No reduction in cold incidence in the general community (RR 0.97), but incidence roughly halved (RR 0.48) in people under brief severe physical/cold stress. Regular supplementation shortened cold duration by ~8% in adults and ~14% in children. Therapeutic (post-onset) dosing showed no consistent benefit.",
        limitations: "Effect on duration is modest; therapeutic-use trials were fewer and less consistent than prevention trials." },
    ],
    interactions: [
      { drugName: "Aluminum-containing antacids", drugClass: "Antacid", direction: "increases absorption",
        clinicalSignificance: "Vitamin C can increase intestinal absorption of aluminum from aluminum-containing antacids.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitaminc", pharmacistCheckpoint: "Use caution with high-dose vitamin C in patients on aluminum-containing antacids, especially with renal impairment." },
      { drugName: "Glucose/occult-blood diagnostic tests", drugClass: "Laboratory test", direction: "interferes",
        clinicalSignificance: "High-dose vitamin C can cause false results on urine glucose and occult-blood (fecal/urine) tests.",
        evidenceLevel: "B", sourceId: "src-nih-ods-vitaminc", pharmacistCheckpoint: "Flag high-dose vitamin C use if the patient has upcoming urine glucose or occult-blood testing." },
    ],
    productMatches: [
      { productName: "Mason Natural Vitamin C 1,000 mg plus Rose Hips and Bioflavonoids Complex 60 tablets", chemicalForm: "Ascorbic acid", compoundAmount: 1000, activeAmount: "", unit: "mg", servingSize: "1 tablet", notes: "Also contains a 64 mg rose hips/citrus bioflavonoid blend, per the product's own ingredient text." },
    ],
  },
  {
    id: "magnesium", categoryId: "magnesium", name: "Magnesium", commonName: "Magnesium", scientificName: "",
    description: "Magnesium is a mineral and cofactor for hundreds of enzymatic reactions, including energy production, muscle and nerve function, and blood pressure regulation.",
    physiologicalRole: "Cofactor for ATP-dependent enzymatic reactions; supports normal muscle and nerve function, blood glucose control, blood pressure regulation, and bone structure.",
    clinicalUses: "Prevention/treatment of magnesium deficiency; adjunct in blood pressure management; used for migraine prophylaxis, muscle cramps, and constipation (form-dependent).",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "There is no UL for magnesium from food, but the UL for supplemental magnesium is 350 mg/day (elemental) for adults (NIH ODS) due to diarrhea risk at higher supplemental intakes. Impaired renal function increases risk of magnesium accumulation/toxicity.",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "Is the amount being discussed the COMPOUND weight (e.g. \"magnesium oxide 500 mg\") or the ELEMENTAL magnesium content (e.g. \"300 mg elemental\")? These are not the same number.",
      "Is the patient on a tetracycline or fluoroquinolone antibiotic, levothyroxine, or a PPI?",
      "Any renal impairment (affects magnesium clearance)?",
      "Is GI tolerance (diarrhea) a concern — has the form/dose caused loose stools before?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: a mineral cofactor for hundreds of enzymatic reactions — energy production, muscle/nerve function, blood pressure, bone structure.",
      "Main role: supports normal neuromuscular and cardiovascular function; used clinically for deficiency, blood pressure support, migraine prophylaxis, and muscle cramps.",
      "Why people use it: documented or suspected deficiency, blood pressure support, migraine prevention, sleep/muscle-cramp complaints.",
      "Critical formulation distinction: COMPOUND weight (e.g. \"magnesium oxide 500 mg\") is not the same as ELEMENTAL magnesium content (e.g. \"300 mg elemental\") — never compare two products by compound weight alone.",
      "Safety point: supplemental magnesium's GI tolerance (diarrhea) varies by form and dose; a small 2022 study even found oxide had comparable or better short-term bioavailability than citrate/carbonate, which runs against common assumptions — treat form comparisons as unsettled, not textbook fact.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not compare two magnesium products using compound weight (e.g. \"500 mg\") as if it were elemental magnesium — always check whether the elemental amount is stated.",
      "Do not claim magnesium citrate or glycinate is proven to be better absorbed than magnesium oxide — evidence is mixed and one recent small study found the opposite.",
      "Do not claim magnesium cures migraines — a systematic review rated the evidence \"Grade C\" (possibly effective), not established.",
      "Do not claim magnesium is a substitute for antihypertensive medication — its blood-pressure effect in trials was modest (a few mmHg).",
    ].join("\n"),
    absorptionTimingNotes: [
      "Bioavailability differs by chemical form, but head-to-head evidence is limited and sometimes contradicts common assumptions (see the 2022 short-term bioavailability study below) — do not present any one form as definitively best-absorbed.",
      "GI tolerance (diarrhea) is dose- and form-related; magnesium oxide and citrate are more commonly associated with a laxative effect than magnesium glycinate, based on clinical experience, though rigorous head-to-head GI-tolerance trials are limited.",
      "Splitting the daily dose can reduce GI upset for some patients, especially at higher elemental amounts.",
    ].join("\n"),
    repTakeawayQuestions: [
      "Is the number on this label the compound weight or the elemental magnesium amount?",
      "Is the patient on a tetracycline, fluoroquinolone, levothyroxine, or PPI?",
      "What's the actual reason for use — deficiency, blood pressure, migraine, cramps, sleep?",
      "Any prior GI intolerance to a specific magnesium form?",
    ].join("\n"),
    repTakeaway30Second: "Magnesium is a mineral cofactor for hundreds of enzyme reactions, including muscle, nerve, and cardiovascular function. The most important thing to get right with any magnesium product is the elemental content, not the compound weight — \"500 mg magnesium oxide\" is not \"500 mg of magnesium.\" Evidence supports a modest blood-pressure-lowering effect and Grade-C (possibly effective) support for migraine prophylaxis. Form-to-form absorption comparisons are less settled than commonly assumed — don't overstate any one form's superiority.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "magnesium-form-oxide", formName: "Magnesium oxide", chemicalName: "Magnesium oxide", formType: "chemical form",
        metabolicNotes: "Higher elemental magnesium percentage by weight than citrate, but traditionally considered less bioavailable — though a 2022 short-term study found otherwise (see linked evidence).",
        evidenceComparison: "Bioavailability findings are mixed across studies; do not present as definitively lower- or higher-absorbed without qualification.",
        sourceIds: "src-nih-ods-magnesium,src-pmid-35041150" },
      { id: "magnesium-form-citrate", formName: "Magnesium citrate", chemicalName: "Magnesium citrate", formType: "chemical form",
        metabolicNotes: "Commonly used form; also used at higher doses as an osmotic laxative.",
        evidenceComparison: "Bioavailability findings are mixed across studies; do not present as definitively lower- or higher-absorbed without qualification.",
        sourceIds: "src-nih-ods-magnesium,src-pmid-35041150" },
      { id: "magnesium-form-glycinate", formName: "Magnesium glycinate", chemicalName: "Magnesium bisglycinate", formType: "chemical form",
        metabolicNotes: "Often marketed as better tolerated (less GI upset) than oxide/citrate.",
        evidenceComparison: "NOT_VERIFIED — no rigorous head-to-head GI-tolerance trial reviewed here confirms this.",
        sourceIds: "src-nih-ods-magnesium" },
    ],
    evidence: [
      { topic: "Blood pressure", sourceId: "src-pmid-27402922", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Normotensive and hypertensive adults", sampleSize: "2,028 (34 RCTs)", intervention: "Oral magnesium supplementation, median dose 368 mg/day for a median 3 months", comparator: "Placebo",
        result: "Systolic BP reduced by 2.00 mmHg and diastolic BP by 1.78 mmHg vs. placebo, alongside a modest rise in serum magnesium.",
        limitations: "Effect size is modest; residual heterogeneity remained even after accounting for trial quality and dropout rate." },
      { topic: "Migraine prophylaxis", sourceId: "src-pmid-29131326", evidenceLevel: "C", studyType: "Systematic review",
        population: "Adult migraineurs, ages 18-65", sampleSize: "5 RCTs (204 search results screened)", intervention: "Prophylactic oral magnesium (e.g. magnesium dicitrate 600 mg)", comparator: "Placebo",
        result: "1 of 2 higher-quality (Class I) trials showed a significant reduction in migraine attacks; 2 of 3 lower-quality (Class III) trials showed significant reduction. Authors rated this Grade C (\"possibly effective\").",
        limitations: "Very small evidence base (5 trials total); mixed trial quality." },
      { topic: "Bioavailability by chemical form", sourceId: "src-pmid-35041150", evidenceLevel: "C", studyType: "Randomized controlled trial",
        population: "Healthy young adult women", sampleSize: "61", intervention: "10-day supplementation with magnesium oxide, citrate, or carbonate (effervescent)", comparator: "Baseline / between forms",
        result: "Magnesium oxide showed a rise in both ionized and total magnesium fraction, outperforming citrate and carbonate in this specific short-term comparison — contrary to the common assumption that oxide is poorly absorbed.",
        limitations: "Small (n=61), short-term (10 days), healthy young women only — should not be generalized to other populations or read as settling the form-bioavailability question." },
    ],
    interactions: [
      { drugName: "Tetracyclines", drugClass: "Antibiotic", direction: "reduces absorption of both",
        clinicalSignificance: "Magnesium chelates with tetracyclines, reducing absorption of the antibiotic (and of magnesium).",
        evidenceLevel: "A", sourceId: "src-nih-ods-magnesium", pharmacistCheckpoint: "Separate magnesium and tetracycline dosing by at least 2 hours before or 4-6 hours after." },
      { drugName: "Fluoroquinolones", drugClass: "Antibiotic", direction: "reduces absorption of both",
        clinicalSignificance: "Magnesium chelates with fluoroquinolones, reducing antibiotic absorption and effectiveness.",
        evidenceLevel: "A", sourceId: "src-nih-ods-magnesium", pharmacistCheckpoint: "Separate magnesium and fluoroquinolone dosing — typically several hours apart per product labeling." },
      { drugName: "Levothyroxine", drugClass: "Thyroid hormone replacement", direction: "reduces absorption",
        clinicalSignificance: "Magnesium can reduce levothyroxine absorption if taken close together.",
        evidenceLevel: "B", sourceId: "src-nih-ods-magnesium", pharmacistCheckpoint: "Separate magnesium and levothyroxine dosing by at least 4 hours." },
      { drugName: "Proton pump inhibitors (PPIs)", drugClass: "Acid-suppressing medication", direction: "depletes",
        clinicalSignificance: "Long-term PPI use has been associated with hypomagnesemia (FDA safety communication).",
        evidenceLevel: "B", sourceId: "src-nih-ods-magnesium", pharmacistCheckpoint: "Consider magnesium status in patients on long-term PPI therapy." },
    ],
    productMatches: [
      { productName: "ALFA MAGNESIUM + MELATONIN 60 CAPS", chemicalForm: "Magnesium citrate + magnesium oxide blend", compoundAmount: 1400, activeAmount: 420, unit: "mg", servingSize: "2 capsules", notes: "Also contains melatonin 10 mg/2 capsules, per the product's own ingredient text." },
      { productName: "ALFA MAGNESIUM + VITAMIN B6", chemicalForm: "Magnesium oxide", compoundAmount: 500, activeAmount: 300, unit: "mg", servingSize: "1 capsule", notes: "Also contains vitamin B6 50 mg/capsule, per the product's own ingredient text." },
      { productName: "ALFA MAGNESIUM CITRATE 60 CAPS", chemicalForm: "Magnesium citrate + magnesium oxide blend", compoundAmount: 1400, activeAmount: 420, unit: "mg", servingSize: "2 capsules", notes: "Also contains L-taurine 150 mg/2 capsules, per the product's own ingredient text." },
      { productName: "ALFA MAGNESIUM GLYCINATE 2500mg 90CAPS", chemicalForm: "Magnesium glycinate", compoundAmount: 2500, activeAmount: 350, unit: "mg", servingSize: "", notes: "" },
      { productName: "Mason Natural MAGNESIUM CITRATE 250MG 60 SOFTGELS", chemicalForm: "Magnesium citrate", compoundAmount: 250, activeAmount: "", unit: "mg", servingSize: "", notes: "Source ingredient text does not separately state an elemental amount." },
      { productName: "Mason Natural Magnesium Gluconate 550mg 100tab", chemicalForm: "Magnesium gluconate", compoundAmount: 500, activeAmount: 30, unit: "mg", servingSize: "", notes: "Product name states 550 mg; the product's own ingredient text states \"30 mg elemental magnesium (from 500 mg magnesium gluconate)\" — the ingredient-text figures are used here, as given, not reconciled with the name." },
      { productName: "Mason Natural MAGNESIUM GLYCINATE with BIOPERINE 60 CAPSULES", chemicalForm: "Magnesium glycinate", compoundAmount: 240, activeAmount: "", unit: "mg", servingSize: "", notes: "Also contains BioPerine 2 mg, per the product's own ingredient text." },
      { productName: "Mason Natural Calcium Magnesium Zinc100tab", chemicalForm: "", compoundAmount: 134, activeAmount: "", unit: "mg", servingSize: "", notes: "Combination product; also linked under Calcium. Source text states \"Magnesium 134 mg\" without naming a specific compound." },
      { productName: "ALFA Calcium Magnesium Zinc + Vit.d", chemicalForm: "", compoundAmount: 133, activeAmount: "", unit: "mg", servingSize: "1 caplet", notes: "Combination product; also linked under Calcium and Vitamin D. Source text states \"Mg 133 mg\" without naming a specific compound." },
    ],
  },
  {
    id: "calcium", categoryId: "calcium", name: "Calcium", commonName: "Calcium", scientificName: "",
    description: "Calcium is a mineral required for bone and teeth structure, muscle contraction, nerve transmission, and blood clotting.",
    physiologicalRole: "Primary structural mineral of bone and teeth; required for muscle contraction, nerve signaling, vascular contraction/vasodilation, and blood clotting.",
    clinicalUses: "Prevention/treatment of calcium deficiency; adjunct in bone-health management, typically combined with vitamin D.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Adult UL is 2,000-2,500 mg/day depending on age (NIH ODS). High supplemental calcium intake has been raised as a possible cardiovascular risk factor in some (not all) studies; evidence is mixed.",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "What calcium salt is this (carbonate vs. citrate) and does the patient have normal stomach acid (relevant to carbonate absorption)?",
      "Is the patient on levothyroxine, a bisphosphonate, a tetracycline, or a fluoroquinolone?",
      "Is the total elemental calcium dose being split (≤500-600 mg elemental per dose) for better absorption?",
      "Is vitamin D being taken alongside it?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: the primary structural mineral in bone/teeth, also essential for muscle contraction, nerve signaling, and blood clotting.",
      "Main role: skeletal structure and mineralization, plus core neuromuscular and cardiovascular functions.",
      "Why people use it: bone-health support, often combined with vitamin D, especially for people with low dietary intake.",
      "Formulation distinction: calcium carbonate (40% elemental, needs stomach acid/food) vs. calcium citrate (21% elemental, absorbed well with or without food, and preferred in patients with reduced stomach acid or after bariatric surgery).",
      "Safety point: fracture-prevention evidence for calcium (with or without vitamin D) is genuinely mixed across large meta-analyses — do not present it as settled.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim calcium supplementation reliably prevents fractures — large meta-analyses disagree with each other on this.",
      "Do not claim calcium carbonate and calcium citrate are interchangeable at the same elemental dose without noting the absorption/food-timing difference.",
      "Do not claim high-dose calcium supplementation is risk-free — a cardiovascular risk signal has been raised in some studies (evidence mixed, not settled).",
    ].join("\n"),
    absorptionTimingNotes: [
      "Calcium carbonate requires stomach acid for absorption — best taken WITH food; may be poorly absorbed on an empty stomach or in patients on acid-suppressing therapy.",
      "Calcium citrate is absorbed well with or without food, and is generally preferred for patients with reduced stomach acid (e.g. long-term PPI use) or after bariatric surgery — supported by a randomized crossover trial in gastric bypass patients (see linked evidence).",
      "The body absorbs elemental calcium most efficiently in doses of about 500-600 mg or less at a time — splitting a larger daily total into two or more doses is standard practice (NIH ODS).",
    ].join("\n"),
    repTakeawayQuestions: [
      "Carbonate or citrate — and does that match this patient's stomach-acid status?",
      "Is the daily elemental calcium dose split into ≤500-600 mg servings?",
      "Is vitamin D being taken alongside it?",
      "Any bisphosphonate, levothyroxine, tetracycline, or fluoroquinolone use to space out?",
    ].join("\n"),
    repTakeaway30Second: "Calcium is the primary structural mineral in bone, and also essential for muscle, nerve, and clotting function. The two common supplemental forms differ in real, practical ways: carbonate has more elemental calcium per tablet but needs stomach acid and food to absorb well, while citrate absorbs with or without food and is often preferred for patients with reduced stomach acid. Large trials genuinely disagree on whether supplementation reduces fracture risk — some show a real benefit, others show none — so this is positioned as a bone-health-support product taken alongside vitamin D, not a guaranteed fracture-prevention product.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "calcium-form-carbonate", formName: "Calcium carbonate", chemicalName: "Calcium carbonate", formType: "chemical form",
        metabolicNotes: "About 40% elemental calcium by weight; requires stomach acid for optimal absorption — best taken with food.",
        evidenceComparison: "In gastric-bypass patients, calcium citrate showed significantly higher absorption than calcium carbonate (see linked evidence) — carbonate's dependence on stomach acid is the likely mechanism.",
        sourceIds: "src-nih-ods-calcium,src-pmid-19437082" },
      { id: "calcium-form-citrate", formName: "Calcium citrate", chemicalName: "Calcium citrate", formType: "chemical form",
        metabolicNotes: "About 21% elemental calcium by weight; absorbed well with or without food, generally preferred with reduced stomach acid (e.g. long-term PPI use, achlorhydria) or after bariatric surgery.",
        evidenceComparison: "Showed significantly higher absorption than calcium carbonate in gastric-bypass patients (see linked evidence).",
        sourceIds: "src-nih-ods-calcium,src-pmid-19437082" },
    ],
    evidence: [
      { topic: "Fracture prevention", sourceId: "src-pmid-29279934", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Community-dwelling older adults", sampleSize: "51,145 (33 RCTs)", intervention: "Calcium, vitamin D, or both", comparator: "Placebo/no treatment",
        result: "No significant association between calcium (alone or with vitamin D) and reduced risk of hip, vertebral, nonvertebral, or total fractures.",
        limitations: "Heterogeneous doses/populations; conflicts with the 2015 NOF and 2007 Lancet meta-analyses below." },
      { topic: "Fracture prevention (combined with vitamin D)", sourceId: "src-pmid-26510847", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Community-dwelling and institutionalized middle-aged to older adults", sampleSize: "30,970 (8 RCTs)", intervention: "Calcium + vitamin D", comparator: "Placebo/no treatment",
        result: "15% reduction in total fractures and 30% reduction in hip fractures with combined supplementation.",
        limitations: "Relied partly on Women's Health Initiative subgroup data; conflicts with the 2017 JAMA meta-analysis above." },
      { topic: "Fracture prevention (dose-response)", sourceId: "src-pmid-17720017", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Adults aged 50 and older", sampleSize: "63,897 (29 RCTs)", intervention: "Calcium, alone or with vitamin D", comparator: "Placebo/no treatment",
        result: "12% overall reduction in fracture risk; effect was larger (24%) in trials with high compliance, and better with calcium doses ≥1,200 mg/day plus vitamin D ≥800 IU/day.",
        limitations: "Older meta-analysis; more recent, larger trials above have found null results, so this should be read alongside them, not in isolation." },
      { topic: "Absorption: calcium citrate vs. carbonate", sourceId: "src-pmid-19437082", evidenceLevel: "B", studyType: "Randomized controlled crossover trial",
        population: "Post-Roux-en-Y gastric bypass patients", sampleSize: "18", intervention: "Calcium citrate", comparator: "Calcium carbonate",
        result: "Calcium citrate produced significantly higher serum calcium peak and AUC, and a greater PTH suppression, than calcium carbonate.",
        limitations: "Small trial (n=18) restricted to gastric bypass patients — should not be generalized to patients with normal stomach acid without qualification, though the underlying acid-dependence mechanism is well established." },
    ],
    interactions: [
      { drugName: "Levothyroxine", drugClass: "Thyroid hormone replacement", direction: "reduces absorption",
        clinicalSignificance: "Calcium binds levothyroxine in the gut, reducing its absorption and effectiveness.",
        evidenceLevel: "A", sourceId: "src-nih-ods-calcium", pharmacistCheckpoint: "Separate calcium and levothyroxine dosing by at least 4 hours." },
      { drugName: "Tetracyclines", drugClass: "Antibiotic", direction: "reduces absorption of both",
        clinicalSignificance: "Calcium chelates with tetracyclines, reducing absorption of the antibiotic.",
        evidenceLevel: "A", sourceId: "src-nih-ods-calcium", pharmacistCheckpoint: "Separate calcium and tetracycline dosing by at least 2 hours before or 4-6 hours after." },
      { drugName: "Fluoroquinolones", drugClass: "Antibiotic", direction: "reduces absorption of both",
        clinicalSignificance: "Calcium chelates with fluoroquinolones, reducing antibiotic absorption and effectiveness.",
        evidenceLevel: "A", sourceId: "src-nih-ods-calcium", pharmacistCheckpoint: "Separate calcium and fluoroquinolone dosing — typically several hours apart per product labeling." },
      { drugName: "Bisphosphonates", drugClass: "Bone-resorption inhibitor", direction: "reduces absorption",
        clinicalSignificance: "Calcium significantly reduces bisphosphonate absorption if taken together.",
        evidenceLevel: "A", sourceId: "src-nih-ods-calcium", pharmacistCheckpoint: "Bisphosphonates should be taken well before calcium (per product labeling, often 30-60 minutes before any food/supplement)." },
      { drugName: "Thiazide diuretics", drugClass: "Diuretic", direction: "interacts",
        clinicalSignificance: "Thiazides reduce urinary calcium excretion; combined with calcium (and vitamin D), this raises the risk of hypercalcemia.",
        evidenceLevel: "B", sourceId: "src-nih-ods-calcium", pharmacistCheckpoint: "Watch for hypercalcemia symptoms in thiazide users taking calcium supplements." },
    ],
    productMatches: [
      { productName: "Mason Natural Calcium 600MG 100tab", chemicalForm: "Calcium carbonate", compoundAmount: 600, activeAmount: "", unit: "mg", servingSize: "", notes: "" },
      { productName: "Mason Natural Calcium Citrate+vit.d3 60 Caplets", chemicalForm: "Calcium citrate", compoundAmount: 315, activeAmount: "", unit: "mg", servingSize: "", notes: "Combination product; also linked under Vitamin D." },
      { productName: "Mason Natural Calcium 500+vit D3 - Oyster Shell 60 tabs", chemicalForm: "Calcium (oyster shell source)", compoundAmount: 500, activeAmount: "", unit: "mg", servingSize: "", notes: "Combination product; also linked under Vitamin D. Source text does not name the specific calcium compound beyond \"oyster shell\"." },
      { productName: "Mason Natural Chewable Calcium 600 + Vitamin D3 100tab", chemicalForm: "", compoundAmount: 600, activeAmount: "", unit: "mg", servingSize: "", notes: "Combination product; also linked under Vitamin D. Source text states \"Calcium 600 mg\" without naming a specific compound." },
      { productName: "Mason Natural Calcium Magnesium Zinc100tab", chemicalForm: "", compoundAmount: 334, activeAmount: "", unit: "mg", servingSize: "", notes: "Combination product; also linked under Magnesium. Source text states \"Calcium 334 mg\" without naming a specific compound." },
      { productName: "ALFA Calcium Magnesium Zinc + Vit.d", chemicalForm: "", compoundAmount: 300, activeAmount: "", unit: "mg", servingSize: "1 caplet", notes: "Combination product; also linked under Magnesium and Vitamin D. Source text states \"Ca 300 mg\" without naming a specific compound." },
    ],
  },
];

let phase1CategoriesSeedChecked = false;
const ensurePhase1CategoriesSeeded = singleFlight(async function ensurePhase1CategoriesSeeded() {
  if (phase1CategoriesSeedChecked) return;
  // Self-sufficient, same reasoning as the other ensure* functions above —
  // needs RecallCategories to exist and the Mason/ALFA catalog rows these
  // product matches look up by name to already be there.
  await ensureRecallCategoriesSeeded();
  await ensureRecallB12Seeded();
  await ensureB12ProductDataSeeded();
  await ensureOurProductsMasterDataSeeded();
  const today = new Date().toISOString().slice(0, 10);

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE1_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase1CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE1_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newFormRows = [];
  const newEvidenceRows = [];
  const newInteractionRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: def.physiologicalRole || "", clinicalUses: def.clinicalUses || "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: def.contraindications || "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "",
      lastReviewed: today, absorptionTimingNotes: def.absorptionTimingNotes || "",
      repTakeawayQuestions: def.repTakeawayQuestions || "", repTakeaway30Second: def.repTakeaway30Second || "",
    });

    for (const f of def.forms || []) {
      newFormRows.push({
        id: f.id, ingredientId: def.id, formName: f.formName, chemicalName: f.chemicalName || "", formType: f.formType || "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "",
        absorptionNotes: f.absorptionNotes || "", metabolicNotes: f.metabolicNotes || "", clinicalEvidence: "",
        evidenceComparison: f.evidenceComparison || "", documentedAdvantages: f.documentedAdvantages || "", documentedLimitations: f.documentedLimitations || "",
        sourceIds: f.sourceIds || "", lastReviewed: today,
      });
    }

    for (const e of def.evidence || []) {
      newEvidenceRows.push({
        id: `ce-${def.id}-${crypto.randomUUID()}`, ingredientId: def.id, productId: "", formId: "",
        condition: e.topic, population: e.population || "", intervention: e.intervention || "", dose: e.dose || "",
        route: e.route || "", duration: e.duration || "", comparator: e.comparator || "", outcome: e.outcome || "",
        result: e.result || "", clinicalSignificance: e.clinicalSignificance || "", evidenceLevel: e.evidenceLevel || "NOT_VERIFIED",
        studyType: e.studyType || "", sourceId: e.sourceId || "", publicationYear: "", lastReviewed: today,
        sampleSize: e.sampleSize || "", limitations: e.limitations || "",
      });
    }

    for (const i of def.interactions || []) {
      newInteractionRows.push({
        id: `di-${def.id}-${crypto.randomUUID()}`, ingredientId: def.id, drugName: i.drugName, drugClass: i.drugClass || "",
        direction: i.direction || "", mechanism: i.mechanism || "", clinicalSignificance: i.clinicalSignificance || "",
        timing: i.timing || "", evidenceLevel: i.evidenceLevel || "NOT_VERIFIED", pharmacistCheckpoint: i.pharmacistCheckpoint || "",
        sourceId: i.sourceId || "", lastReviewed: today,
      });
    }

    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newFormRows.length) await db.appendRows("RecallIngredientForms", newFormRows);
  if (newEvidenceRows.length) await db.appendRows("RecallClinicalEvidence", newEvidenceRows);
  if (newInteractionRows.length) await db.appendRows("RecallDrugInteractions", newInteractionRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase1CategoriesSeedChecked = true;
});

// ---------- Recall Phase 2: Omega-3, CoQ10, Multivitamins ----------
// Same extension pattern as Phase 1 above — no new tables, no new UI, pure
// data population for three more categories. Evidence below was looked up
// live via PubMed (see each src-pmid-* entry's pmid/doi), same rule as
// Phase 1: nothing here is typed from memory. Two well-known claims that
// didn't have a verifiable citation available in this session (the exact
// NIH ODS/NCCIH fact-sheet URLs for omega-3/CoQ10/multivitamins) were left
// out entirely rather than guessed — every source below is a real,
// PubMed-verified study or systematic review.
const PHASE2_SOURCES_SEED = [
  { id: "src-pmid-30415637", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Marine n-3 Fatty Acids and Prevention of Cardiovascular Disease and Cancer (the VITAL trial)",
    pmid: "30415637", doi: "10.1056/NEJMoa1811403", journal: "New England Journal of Medicine", publicationYear: "2018",
    url: "https://pubmed.ncbi.nlm.nih.gov/30415637/", sourceQuality: "Large nationwide RCT, n=25,871" },
  { id: "src-pmid-30415628", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Cardiovascular Risk Reduction with Icosapent Ethyl for Hypertriglyceridemia (REDUCE-IT)",
    pmid: "30415628", doi: "10.1056/NEJMoa1812792", journal: "New England Journal of Medicine", publicationYear: "2018",
    url: "https://pubmed.ncbi.nlm.nih.gov/30415628/", sourceQuality: "Multicenter RCT, n=8,179" },
  { id: "src-pmid-23203133", sourceType: "Review", sourceName: "PubMed",
    title: "Marine omega-3 phospholipids: metabolism and biological activities",
    pmid: "23203133", doi: "10.3390/ijms131115401", journal: "International Journal of Molecular Sciences", publicationYear: "2012",
    url: "https://pubmed.ncbi.nlm.nih.gov/23203133/", sourceQuality: "Narrative review" },
  { id: "src-pmid-23102888", sourceType: "Review", sourceName: "PubMed",
    title: "Stearidonic acid as a supplemental source of omega-3 polyunsaturated fatty acids to enhance status for improved human health",
    pmid: "23102888", doi: "10.1016/j.nut.2012.06.003", journal: "Nutrition", publicationYear: "2012",
    url: "https://pubmed.ncbi.nlm.nih.gov/23102888/", sourceQuality: "Narrative review" },
  { id: "src-pmid-30371340", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effects of Coenzyme Q10 on Statin-Induced Myopathy: An Updated Meta-Analysis of Randomized Controlled Trials",
    pmid: "30371340", doi: "10.1161/JAHA.118.009835", journal: "Journal of the American Heart Association", publicationYear: "2018",
    url: "https://pubmed.ncbi.nlm.nih.gov/30371340/", sourceQuality: "Meta-analysis of 12 RCTs, n=575" },
  { id: "src-pmid-25282031", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "The effect of coenzyme Q10 on morbidity and mortality in chronic heart failure: results from Q-SYMBIO: a randomized double-blind trial",
    pmid: "25282031", doi: "10.1016/j.jchf.2014.06.008", journal: "JACC: Heart Failure", publicationYear: "2014",
    url: "https://pubmed.ncbi.nlm.nih.gov/25282031/", sourceQuality: "Multicenter RCT, n=420" },
  { id: "src-pmid-15728298", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Efficacy of coenzyme Q10 in migraine prophylaxis: a randomized controlled trial",
    pmid: "15728298", doi: "10.1212/01.WNL.0000151975.03598.ED", journal: "Neurology", publicationYear: "2005",
    url: "https://pubmed.ncbi.nlm.nih.gov/15728298/", sourceQuality: "Small RCT, n=42" },
  { id: "src-pmid-12069102", sourceType: "Study", sourceName: "PubMed",
    title: "Coenzyme Q10: absorption, antioxidative properties, determinants, and plasma levels",
    pmid: "12069102", doi: "10.1080/10715760290021234", journal: "Free Radical Research", publicationYear: "2002",
    url: "https://pubmed.ncbi.nlm.nih.gov/12069102/", sourceQuality: "Placebo-controlled clinical studies (summary)" },
  { id: "src-pmid-23162860", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Multivitamins in the Prevention of Cancer in Men: The Physicians' Health Study II Randomized Controlled Trial",
    pmid: "23162860", doi: "10.1001/jama.2012.14641", journal: "JAMA", publicationYear: "2012",
    url: "https://pubmed.ncbi.nlm.nih.gov/23162860/", sourceQuality: "Large RCT, n=14,641" },
  { id: "src-pmid-36102337", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Effects of cocoa extract and a multivitamin on cognitive function: A randomized clinical trial (COSMOS-Mind)",
    pmid: "36102337", doi: "10.1002/alz.12767", journal: "Alzheimer's & Dementia", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/36102337/", sourceQuality: "Large pragmatic RCT, n=2,262" },
  { id: "src-pmid-22419320", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Antioxidant supplements for prevention of mortality in healthy participants and patients with various diseases",
    pmid: "22419320", doi: "10.1002/14651858.CD007176.pub2", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2012",
    url: "https://pubmed.ncbi.nlm.nih.gov/22419320/", sourceQuality: "Cochrane meta-analysis of 78 RCTs, n=296,707" },
];

const PHASE2_INGREDIENTS_SEED = [
  {
    id: "omega-3", categoryId: "omega-3", name: "Omega-3 (EPA/DHA)", commonName: "Fish oil (EPA/DHA)",
    scientificName: "Eicosapentaenoic acid (EPA) / Docosahexaenoic acid (DHA)",
    description: "Omega-3 polyunsaturated fatty acids are essential fats obtained primarily from marine sources (EPA, DHA) or plant sources (ALA), incorporated into cell membranes throughout the body and used as precursors for anti-inflammatory signaling molecules.",
    physiologicalRole: "Structural component of cell membranes, particularly in the retina and brain; precursor for anti-inflammatory eicosanoids and resolvins; at pharmacologic doses, lowers serum triglycerides.",
    clinicalUses: "General cardiovascular and cognitive-support supplementation; prescription-strength purified EPA is used for triglyceride-lowering in patients already on statin therapy with elevated triglycerides. Evidence for general-population cardiovascular/cancer prevention at typical OTC doses is mixed.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "REDUCE-IT (4 g/day purified EPA ethyl ester in statin-treated patients) found a higher rate of hospitalization for atrial fibrillation/flutter (3.1% vs. 2.1%) and a non-statistically-significant increase in serious bleeding (2.7% vs. 2.1%, P=0.06) versus placebo. VITAL (1 g/day mixed EPA+DHA in a general population) reported no excess bleeding or other serious adverse events at that lower dose.",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "Is the patient on an anticoagulant (warfarin, a DOAC) or an antiplatelet agent (aspirin, clopidogrel)?",
      "Is this being used for general wellness, or for a specific triglyceride-lowering indication alongside statin therapy?",
      "Does the labeled \"fish oil\" amount reflect total oil weight, or the actual EPA+DHA content? These are often very different numbers.",
      "Any known fish or shellfish allergy?",
      "Is the product a marine EPA/DHA source, or a plant-based ALA source (e.g. flaxseed) — these are not interchangeable at the same milligram dose.",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: essential polyunsaturated fats — marine EPA/DHA or plant-derived ALA — incorporated into cell membranes and involved in anti-inflammatory signaling.",
      "Main role: membrane structure (especially brain/retina) and, at higher pharmacologic doses, meaningful triglyceride-lowering.",
      "Why people use it: general cardiovascular/wellness support, or specifically to lower triglycerides alongside statin therapy.",
      "Form distinction: marine EPA/DHA (fish/krill oil) is not the same as plant-based ALA (flaxseed) — the body converts ALA to EPA/DHA very inefficiently.",
      "Safety point: the large VITAL trial found no reduction in major cardiovascular events or cancer at a general-population dose (1 g/day); a purified high-dose prescription EPA (4 g/day, REDUCE-IT) did reduce cardiovascular events in statin-treated patients with high triglycerides, but also raised atrial fibrillation risk — two very different doses and populations, not interchangeable evidence.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim a standard 1 g/day fish oil supplement will prevent heart attacks, strokes, or cancer in the general population — VITAL found no significant reduction in either composite outcome.",
      "Do not present REDUCE-IT's cardiovascular benefit as evidence for ordinary over-the-counter fish oil — that trial used a specific purified prescription-strength EPA ethyl ester at 4 g/day in a selected statin-treated, high-triglyceride population.",
      "Do not claim omega-3 supplementation is risk-free for patients on blood thinners — both a bleeding and an atrial-fibrillation signal have been reported in trials.",
      "Do not claim a plant-based ALA product (e.g. flaxseed oil) delivers the same EPA/DHA benefit as a marine fish-oil product at an equivalent milligram dose — conversion of ALA to EPA/DHA in the body is poor.",
    ].join("\n"),
    absorptionTimingNotes: [
      "Taking omega-3 supplements with a meal containing some fat improves absorption versus an empty stomach.",
      "Dietary form matters: natural triglyceride, ethyl ester, re-esterified triglyceride, and phospholipid (krill) forms are metabolized differently, and available evidence does not treat them as interchangeable (see linked Forms).",
      "ALA (plant-based) requires enzymatic conversion to EPA and especially DHA, and that conversion is inefficient in humans — a plant-based source is not a direct substitute for marine EPA/DHA milligram-for-milligram.",
    ].join("\n"),
    repTakeawayQuestions: [
      "Is this a marine EPA/DHA product or a plant-based ALA (flaxseed) product — and does the patient understand those aren't interchangeable?",
      "Is the patient on any anticoagulant or antiplatelet medication?",
      "Is the goal general wellness, or a specific triglyceride-lowering target?",
      "Does the labeled dose reflect total fish oil weight or the actual EPA+DHA content?",
    ].join("\n"),
    repTakeaway30Second: "Omega-3s are essential fats used for cell-membrane structure and anti-inflammatory signaling. Marine EPA/DHA (fish/krill oil) and plant-based ALA (flaxseed) are not interchangeable — the body converts ALA to EPA/DHA poorly. At a typical general-wellness dose (~1 g/day), the large VITAL trial found no reduction in heart attacks, strokes, or cancer; a purified prescription-strength EPA (4 g/day, REDUCE-IT) did reduce cardiovascular events in statin-treated patients with elevated triglycerides, but also increased atrial fibrillation risk — so match the evidence to the dose and population being discussed, not the ingredient name alone.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "omega3-form-marine", formName: "Marine triglyceride / ethyl ester / phospholipid forms", chemicalName: "EPA/DHA (varying esterification)", formType: "chemical form",
        metabolicNotes: "Marine omega-3 (fish/krill oil) EPA and DHA are sold in different chemical forms — natural triglyceride, ethyl ester (concentrated), re-esterified triglyceride, or phospholipid (krill) — which differ in how they're metabolized and absorbed.",
        evidenceComparison: "A 2012 review of marine omega-3 phospholipids notes that dietary form (triglyceride vs. ethyl ester vs. phospholipid) affects metabolic bioavailability, but head-to-head quantified comparisons across all forms are limited — do not present any one form as definitively best-absorbed without qualification.",
        sourceIds: "src-pmid-23203133" },
      { id: "omega3-form-ala", formName: "Plant-based ALA (alpha-linolenic acid)", chemicalName: "alpha-Linolenic acid", formType: "chemical form",
        metabolicNotes: "Found in flaxseed and other plant oils; the body must convert ALA to EPA and then DHA via a multi-step enzymatic pathway.",
        evidenceComparison: "Conversion of ALA to the longer-chain EPA and especially DHA is documented as inefficient in humans — an ALA-only product should not be presented as an equivalent source of EPA/DHA at the same milligram dose.",
        sourceIds: "src-pmid-23102888" },
    ],
    evidence: [
      { topic: "Cardiovascular disease and cancer prevention (general population)", sourceId: "src-pmid-30415637", evidenceLevel: "B", studyType: "Randomized controlled trial",
        population: "US adults, men ≥50 / women ≥55, general population (not selected for high triglycerides or cardiovascular risk)", sampleSize: "25,871", intervention: "Marine n-3 fatty acids (EPA+DHA) 1 g/day", comparator: "Placebo",
        result: "No significant reduction in major cardiovascular events (HR 0.92, 95% CI 0.80-1.06) or invasive cancer (HR 1.03, 95% CI 0.93-1.13) over a median 5.3 years. A secondary/component endpoint, total myocardial infarction, was significantly reduced (HR 0.72, 95% CI 0.59-0.90).",
        limitations: "General population not selected for elevated triglycerides or high cardiovascular risk; a fixed 1 g/day dose; the significant MI reduction was a secondary/component endpoint, not the primary composite result." },
      { topic: "Cardiovascular event reduction with prescription-strength EPA (elevated triglycerides, on statin therapy)", sourceId: "src-pmid-30415628", evidenceLevel: "A", studyType: "Randomized controlled trial",
        population: "Statin-treated patients with established cardiovascular disease or diabetes plus risk factors, triglycerides 135-499 mg/dL", sampleSize: "8,179", intervention: "Icosapent ethyl (purified EPA ethyl ester) 4 g/day", comparator: "Placebo (mineral oil)",
        result: "25% relative risk reduction in the primary composite cardiovascular endpoint (17.2% vs. 22.0%, HR 0.75, 95% CI 0.68-0.83) over a median 4.9 years. Hospitalization for atrial fibrillation/flutter was more frequent with icosapent ethyl (3.1% vs. 2.1%).",
        limitations: "A specific purified prescription-strength EPA product at a much higher dose than typical OTC fish oil, in a selected high-risk population already on statins — not generalizable to general-wellness fish oil use." },
    ],
    interactions: [
      { drugName: "Warfarin", drugClass: "Anticoagulant (vitamin K antagonist)", direction: "interacts",
        clinicalSignificance: "Omega-3 fatty acids have mild antiplatelet activity; combined with warfarin this may increase bleeding risk, and REDUCE-IT (at a much higher pharmacologic EPA dose) observed a numerical increase in serious bleeding events.",
        evidenceLevel: "B", sourceId: "src-pmid-30415628", pharmacistCheckpoint: "Monitor for bruising/bleeding signs in patients on warfarin or other anticoagulants who add omega-3 supplementation." },
      { drugName: "Antiplatelet agents (aspirin, clopidogrel)", drugClass: "Antiplatelet", direction: "interacts",
        clinicalSignificance: "Additive antiplatelet effect may increase bleeding risk when combined with omega-3 supplementation, particularly at higher pharmacologic doses.",
        evidenceLevel: "B", sourceId: "src-pmid-30415628", pharmacistCheckpoint: "Flag concurrent antiplatelet therapy, especially at higher omega-3 doses; watch for bleeding/bruising." },
    ],
    productMatches: [
      { productName: "ALFA Omega-3 Fish Oil 60 Softgels", chemicalForm: "Fish oil (EPA/DHA, esterification not specified on label)", compoundAmount: 1000, activeAmount: 300, unit: "mg", servingSize: "1 softgel", notes: "Labeled as fish oil 1,000 mg with omega-3 300 mg (EPA 180 mg + DHA 120 mg) per the product's own ingredient text (60-count label)." },
      { productName: "Mason Natural Omega-3 Fish Oil 60 Caps", chemicalForm: "Fish oil (EPA/DHA, esterification not specified on label)", compoundAmount: 1000, activeAmount: 300, unit: "mg", servingSize: "1 softgel", notes: "Labeled as fish oil 1,000 mg providing EPA 180 mg + DHA 120 mg = 300 mg omega-3, per the product's own ingredient text." },
      { productName: "ALFA Salmon Oil Omega 3 100 Softgels", chemicalForm: "Salmon oil (EPA/DHA amounts not captured)", compoundAmount: 1000, activeAmount: "", unit: "mg", servingSize: "1 softgel", notes: "Source text states salmon oil 1,000 mg/softgel; EPA/DHA amounts are listed on the label but were not captured in the product's own ingredient text." },
      { productName: "ALFA Cod Liver Oil 100 Softgels", chemicalForm: "Cod liver oil", compoundAmount: 415, activeAmount: 64, unit: "mg", servingSize: "1 softgel", notes: "Also contains Vitamin A 1,250 IU + Vitamin D 135 IU per softgel — a combination product, not a pure omega-3 source. EPA 32 mg + DHA 32 mg (64 mg total) per the product's own ingredient text." },
      { productName: "Mason Natural Cod Liver Oil 100 Softgels", chemicalForm: "Cod liver oil", compoundAmount: 415, activeAmount: "", unit: "mg", servingSize: "1 softgel", notes: "Also contains Vitamin A 1,250 IU + Vitamin D3 135 IU per softgel — a combination product, not a pure omega-3 source. Source ingredient text does not separately state an EPA/DHA amount." },
      { productName: "ALFA Omega 3.6.9 Flax Oil 1000 Mg", chemicalForm: "Alpha-linolenic acid (ALA, plant-based)", compoundAmount: 500, activeAmount: "", unit: "mg", servingSize: "1 softgel", notes: "Plant-based ALA source, not marine EPA/DHA — conversion of ALA to EPA/DHA in the body is inefficient (see linked Forms). Also contains Omega-6 (linoleic acid) 120 mg and Omega-9 (oleic acid) 150 mg per the product's own ingredient text." },
    ],
  },
  {
    id: "coq10", categoryId: "coq10", name: "Coenzyme Q10 (CoQ10)", commonName: "Ubiquinone / Ubiquinol", scientificName: "2,3-dimethoxy-5-methyl-6-decaprenyl-1,4-benzoquinone",
    description: "Coenzyme Q10 is a naturally occurring, fat-soluble compound present in nearly every cell, functioning as an electron carrier in the mitochondrial respiratory chain and as an antioxidant in its reduced (ubiquinol) form.",
    physiologicalRole: "Essential cofactor for mitochondrial ATP production (electron transport chain, Complexes I/II to III); functions as a lipid-soluble antioxidant in its reduced (ubiquinol) form.",
    clinicalUses: "Statins reduce endogenous CoQ10 synthesis via the shared mevalonate biosynthetic pathway; CoQ10 supplementation has been studied as adjunctive therapy for statin-associated muscle symptoms, chronic heart failure, and migraine prophylaxis.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Generally well tolerated in the trials reviewed here — Q-SYMBIO reported it as safe over 2 years of adjunctive use. One study found oral CoQ10 absorption rose in a dose-dependent way only up to about 200 mg/day; doses beyond that have less-established additional benefit.",
    contraindications: "", drugInteractionSummary: "See linked Drug Interactions.",
    clinicalCheckpoints: [
      "Is the patient on a statin and reporting muscle pain, weakness, cramping, or fatigue (possible statin-associated muscle symptoms)?",
      "Is this being used for a specific indication (heart failure adjunct, migraine prophylaxis, statin myopathy) or general wellness?",
      "Ubiquinone or ubiquinol — has the patient been told one is \"better absorbed,\" and is that claim actually verified?",
      "If used for heart failure, is it being positioned as an add-on to standard therapy, or (incorrectly) as a replacement?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: a fat-soluble compound that acts as an electron carrier in mitochondrial energy production and as an antioxidant in its reduced form.",
      "Main role: supports cellular energy (ATP) production; levels can be reduced by statin therapy, which shares a biosynthetic pathway with cholesterol.",
      "Why people use it: statin-associated muscle symptoms, as an adjunct in chronic heart failure, or migraine prophylaxis.",
      "Form distinction: ubiquinone (oxidized, more common, less expensive) vs. ubiquinol (reduced, marketed as better absorbed) — that absorption claim is not confirmed by a head-to-head trial reviewed here.",
      "Safety point: a meta-analysis found CoQ10 improved statin-associated muscle SYMPTOMS (pain, weakness, cramp, tiredness) but did NOT lower creatine kinase — it may help how a patient feels without changing an objective muscle-damage marker.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim CoQ10 cures or reverses statin-induced muscle damage — the meta-analysis reviewed here found symptom improvement but no change in plasma creatine kinase levels.",
      "Do not claim ubiquinol is proven better absorbed than ubiquinone — no head-to-head absorption trial is reviewed here to confirm this common marketing claim.",
      "Do not claim CoQ10 is a substitute for guideline-directed heart failure therapy — Q-SYMBIO tested it strictly as an add-on to standard therapy, not a replacement.",
      "Do not claim CoQ10 is an established migraine treatment — supporting evidence here is a single small trial (n=42), not a large or replicated body of evidence.",
    ].join("\n"),
    absorptionTimingNotes: [
      "Fat-soluble — take with a meal containing some fat to improve absorption.",
      "Oral CoQ10 absorption is dose-dependent, with one study finding increases in plasma CoQ10 up to a daily dose of about 200 mg, beyond which additional benefit is less established.",
      "Concurrent high-dose vitamin E supplementation was observed to lower plasma CoQ10 levels in at least one study — worth noting for patients stacking multiple antioxidant supplements.",
    ].join("\n"),
    repTakeawayQuestions: [
      "Is the patient on a statin and reporting muscle-related symptoms?",
      "What's the actual goal — statin-symptom relief, heart failure support, or migraine prevention?",
      "Has the patient been sold on a specific form (ubiquinol) based on an absorption claim — and do they understand that claim isn't head-to-head verified here?",
    ].join("\n"),
    repTakeaway30Second: "CoQ10 is a mitochondrial cofactor for energy production that statins can deplete, since both share a biosynthetic pathway. The best-supported use here is for statin-associated muscle symptoms — a meta-analysis of 12 RCTs found real symptom improvement (pain, weakness, cramp, tiredness) but no change in creatine kinase, so it helps how patients feel without necessarily reversing measurable muscle injury. A larger heart-failure trial (Q-SYMBIO) found CoQ10 as an add-on to standard therapy reduced major cardiovascular events and mortality. Ubiquinol's \"better absorbed\" claim over ubiquinone is common marketing, not something confirmed by a head-to-head trial reviewed here.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "coq10-form-ubiquinone", formName: "Ubiquinone (oxidized form)", chemicalName: "Ubiquinone", formType: "chemical form",
        metabolicNotes: "The oxidized form; more common and typically less expensive. Oral absorption is dose-dependent, with one study finding increases up to roughly a 200 mg/day dose.",
        evidenceComparison: "NOT_VERIFIED — no head-to-head absorption trial against ubiquinol is reviewed here.",
        sourceIds: "src-pmid-12069102" },
      { id: "coq10-form-ubiquinol", formName: "Ubiquinol (reduced form)", chemicalName: "Ubiquinol", formType: "chemical form",
        metabolicNotes: "The reduced, antioxidant-active form; marketed as better absorbed than ubiquinone, generally at a higher price point.",
        evidenceComparison: "NOT_VERIFIED — the \"better absorbed\" claim is common in marketing but is not confirmed by a head-to-head bioavailability trial reviewed here.",
        sourceIds: "src-pmid-12069102" },
    ],
    evidence: [
      { topic: "Statin-associated muscle symptoms", sourceId: "src-pmid-30371340", evidenceLevel: "B", studyType: "Systematic review and meta-analysis",
        population: "Statin-treated patients reporting muscle-related symptoms", sampleSize: "575 (12 RCTs; 294 CoQ10 / 281 placebo)", intervention: "Oral CoQ10 supplementation", comparator: "Placebo",
        result: "CoQ10 significantly improved muscle pain, weakness, cramp, and tiredness scores versus placebo, but did not significantly reduce plasma creatine kinase levels.",
        limitations: "Relatively small pooled sample (575 patients across 12 trials); symptom scores are subjective outcomes, and the lack of CK change means an objective muscle-injury marker was unaffected." },
      { topic: "Chronic heart failure — morbidity and mortality", sourceId: "src-pmid-25282031", evidenceLevel: "A", studyType: "Randomized controlled trial (Q-SYMBIO)",
        population: "Patients with moderate to severe chronic heart failure, on standard therapy", sampleSize: "420", intervention: "CoQ10 100 mg three times daily (300 mg/day) as an add-on to standard therapy, for 2 years", comparator: "Placebo",
        result: "Major adverse cardiovascular events occurred in 15% of the CoQ10 group vs. 26% of the placebo group (HR 0.50, 95% CI 0.32-0.80). Cardiovascular mortality (9% vs. 16%) and all-cause mortality (10% vs. 18%) were both significantly lower with CoQ10.",
        limitations: "Tested strictly as an add-on to standard heart-failure therapy, not as a replacement; short-term (16-week) functional endpoints (NYHA class, 6-minute walk, NT-proBNP) did not show significant change — only the long-term (2-year) outcome did." },
      { topic: "Migraine prophylaxis", sourceId: "src-pmid-15728298", evidenceLevel: "C", studyType: "Randomized controlled trial",
        population: "Adult migraine patients", sampleSize: "42", intervention: "CoQ10 100 mg three times daily (300 mg/day)", comparator: "Placebo",
        result: "CoQ10 was superior to placebo for attack frequency, headache-days, and days-with-nausea by the third treatment month; the 50%-responder rate was 47.6% for CoQ10 vs. 14.4% for placebo (number-needed-to-treat: 3).",
        limitations: "Small single trial (n=42) — should not be presented as an established, widely-replicated migraine therapy." },
    ],
    interactions: [
      { drugName: "Statins (HMG-CoA reductase inhibitors)", drugClass: "Lipid-lowering agent", direction: "interacts",
        clinicalSignificance: "Statins inhibit the same biosynthetic pathway (mevalonate pathway) used to produce both cholesterol and endogenous CoQ10, which can lower circulating CoQ10 levels — the rationale examined in trials of CoQ10 for statin-associated muscle symptoms.",
        evidenceLevel: "B", sourceId: "src-pmid-30371340", pharmacistCheckpoint: "This is the core rationale for CoQ10 supplementation in statin users reporting muscle symptoms." },
    ],
    productMatches: [
      { productName: "ALFA Co Q-10 100mg 30 Softgels", chemicalForm: "Ubiquinone", compoundAmount: 100, activeAmount: "", unit: "mg", servingSize: "1 softgel", notes: "Labeled as CoQ10 100 mg (ubiquinone) per softgel, per the product's own ingredient text." },
    ],
  },
  {
    id: "multivitamins", categoryId: "multivitamins", name: "Multivitamin / Multimineral", commonName: "Multivitamin", scientificName: "",
    description: "Multivitamin/multimineral products combine multiple vitamins and minerals — typically at levels near the Recommended Dietary Allowance — into a single daily supplement intended to fill dietary gaps rather than treat a specific diagnosed deficiency.",
    physiologicalRole: "Provides a combination of essential micronutrients, each with its own physiological role — see the individual nutrient categories in this Recall module (Vitamin D, Vitamin C, Calcium, Magnesium, B12, etc.) for ingredient-specific detail.",
    clinicalUses: "General nutritional supplementation for individuals with dietary gaps; studied at a population level for cancer prevention and cognitive protection in older adults.",
    evidenceSummary: "See linked Clinical Evidence records for topic-specific evidence; this field intentionally does not summarize into a single verdict.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Individual formulations vary widely in composition and dose — always check the specific product's own label for actual nutrient amounts rather than assuming a standard formula. A large Cochrane review of SINGLE-nutrient antioxidant supplements (beta-carotene, vitamin A, vitamin C, vitamin E, selenium) found beta-carotene and vitamin E significantly increased all-cause mortality in trials with low risk of bias — relevant context when a multivitamin contains these at higher-than-RDA doses.",
    contraindications: "", drugInteractionSummary: "This category is a combination product — see each contained nutrient's own category page (e.g. Vitamin D, Calcium, Magnesium, Vitamin C, B12) for nutrient-specific drug interactions.",
    clinicalCheckpoints: [
      "Does this patient actually have a dietary gap a multivitamin would fill, or a specific single-nutrient deficiency that needs targeted (not combination) treatment?",
      "Is this an iron-containing or iron-free formulation — does the patient's iron status (age, sex, menstrual status) make one more appropriate than the other?",
      "Does the product contain vitamin A, vitamin E, or beta-carotene at doses meaningfully above the RDA — relevant given the Cochrane mortality signal for these specific antioxidants at supplemental doses?",
      "Is the patient already taking single-nutrient supplements that could result in double-dosing when combined with a multivitamin?",
    ].join("\n"),
    repQuickTakeaway: [
      "What it is: a combination product bundling multiple vitamins/minerals, usually near RDA levels, into one daily dose.",
      "Main role: fills general dietary gaps rather than treating a specific diagnosed deficiency — for that, single-nutrient products are usually more appropriate.",
      "Why people use it: general nutritional insurance, especially with limited dietary variety.",
      "Formulation distinction: iron-containing vs. iron-free — iron-free formulas are commonly chosen for men and postmenopausal women who don't need supplemental iron, to avoid unnecessary iron accumulation.",
      "Evidence point: in the Physicians' Health Study II (male physicians), a daily multivitamin modestly reduced total cancer incidence; in COSMOS-Mind (older adults), a daily multivitamin-mineral modestly improved global cognition, memory, and executive function over 3 years versus placebo.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim a multivitamin is a substitute for treating a diagnosed, specific single-nutrient deficiency — it's a general supplement, not targeted therapy.",
      "Do not overstate the PHS-II cancer-prevention finding — it was in male physicians specifically, the effect was modest, and there was no significant effect on prostate or colorectal cancer specifically, or on cancer mortality.",
      "Do not claim all multivitamins are proven to protect cognition — COSMOS-Mind's benefit is one large trial, not a settled consensus, and it did not test every commercial multivitamin formulation.",
      "Do not claim antioxidant vitamins in a multivitamin are automatically safe at any dose — the Cochrane review found real mortality signals for beta-carotene and vitamin E at supplemental doses when taken as standalone antioxidant supplements.",
    ].join("\n"),
    absorptionTimingNotes: [
      "Fat-soluble vitamins in the formulation (A, D, E, K, if present) are better absorbed when taken with a meal containing some fat.",
      "Iron (if present) is better absorbed on an empty stomach or with vitamin C, but is also more likely to cause GI upset that way — many patients take iron-containing multivitamins with food specifically to improve tolerance, at some cost to absorption.",
    ].join("\n"),
    repTakeawayQuestions: [
      "Is there an actual dietary gap here, or a specific deficiency that needs targeted treatment instead?",
      "Iron-containing or iron-free — does that match this patient's actual iron needs?",
      "Is the patient stacking this with other single-nutrient supplements that could cause double-dosing?",
    ].join("\n"),
    repTakeaway30Second: "A multivitamin bundles multiple nutrients, usually near RDA levels, to cover general dietary gaps — it's not targeted therapy for a diagnosed deficiency. Two large trials give real, if modest, supportive evidence: PHS-II found a small reduction in total cancer in male physicians, and COSMOS-Mind found a modest cognitive benefit in older adults over 3 years. But a separate Cochrane review is an important caution: some individual antioxidant vitamins (beta-carotene, vitamin E) increased mortality in trials as STANDALONE high-dose supplements — so a multivitamin's actual nutrient doses matter, and this isn't a \"more vitamins is always safer\" story.",
    lastReviewed: new Date().toISOString().slice(0, 10),
    forms: [
      { id: "multivitamin-form-iron-free", formName: "Iron-free formulation", chemicalName: "", formType: "formulation",
        metabolicNotes: "Formulated without supplemental iron; commonly chosen for men and postmenopausal women, who typically do not need extra dietary iron and are the population most often warned to avoid accidental iron overload.",
        evidenceComparison: "NOT_VERIFIED — this file does not review a head-to-head outcomes trial comparing iron-containing vs. iron-free multivitamin formulations; the iron-free-for-men/postmenopausal-women convention reflects standard clinical/nutritional practice rather than a specific trial finding.",
        sourceIds: "" },
      { id: "multivitamin-form-iron-containing", formName: "Iron-containing formulation", chemicalName: "", formType: "formulation",
        metabolicNotes: "Formulated with supplemental iron; typically intended for populations with higher iron needs (e.g. premenopausal/menstruating women).",
        evidenceComparison: "NOT_VERIFIED — see the iron-free formulation note.",
        sourceIds: "" },
    ],
    evidence: [
      { topic: "Total cancer prevention (men)", sourceId: "src-pmid-23162860", evidenceLevel: "B", studyType: "Randomized controlled trial (Physicians' Health Study II)",
        population: "14,641 male US physicians aged 50+ (mean age 64.3)", sampleSize: "14,641", intervention: "Daily multivitamin", comparator: "Placebo",
        result: "Daily multivitamin use was associated with a statistically significant reduction in total cancer incidence (HR 0.92, 95% CI 0.86-0.998) over a median 11.2 years. No significant effect was found on prostate cancer, colorectal cancer, other site-specific cancers, or cancer mortality specifically.",
        limitations: "Male physicians only — not generalizable to women or non-physician populations; the overall effect size, while statistically significant, was modest." },
      { topic: "Cognitive function in older adults", sourceId: "src-pmid-36102337", evidenceLevel: "B", studyType: "Randomized controlled trial (COSMOS-Mind)",
        population: "Older US adults, mean age 73, 60% women", sampleSize: "2,262", intervention: "Daily multivitamin-mineral supplement, 3 years", comparator: "Placebo",
        result: "Daily multivitamin-mineral supplementation produced a statistically significant benefit on global cognition (mean z-score difference 0.07, 95% CI 0.02-0.12) versus placebo, with benefits also seen for memory and executive function; the effect was more pronounced in participants with a history of cardiovascular disease.",
        limitations: "89% non-Hispanic White participants — findings may not generalize to more diverse populations; a companion arm of the same trial (cocoa extract) showed no cognitive benefit, underscoring that not every supplement in this trial worked." },
      { topic: "All-cause mortality — single-nutrient antioxidant supplements", sourceId: "src-pmid-22419320", evidenceLevel: "A", studyType: "Systematic review and meta-analysis (Cochrane)",
        population: "Healthy participants and patients with various diseases, mean age 63, across 78 trials", sampleSize: "296,707", intervention: "Beta-carotene, vitamin A, vitamin C, vitamin E, or selenium (standalone antioxidant supplements, not necessarily as part of a multivitamin)", comparator: "Placebo/no intervention",
        result: "In trials with low risk of bias, antioxidant supplements overall significantly increased mortality (RR 1.04, 95% CI 1.01-1.07). Beta-carotene (RR 1.05) and vitamin E (RR 1.03) significantly increased mortality; vitamin A, vitamin C, and selenium did not show a significant mortality effect.",
        limitations: "This review evaluated STANDALONE single-nutrient antioxidant supplements, often at doses higher than typically found in a multivitamin — it should not be read as a direct verdict on multivitamin/multimineral products, but is relevant context for antioxidant-heavy formulations." },
    ],
    interactions: [],
    productMatches: [
      { productName: "ALFA Multivitamins GUMMIES Adult", chemicalForm: "Multivitamin/mineral blend, iron-free, gummy form", compoundAmount: "", activeAmount: "", unit: "", servingSize: "", notes: "Contains Vitamin A, C, D, E, niacin, B6, folate, B12, biotin, pantothenic acid, sodium, and inositol per the product's own ingredient text; does not contain iron." },
      { productName: "Mason Natural Daily Multi Vitamins Iron Free 100 Tabs", chemicalForm: "Multivitamin/mineral blend, iron-free, caplet form", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 caplet", notes: "Contains Vitamin A, C, D3, E, B1, B2, niacin, B6, folate, B12, pantothenic acid, and calcium per the product's own ingredient text; explicitly iron-free per product name." },
    ],
  },
];

let phase2CategoriesSeedChecked = false;
const ensurePhase2CategoriesSeeded = singleFlight(async function ensurePhase2CategoriesSeeded() {
  if (phase2CategoriesSeedChecked) return;
  // Self-sufficient, same reasoning as ensurePhase1CategoriesSeeded above.
  await ensureRecallCategoriesSeeded();
  await ensureRecallB12Seeded();
  await ensureB12ProductDataSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  const today = new Date().toISOString().slice(0, 10);

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE2_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase2CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE2_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newFormRows = [];
  const newEvidenceRows = [];
  const newInteractionRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: def.physiologicalRole || "", clinicalUses: def.clinicalUses || "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: def.contraindications || "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "",
      lastReviewed: today, absorptionTimingNotes: def.absorptionTimingNotes || "",
      repTakeawayQuestions: def.repTakeawayQuestions || "", repTakeaway30Second: def.repTakeaway30Second || "",
    });

    for (const f of def.forms || []) {
      newFormRows.push({
        id: f.id, ingredientId: def.id, formName: f.formName, chemicalName: f.chemicalName || "", formType: f.formType || "chemical form",
        compoundAmount: "", activeAmount: "", unit: "", conversionRequired: "",
        absorptionNotes: f.absorptionNotes || "", metabolicNotes: f.metabolicNotes || "", clinicalEvidence: "",
        evidenceComparison: f.evidenceComparison || "", documentedAdvantages: f.documentedAdvantages || "", documentedLimitations: f.documentedLimitations || "",
        sourceIds: f.sourceIds || "", lastReviewed: today,
      });
    }

    for (const e of def.evidence || []) {
      newEvidenceRows.push({
        id: `ce-${def.id}-${crypto.randomUUID()}`, ingredientId: def.id, productId: "", formId: "",
        condition: e.topic, population: e.population || "", intervention: e.intervention || "", dose: e.dose || "",
        route: e.route || "", duration: e.duration || "", comparator: e.comparator || "", outcome: e.outcome || "",
        result: e.result || "", clinicalSignificance: e.clinicalSignificance || "", evidenceLevel: e.evidenceLevel || "NOT_VERIFIED",
        studyType: e.studyType || "", sourceId: e.sourceId || "", publicationYear: "", lastReviewed: today,
        sampleSize: e.sampleSize || "", limitations: e.limitations || "",
      });
    }

    for (const i of def.interactions || []) {
      newInteractionRows.push({
        id: `di-${def.id}-${crypto.randomUUID()}`, ingredientId: def.id, drugName: i.drugName, drugClass: i.drugClass || "",
        direction: i.direction || "", mechanism: i.mechanism || "", clinicalSignificance: i.clinicalSignificance || "",
        timing: i.timing || "", evidenceLevel: i.evidenceLevel || "NOT_VERIFIED", pharmacistCheckpoint: i.pharmacistCheckpoint || "",
        sourceId: i.sourceId || "", lastReviewed: today,
      });
    }

    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newFormRows.length) await db.appendRows("RecallIngredientForms", newFormRows);
  if (newEvidenceRows.length) await db.appendRows("RecallClinicalEvidence", newEvidenceRows);
  if (newInteractionRows.length) await db.appendRows("RecallDrugInteractions", newInteractionRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase2CategoriesSeedChecked = true;
});

// ---------- Recall Phase 3: Sleep / Stress / Mood anchor (Melatonin,
// Valerian, Ashwagandha) ----------
// The "sleep-stress-mood" category (RECALL_CATEGORIES_SEED) and its real,
// sourced competitor rows (COMPETITOR_MASTER_SEED.newProducts, tagged
// categoryId: "sleep-stress-mood" — three Ashwagandha brands, one 5-HTP, one
// Melatonin) already existed with nothing anchoring them: the auto-link step
// in ensureCompetitorMasterDataSeeded only links a category's competitor
// rows once at least one of our own products is linked into that category
// via RecallIngredients + RecallProductIngredients, and no such link existed
// for this category. This phase adds exactly that missing anchor. Unlike
// Phase 1/2, these three ingredients were NOT researched live via PubMed in
// this pass, so — matching this app's own "never type clinical content from
// memory" rule — no clinicalUses/evidenceSummary/precautions/interactions/
// forms are populated here; every field beyond name/commonName/
// scientificName/description/evidenceLevel is left blank and evidenceLevel
// is NOT_VERIFIED, the same honest-gap convention used everywhere else in
// Recall.
const PHASE3_OUR_PRODUCTS_SEED = [
  {
    // Matches the real in-stock item "Ashwagandha 2100mg 60 Caps (alfa)"
    // (seedData.js s7/s8 — two batches of the SAME product; ProductCatalog
    // is the batch-independent master list per its own schema comment
    // above, so this is one catalog entry, not two). No source URL or price
    // is available for this entry — left blank rather than invented, same
    // rule as the Selenium catalog entry above ("Price shown as 0 ... left
    // blank").
    name: "Ashwagandha 2100mg 60 Caps (alfa)",
    price: "",
    form: "Capsule",
    packSize: 60,
    ingredients: "[{\"name\": \"Ashwagandha 2100mg\", \"form\": \"\", \"amount\": \"\", \"unit\": \"\"}]",
    sourceUrl: "",
    notes: "",
  },
];

const PHASE3_INGREDIENTS_SEED = [
  {
    id: "melatonin", categoryId: "sleep-stress-mood", name: "Melatonin", commonName: "Melatonin", scientificName: "",
    description: "Melatonin is a hormone produced by the pineal gland that helps regulate the body's sleep-wake cycle.",
    evidenceLevel: "NOT_VERIFIED",
    productMatches: [
      { productName: "Mason Natural Melatonin 3mg 60 Tabs", chemicalForm: "Melatonin", compoundAmount: 3, activeAmount: "", unit: "mg", servingSize: "1 tablet", notes: "Also contains Vitamin B6 1 mg + Calcium 55 mg, per the product's own ingredient text." },
      { productName: "Mason Natural Melatonin 5mg 60 Tabs", chemicalForm: "Melatonin", compoundAmount: 5, activeAmount: "", unit: "mg", servingSize: "1 tablet", notes: "Also contains Vitamin B6 1 mg + Calcium 55 mg, per the product's own ingredient text." },
    ],
  },
  {
    id: "valerian", categoryId: "sleep-stress-mood", name: "Valerian", commonName: "Valerian root", scientificName: "",
    description: "Valerian is an herb whose root is commonly used in dietary supplements marketed for sleep support.",
    evidenceLevel: "NOT_VERIFIED",
    productMatches: [
      { productName: "Mason Natural Valerian Root 60 Cap", chemicalForm: "Valerian root", compoundAmount: 500, activeAmount: "", unit: "mg", servingSize: "1 capsule", notes: "" },
    ],
  },
  {
    id: "ashwagandha", categoryId: "sleep-stress-mood", name: "Ashwagandha", commonName: "Ashwagandha", scientificName: "Withania somnifera",
    description: "Ashwagandha is an herb (Withania somnifera) commonly used in dietary supplements marketed as an adaptogen.",
    evidenceLevel: "NOT_VERIFIED",
    productMatches: [
      { productName: "Ashwagandha 2100mg 60 Caps (alfa)", chemicalForm: "Ashwagandha", compoundAmount: 2100, activeAmount: "", unit: "mg", servingSize: "", notes: "" },
    ],
  },
];

let phase3CategoriesSeedChecked = false;
const ensurePhase3CategoriesSeeded = singleFlight(async function ensurePhase3CategoriesSeeded() {
  if (phase3CategoriesSeedChecked) return;
  // Self-sufficient, same reasoning as ensurePhase1/2CategoriesSeeded above.
  await ensureRecallCategoriesSeeded();
  await ensureRecallB12Seeded();
  await ensureB12ProductDataSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE3_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase3CategoriesSeedChecked = true; return; }

  // ---- Our products: add the missing Ashwagandha catalog entry, matched by
  // exact name so it is never duplicated on a later run ----
  const norm = (s) => String(s || "").trim().toLowerCase();
  let catalog = await db.getAllRows("ProductCatalog");
  const catalogNameSet = new Set(catalog.map((p) => norm(p.name)));
  const newCatalogRows = [];
  for (const item of PHASE3_OUR_PRODUCTS_SEED) {
    if (catalogNameSet.has(norm(item.name))) continue;
    newCatalogRows.push({
      id: `pc${crypto.randomUUID()}`, name: item.name, price: item.price,
      form: item.form, packSize: item.packSize, unitsPerDay: "",
      ingredients: item.ingredients, notes: item.notes,
      createdBy: "Recall Phase 3 product seed", createdAt: new Date().toISOString(),
      updatedBy: "", updatedAt: "",
    });
  }
  if (newCatalogRows.length) {
    await db.appendRows("ProductCatalog", newCatalogRows);
    catalog = await db.getAllRows("ProductCatalog");
  }

  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: "", contraindications: "", drugInteractionSummary: "",
      clinicalCheckpoints: "", repQuickTakeaway: "", whatNotToClaim: "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });

    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase3CategoriesSeedChecked = true;
});

// ---------- NAC / NAD / Ashwagandha (Recall Phase 4) ----------
// Same sourcing discipline as B12/Phase1/Phase2: clinical content below is
// limited to what live PubMed lookups actually returned this session (named
// PMID + what that specific paper found), never filled in from plausible-
// sounding training-knowledge detail. Where no real finding was returned
// (e.g. NAC has very little dedicated supplement-dose safety literature),
// the field is left blank with evidenceLevel "NOT_VERIFIED" rather than
// guessed.
const PHASE4_SOURCES_SEED = [
  { id: "src-pmid-33368259", sourceType: "Review", sourceName: "PubMed",
    title: "Drug interactions of natural supplements in dermatology: a review",
    pmid: "33368259", doi: "10.1111/ijd.15389", journal: "International Journal of Dermatology", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/33368259/", sourceQuality: "Narrative review" },
  { id: "src-pmid-34785186", sourceType: "Scoping review", sourceName: "PubMed",
    title: "Use of fomepizole (4-methylpyrazole) for acetaminophen poisoning: A scoping review",
    pmid: "34785186", doi: "10.1016/j.toxlet.2021.11.005", journal: "Toxicology Letters", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/34785186/", sourceQuality: "Scoping review" },
  { id: "src-pmid-42514320", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Safety and Metabolism-Related Outcomes of Oral Nicotinamide Mononucleotide Supplementation in Adults: A Systematic Review and Meta-Analysis",
    pmid: "42514320", doi: "10.3390/nu18142251", journal: "Nutrients", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42514320/", sourceQuality: "Meta-analysis of 15 RCTs (10 in safety analysis)" },
  { id: "src-pmid-37619764", sourceType: "Review", sourceName: "PubMed",
    title: "The Safety and Antiaging Effects of Nicotinamide Mononucleotide in Human Clinical Trials: an Update",
    pmid: "37619764", doi: "10.1016/j.advnut.2023.08.008", journal: "Advances in Nutrition", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/37619764/", sourceQuality: "Narrative review" },
  { id: "src-pmid-40887707", sourceType: "Systematic review", sourceName: "PubMed",
    title: "A Systematic and Ethnobotanical Review of Ashwagandha's (Withania Somnifera) Teratogenic and Abortifacient Potentials",
    pmid: "40887707", doi: "10.1002/ptr.70079", journal: "Phytotherapy Research", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/40887707/", sourceQuality: "Systematic/ethnobotanical review" },
  { id: "src-pmid-39348746", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effects of Ashwagandha (Withania Somnifera) on stress and anxiety: A systematic review and meta-analysis",
    pmid: "39348746", doi: "10.1016/j.explore.2024.103062", journal: "Explore (New York, N.Y.)", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/39348746/", sourceQuality: "Meta-analysis of 9 RCTs, n=558" },
  { id: "src-pmid-34559859", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effect of Ashwagandha (Withania somnifera) extract on sleep: A systematic review and meta-analysis",
    pmid: "34559859", doi: "10.1371/journal.pone.0257843", journal: "PLoS ONE", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/34559859/", sourceQuality: "Meta-analysis of 5 RCTs, n=400" },
];

const PHASE4_INGREDIENTS_SEED = [
  {
    id: "nac", categoryId: "nac", name: "NAC", commonName: "NAC", scientificName: "N-Acetyl-L-Cysteine",
    description: "NAC (N-Acetyl-L-Cysteine) is an acetylated form of the amino acid cysteine and a precursor to intracellular glutathione, the body's principal antioxidant.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A dermatology drug-interaction review found NAC may interfere with the concentrations of other medications used in psychiatric treatment (Hadeler & Maderal, Int J Dermatol 2020, PMID 33368259).",
    repQuickTakeaway: [
      "What it is: an acetylated form of the amino acid cysteine; replenishes intracellular glutathione.",
      "Prescription use (distinct from this supplement): standard-of-care IV/oral antidote for acetaminophen (paracetamol) overdose (Pourbagher-Shahri et al., Toxicol Lett 2021, PMID 34785186) — a different product, dose, and medical context than an OTC supplement capsule.",
      "Why people use the supplement: general antioxidant support; studied off-label in psychiatric and respiratory contexts.",
      "Safety point: a dermatology drug-interaction review found NAC may interfere with concentrations of other medications used in psychiatric treatment (PMID 33368259) — worth asking about before recommending.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient currently on any psychiatric medication? A published drug-interaction review flags a possible interaction (PMID 33368259).",
      "Make sure the patient understands this OTC supplement is not the prescription NAC protocol used for acetaminophen poisoning.",
      "No dedicated supplement-dose RCT safety review was found in this session's research — treat long-term/high-dose safety as unverified rather than assuming it is established.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not imply this supplement is an appropriate treatment for acetaminophen (paracetamol) poisoning — that is a distinct, medically-supervised antidote protocol, not this OTC product.",
      "Do not claim this product has no drug interactions — a published review found a possible interaction with psychiatric medications.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural N-Acetyl-L-Cysteine (NAC) 60 caps", chemicalForm: "N-Acetyl-L-Cysteine", compoundAmount: 500, activeAmount: "", unit: "mg", servingSize: "1 capsule", notes: "Per the product's own ingredient text." },
    ],
  },
  {
    id: "nad", categoryId: "nad", name: "NAD+", commonName: "NAD+", scientificName: "Nicotinamide Adenine Dinucleotide",
    description: "NAD+ is a coenzyme central to cellular energy metabolism. Supplements typically deliver an NAD+ precursor (such as NMN or nicotinamide riboside) rather than NAD+ itself — check the exact form on each product's label.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A 2026 systematic review and meta-analysis of 15 trials (10 contributing to safety analysis) found oral NMN supplementation at 250-2000 mg/day for 14 days to 24 weeks did not increase overall, serious, or system-specific adverse events, and did not elevate ALT/AST (Yang et al., Nutrients 2026, PMID 42514320). The same review found no significant effect on body weight, BMI, fasting glucose, HbA1c, lipid profiles, or systolic blood pressure. Most other NMN evidence remains in cell/animal models, with human long-term safety data still limited (Song et al., Adv Nutr 2023, PMID 37619764).",
    repQuickTakeaway: [
      "What it is: NAD+ is a coenzyme central to cellular energy metabolism; this product delivers NAD+ together with resveratrol (confirm the exact form on the label — most clinical data is on NMN as an NAD+ precursor, not on NAD+ directly).",
      "Safety signal: a 2026 systematic review/meta-analysis of 15 trials found short-term oral NMN supplementation (250-2000mg/day, 14 days-24 weeks) did not increase adverse events or liver enzymes (PMID 42514320).",
      "Evidence gap: that same review found no significant effect on weight, fasting glucose, HbA1c, lipids, or systolic blood pressure; most other NMN research is still cell/animal-model only, and no long-term (beyond 24 weeks) human safety data exists yet (PMID 37619764).",
    ].join("\n"),
    clinicalCheckpoints: [
      "All reviewed human trials were short-term (≤24 weeks) — there is no long-term human safety data to cite for this ingredient.",
      "Confirm which exact NAD+ precursor/form is in the product, since most clinical safety data is on NMN specifically, not NAD+ itself.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim proven long-term safety — the only systematic safety review found covers trials of 24 weeks or less.",
      "Do not claim proven anti-aging or broad metabolic benefit — the 2026 meta-analysis found no significant effect on weight, glucose, HbA1c, lipids, or blood pressure.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA NAD+ PLUS RESVERATROL 60 CAPS", chemicalForm: "NAD+ with nicotinamide ribose and resveratrol", compoundAmount: 600, activeAmount: "", unit: "mg", servingSize: "3 capsules", notes: "Per the product's own ingredient text: NAD+ 600mg + nicotinamide ribose 300mg + resveratrol 100mg per 3-capsule serving." },
    ],
  },
  {
    id: "ashwagandha-root", categoryId: "ashwagandha", name: "Ashwagandha", commonName: "Ashwagandha", scientificName: "Withania somnifera",
    description: "Ashwagandha is an adaptogenic herb from Ayurvedic medicine, most studied for stress, anxiety, and sleep.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Historical reports describe abortifacient/teratogenic effects, and WHO and some regulators have flagged concern; a 2025 systematic review found these specific historical claims rest on citation distortion without primary-source validation, and that animal/human data show no significant reproductive toxicity at human-relevant doses — but the review still concluded the evidence is inconclusive, so caution in pregnancy remains warranted (Tallon, Koturbash & Blum, Phytother Res 2025, PMID 40887707).",
    evidenceSummary: "Meta-analyses report reduced Perceived Stress Scale and Hamilton Anxiety Scale scores and serum cortisol versus placebo (9 RCTs, n=558; Arumugam et al., Explore 2024, PMID 39348746), and improved sleep quality/onset at doses ≥600mg/day for ≥8 weeks (5 RCTs, n=400; Cheah et al., PLoS One 2021, PMID 34559859).",
    repQuickTakeaway: [
      "What it is: an adaptogenic herb (Withania somnifera) from Ayurvedic medicine, most studied for stress, anxiety, and sleep.",
      "Efficacy signal: meta-analyses report reduced stress/anxiety scores and cortisol versus placebo (PMID 39348746), and improved sleep at ≥600mg/day for ≥8 weeks (PMID 34559859).",
      "Pregnancy safety: historical reports describe abortifacient/teratogenic effects and WHO/some regulators have flagged concern; a 2025 systematic review found the specific historical claims rest on citation distortion, and animal/human data show no significant reproductive toxicity at typical doses — but the review still called the evidence inconclusive, not reassuring (PMID 40887707).",
      "Adverse events: mild-to-moderate adverse events were reported in 4 of 9 RCTs in one meta-analysis (PMID 39348746); no serious adverse effects were reported in the sleep meta-analysis, but both reviews explicitly flag that long-term safety data remains limited.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient pregnant or trying to conceive? Reproductive safety evidence is inconclusive per the most recent systematic review (PMID 40887707) — flag for discussion given regulatory caution.",
      "Ask about duration of use beyond 8 weeks — safety data beyond studied trial durations is not established.",
      "Ask about any mild GI or other adverse symptoms, which were reported in a minority of trials (PMID 39348746).",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim Ashwagandha is proven safe in pregnancy — regulators have flagged concern, and the most recent systematic review called the evidence inconclusive rather than reassuring.",
      "Do not claim zero adverse effects — several RCTs in meta-analyses reported mild-to-moderate adverse events.",
      "Do not claim proven long-term safety — the reviewed trials capped out at 8 weeks in most cases.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA ASHWAGANDHA 2100MG 60 CAPS", chemicalForm: "Ashwagandha root extract", compoundAmount: 2100, activeAmount: "", unit: "mg", servingSize: "", notes: "Per the product's own ingredient text." },
    ],
  },
];

let phase4CategoriesSeedChecked = false;
const ensurePhase4CategoriesSeeded = singleFlight(async function ensurePhase4CategoriesSeeded() {
  if (phase4CategoriesSeedChecked) return;
  // Self-sufficient, same reasoning as ensurePhase1/2/3CategoriesSeeded above.
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE4_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase4CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE4_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase4CategoriesSeedChecked = true;
});

// ---------- Heart-Cardiovascular / Liver-Detox-Metabolic / Weight-Management
// (Recall Phase 5) ----------
// Same sourcing discipline as every prior phase. This batch leans into
// higher drug-interaction-risk botanicals/stimulants (per the user's stated
// priority: doctors need to know about these), so several ingredients below
// carry real, specific interaction findings rather than the thinner
// coverage NAC/NAD got (those two had very little dedicated literature).
const PHASE5_SOURCES_SEED = [
  { id: "src-pmid-17588301", sourceType: "Multicenter observational study", sourceName: "PubMed",
    title: "Safety and tolerability of prolonged-release nicotinic acid in statin-treated patients",
    pmid: "17588301", doi: "10.1185/030079907x199682", journal: "Current Medical Research and Opinion", publicationYear: "2007",
    url: "https://pubmed.ncbi.nlm.nih.gov/17588301/", sourceQuality: "Prospective multicenter study, n=1053" },
  { id: "src-pmid-12503944", sourceType: "Review", sourceName: "PubMed",
    title: "Niacin-ER and lovastatin treatment of hypercholesterolemia and mixed dyslipidemia",
    pmid: "12503944", doi: "10.1345/aph.1C161", journal: "The Annals of Pharmacotherapy", publicationYear: "2003",
    url: "https://pubmed.ncbi.nlm.nih.gov/12503944/", sourceQuality: "Narrative review" },
  { id: "src-pmid-17908423", sourceType: "Review", sourceName: "PubMed",
    title: "An examination of the bleeding complications associated with herbal supplements, antiplatelet and anticoagulant medications",
    pmid: "17908423", journal: "Journal of Dental Hygiene", publicationYear: "2007",
    url: "https://pubmed.ncbi.nlm.nih.gov/17908423/", sourceQuality: "Clinical review" },
  { id: "src-pmid-16484565", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Aged garlic extract may be safe for patients on warfarin therapy",
    pmid: "16484565", doi: "10.1093/jn/136.3.793S", journal: "The Journal of Nutrition", publicationYear: "2006",
    url: "https://pubmed.ncbi.nlm.nih.gov/16484565/", sourceQuality: "Double-blind RCT, n=48" },
  { id: "src-pmid-31978258", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Resveratrol for adults with type 2 diabetes mellitus",
    pmid: "31978258", doi: "10.1002/14651858.CD011919.pub2", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/31978258/", sourceQuality: "Cochrane systematic review, 3 RCTs" },
  { id: "src-pmid-34320173", sourceType: "Umbrella review", sourceName: "PubMed",
    title: "The effects of resveratrol supplementation in patients with type 2 diabetes, metabolic syndrome, and nonalcoholic fatty liver disease",
    pmid: "34320173", doi: "10.1093/ajcn/nqab250", journal: "American Journal of Clinical Nutrition", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/34320173/", sourceQuality: "Umbrella review of 38 meta-analyses" },
  { id: "src-pmid-31069872", sourceType: "Review", sourceName: "PubMed",
    title: "Safety and toxicity of silymarin, the major constituent of milk thistle extract: An updated review",
    pmid: "31069872", doi: "10.1002/ptr.6361", journal: "Phytotherapy Research", publicationYear: "2019",
    url: "https://pubmed.ncbi.nlm.nih.gov/31069872/", sourceQuality: "Narrative review" },
  { id: "src-pmid-17968815", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "The effect of silymarin on oral nifedipine pharmacokinetics",
    pmid: "17968815", doi: "10.1055/s-2007-990256", journal: "Planta Medica", publicationYear: "2007",
    url: "https://pubmed.ncbi.nlm.nih.gov/17968815/", sourceQuality: "Crossover RCT, n=16" },
  { id: "src-pmid-18397984", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Treatment of type 2 diabetes and dyslipidemia with the natural plant alkaloid berberine",
    pmid: "18397984", doi: "10.1210/jc.2007-2404", journal: "Journal of Clinical Endocrinology & Metabolism", publicationYear: "2008",
    url: "https://pubmed.ncbi.nlm.nih.gov/18397984/", sourceQuality: "Double-blind RCT, n=116" },
  { id: "src-pmid-39998703", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "The efficacy and safety of berberine in combination with cinnamon supplementation in patients with type 2 diabetes",
    pmid: "39998703", doi: "10.1007/s00394-025-03618-9", journal: "European Journal of Nutrition", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/39998703/", sourceQuality: "Double-blind RCT" },
  { id: "src-pmid-24635480", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Systematic review and meta-analysis of the efficacy and safety of chromium supplementation in diabetes",
    pmid: "24635480", doi: "10.1111/jcpt.12147", journal: "Journal of Clinical Pharmacy and Therapeutics", publicationYear: "2014",
    url: "https://pubmed.ncbi.nlm.nih.gov/24635480/", sourceQuality: "Meta-analysis of 25 RCTs" },
  { id: "src-pmid-14983576", sourceType: "Review", sourceName: "PubMed",
    title: "Chromium and insulin resistance",
    pmid: "14983576", journal: "Nederlands Tijdschrift voor Geneeskunde", publicationYear: "2004",
    url: "https://pubmed.ncbi.nlm.nih.gov/14983576/", sourceQuality: "Narrative review" },
  { id: "src-pmid-12126463", sourceType: "Review", sourceName: "PubMed",
    title: "The safety and efficacy of high-dose chromium",
    pmid: "12126463", journal: "Alternative Medicine Review", publicationYear: "2002",
    url: "https://pubmed.ncbi.nlm.nih.gov/12126463/", sourceQuality: "Narrative review" },
  { id: "src-pmid-36235672", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "The Safety and Efficacy of Citrus aurantium (Bitter Orange) Extracts and p-Synephrine: A Systematic Review and Meta-Analysis",
    pmid: "36235672", doi: "10.3390/nu14194019", journal: "Nutrients", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/36235672/", sourceQuality: "Meta-analysis of 18 placebo-controlled trials" },
  { id: "src-pmid-28058460", sourceType: "Government risk assessment", sourceName: "PubMed",
    title: "Risk assessment of synephrine in dietary supplements",
    pmid: "28058460", doi: "10.1007/s00103-016-2506-5", journal: "Bundesgesundheitsblatt", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/28058460/", sourceQuality: "German Federal Institute for Risk Assessment (BfR) review" },
  { id: "src-pmid-28018115", sourceType: "Case report", sourceName: "PubMed",
    title: "Dangerous dietary supplements: Garcinia cambogia-associated hepatic failure requiring transplantation",
    pmid: "28018115", doi: "10.3748/wjg.v22.i45.10071", journal: "World Journal of Gastroenterology", publicationYear: "2016",
    url: "https://pubmed.ncbi.nlm.nih.gov/28018115/", sourceQuality: "Case report" },
  { id: "src-pmid-24797657", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "IQP-GC-101 reduces body weight and body fat mass: a randomized, double-blind, placebo-controlled study",
    pmid: "24797657", doi: "10.1002/ptr.5158", journal: "Phytotherapy Research", publicationYear: "2014",
    url: "https://pubmed.ncbi.nlm.nih.gov/24797657/", sourceQuality: "Double-blind RCT, n=91" },
  { id: "src-pmid-36048508", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effects of conjugated linoleic acid and exercise on body composition and obesity",
    pmid: "36048508", doi: "10.1093/nutrit/nuac060", journal: "Nutrition Reviews", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/36048508/", sourceQuality: "Meta-analysis of 20 RCTs/crossover trials" },
  { id: "src-pmid-30604177", sourceType: "Review", sourceName: "PubMed",
    title: "Supplements with purported effects on muscle mass and strength",
    pmid: "30604177", doi: "10.1007/s00394-018-1882-z", journal: "European Journal of Nutrition", publicationYear: "2019",
    url: "https://pubmed.ncbi.nlm.nih.gov/30604177/", sourceQuality: "Narrative review" },
  { id: "src-pmid-41010525", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effect of Apple Cider Vinegar Intake on Body Composition in Humans with Type 2 Diabetes and/or Overweight",
    pmid: "41010525", doi: "10.3390/nu17183000", journal: "Nutrients", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/41010525/", sourceQuality: "Meta-analysis of 10 RCTs, n=789" },
];

const PHASE5_INGREDIENTS_SEED = [
  {
    id: "niacin", categoryId: "heart-cardiovascular", name: "Niacin (High-Dose)", commonName: "Vitamin B3 / Nicotinic Acid",
    scientificName: "Nicotinic acid",
    description: "At gram-range doses (well above the RDA amount found in multivitamins), niacin is used to raise HDL and lower triglycerides — a different use case from basic B-vitamin supplementation.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "In statin-treated patients, prolonged-release niacin up to 2000mg/day showed no evidence of hepatotoxicity or myopathy over 6 months in a 1053-patient study (Birjmohun et al., Curr Med Res Opin 2007, PMID 17588301); niacin-ER combined with lovastatin has been reviewed as having minimal myopathy/hepatotoxicity risk compared with older sustained-release niacin formulations (Yim & Chong, Ann Pharmacother 2003, PMID 12503944).",
    repQuickTakeaway: [
      "What it is: niacin (vitamin B3) at pharmacologic, gram-range doses used to raise HDL and lower triglycerides — not the same use case as a small multivitamin dose.",
      "Most common effect: flushing, reported in 40.8% of patients in a 1053-patient prolonged-release niacin study, mostly mild-to-moderate; 11.1% discontinued for flushing (Birjmohun et al., Curr Med Res Opin 2007, PMID 17588301).",
      "Combined with statins: that same study found no evidence of hepatotoxicity or myopathy over 6 months, and a separate review found niacin-ER has a better hepatotoxicity/myopathy profile than older sustained-release niacin (PMID 12503944) — but liver enzymes still warrant monitoring at these doses.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient already on a statin? Combination use has published safety data, but liver enzymes should still be monitored at gram-range niacin doses.",
      "Warn the patient about flushing before they start — it's the most common reason people stop taking it (11.1% discontinuation in the cited study), and knowing to expect it improves adherence.",
      "Confirm this is a high-dose niacin product, not confused with a routine multivitamin B3 amount — the safety profile described here applies to pharmacologic doses specifically.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim high-dose niacin is free of liver/muscle risk — the cited studies monitored for hepatotoxicity and myopathy specifically because the risk, while found to be low in these studies, is a real monitored concern at these doses.",
      "Do not claim flushing won't happen — it's the most commonly reported effect, occurring in roughly 4 in 10 patients in the cited study.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA NIACIN 500mg 60 TABS", chemicalForm: "Niacin + inositol", compoundAmount: 500, unit: "mg", servingSize: "2 tablets", notes: "Per label: niacin 500mg + inositol 100mg per tablet; labeled serving size 2 tablets/day (1000mg niacin)." },
    ],
  },
  {
    id: "garlic", categoryId: "heart-cardiovascular", name: "Garlic", commonName: "Garlic (odorless)", scientificName: "Allium sativum",
    description: "Garlic supplements are commonly used for general cardiovascular support, based on garlic's antiplatelet properties.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A dental-literature review recommends discontinuing herbal supplements including garlic 2 weeks prior to invasive surgical procedures due to bleeding-complication concerns (Spolarich & Andrews, J Dent Hyg 2007, PMID 17908423). However, a 12-week double-blind RCT of aged garlic extract in patients on warfarin found no evidence of increased bleeding risk in that specific trial (Macan et al., J Nutr 2006, PMID 16484565) — the evidence is mixed rather than uniformly alarming.",
    repQuickTakeaway: [
      "What it is: garlic oil/extract, used for general cardiovascular support based on its antiplatelet (blood-thinning) properties.",
      "Surgical caution: a dental-literature review recommends stopping garlic (along with other antiplatelet herbs) 2 weeks before invasive surgical procedures due to bleeding-complication concerns (PMID 17908423).",
      "Nuance worth knowing: a 12-week RCT specifically testing aged garlic extract alongside warfarin found no increased bleeding risk in that trial (PMID 16484565) — so the evidence isn't uniform, but the surgical-timing caution is still the standard recommendation.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on warfarin, a DOAC, or an antiplatelet drug (aspirin, clopidogrel)? Garlic's antiplatelet effect is the main interaction concern.",
      "Does the patient have any invasive procedure (surgical or dental) scheduled? The standard recommendation is to stop 2 weeks prior.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim garlic supplements are risk-free for a patient on blood thinners ahead of surgery — the standard clinical recommendation is to stop 2 weeks before any invasive procedure.",
      "Do not claim garlic definitively increases bleeding risk in every context either — one specific warfarin RCT found no increased bleeding, so the evidence is nuanced, not uniform.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Garlic (odorless) 2000 Mg 100 Softgel", chemicalForm: "Garlic oil concentrate", compoundAmount: 2000, unit: "mg", servingSize: "2 softgels", notes: "Per label: garlic oil concentrate 20mg equivalent to 2,000mg odorless garlic per 2 softgels." },
      { productName: "Mason Natural Odor Free Garlic 100cap", chemicalForm: "Garlic oil", compoundAmount: 500, unit: "mg", servingSize: "1 softgel", notes: "Per label: garlic oil 500mg (Allium sativum)." },
    ],
  },
  {
    id: "resveratrol", categoryId: "heart-cardiovascular", name: "Resveratrol", commonName: "Resveratrol", scientificName: "trans-Resveratrol",
    description: "A plant-derived polyphenol marketed for cardiovascular and antioxidant support.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A Cochrane systematic review of 3 small RCTs (50 participants total) in type 2 diabetes found no adverse events reported, but rated the evidence as very low-certainty and insufficient to evaluate safety or efficacy (Jeyaraman et al., Cochrane Database Syst Rev 2020, PMID 31978258). A broader umbrella review of 38 meta-analyses across type 2 diabetes, metabolic syndrome, and NAFLD found mostly trivial effects on cardiometabolic markers with very-low-to-low certainty evidence (Zeraattalab-Motlagh et al., Am J Clin Nutr 2021, PMID 34320173).",
    repQuickTakeaway: [
      "What it is: a plant polyphenol (found in grapes/red wine) marketed for cardiovascular and antioxidant support.",
      "Honest evidence picture: a Cochrane review of the available small trials found no adverse events reported, but called the evidence very-low-certainty and insufficient to judge safety or efficacy either way (PMID 31978258). A larger umbrella review across related conditions found mostly trivial effects with low-certainty evidence (PMID 34320173).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Set expectations accurately: current evidence does not establish a clear benefit or a clear long-term safety profile at supplement doses — this is a 'we don't know yet' ingredient, not a proven one.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim resveratrol has proven cardiovascular or antidiabetic benefits — the Cochrane review found the evidence insufficient, and a larger umbrella review found mostly trivial effects.",
      "Do not claim long-term safety has been established — the available RCTs are small and short-term.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Resveratrol 500 Mg 60 Caps", chemicalForm: "Polygonum cuspidatum extract (resveratrol)", compoundAmount: 500, unit: "mg", servingSize: "3 capsules", notes: "Per label: Polygonum cuspidatum extract 1,000mg equivalent to 500mg resveratrol per 3 capsules." },
    ],
  },
  {
    id: "milk-thistle", categoryId: "liver-detox-metabolic", name: "Milk Thistle", commonName: "Silymarin", scientificName: "Silybum marianum",
    description: "An herbal extract most commonly used for liver support, via its major active constituent silymarin.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "An updated safety review found silymarin has low drug-interaction potential and no major effect on cytochrome P450 enzymes overall, but still advises caution when co-administered with narrow-therapeutic-window drugs (Soleimani et al., Phytother Res 2019, PMID 31069872). A controlled crossover study testing silymarin against the CYP3A4 substrate nifedipine found no clinically meaningful change in nifedipine's metabolism or absorption extent in vivo, despite silibinin inhibiting CYP3A4 in vitro (Fuhr et al., Planta Med 2007, PMID 17968815).",
    precautions: "Silymarin was well tolerated in trials up to 700mg three times daily for 24 weeks, with the most common issues being mild gastrointestinal discomfort (nausea, diarrhea). One trial reported it as safe in pregnancy with no anomalies, but the review still recommends caution and more human research in pregnancy specifically (Soleimani et al., Phytother Res 2019, PMID 31069872).",
    repQuickTakeaway: [
      "What it is: an herbal extract (silymarin, from milk thistle) most commonly used for liver support.",
      "Interaction picture: generally low drug-interaction potential — an in vivo study found no clinically meaningful change to a CYP3A4 test drug's metabolism despite an in-vitro signal (PMID 17968815) — but caution is still advised with narrow-therapeutic-window drugs (PMID 31069872).",
      "Tolerability: well tolerated even at high doses (700mg three times daily for 24 weeks) in trials; mild nausea/diarrhea were the main reported issues.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on a narrow-therapeutic-window medication? General interaction risk is low, but caution is still advised for these specific drugs.",
      "Is the patient pregnant? One trial reported safety, but the review calls for more research before treating that as settled.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim milk thistle has zero drug-interaction potential — low risk is not the same as none, especially with narrow-therapeutic-window drugs.",
      "Do not claim milk thistle is definitively safe in pregnancy — only one trial reported this, and the safety review itself calls for more research.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Milk Thistle 500 mg 120 Capsules", chemicalForm: "Milk thistle extract", compoundAmount: 500, unit: "mg", servingSize: "1 capsule", notes: "Per label: milk thistle extract 500mg/capsule." },
      { productName: "Mason Natural Milk Thistle 500 Mg 60 Caps.", chemicalForm: "Milk thistle whole herb", compoundAmount: 500, unit: "mg", servingSize: "1 capsule", notes: "Per label: milk thistle whole herb 500mg." },
    ],
  },
  {
    id: "berberine", categoryId: "liver-detox-metabolic", name: "Berberine", commonName: "Berberine", scientificName: "Berberine",
    description: "A plant alkaloid studied for blood-glucose and lipid effects, mechanistically similar in outcome (though not in mechanism) to some diabetes medications.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "Because berberine itself produces clinically meaningful glucose and lipid lowering — a double-blind RCT found it significantly reduced fasting glucose, HbA1c, triglycerides, total cholesterol, and LDL-C versus placebo in type 2 diabetes (Zhang et al., J Clin Endocrinol Metab 2008, PMID 18397984), and a 2025 RCT found berberine+cinnamon significantly lowered fasting blood sugar, HbA1c, and LDL-C in type 2 diabetes (Mansour et al., Eur J Nutr 2025, PMID 39998703) — combining it with glucose-lowering or lipid-lowering medication raises a real risk of additive effects (hypoglycemia, excessive LDL lowering) that needs monitoring.",
    precautions: "Mild-to-moderate constipation was the main adverse effect reported (5 of 116 participants) in the cited RCT, otherwise well tolerated (PMID 18397984).",
    repQuickTakeaway: [
      "What it is: a plant alkaloid studied for blood-glucose and lipid-lowering effects.",
      "Why doctors need to know: because it genuinely lowers glucose and LDL — a 116-patient RCT found significant reductions in fasting glucose, HbA1c, triglycerides, and LDL-C versus placebo (PMID 18397984) — combining it with a patient's existing diabetes or cholesterol medication can add up to more lowering than expected.",
      "Tolerability: mild-to-moderate constipation was the main side effect reported (about 1 in 20 participants in the cited trial); otherwise well tolerated.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient already on a glucose-lowering medication (metformin, sulfonylurea, insulin)? Berberine's own glucose-lowering effect can stack with these — ask about symptoms of hypoglycemia.",
      "Is the patient on a statin or other lipid-lowering medication? Berberine's LDL-lowering effect was clinically significant in trials and could add to the medication's effect.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not describe berberine as having no interaction with diabetes or cholesterol medications — its own glucose- and lipid-lowering effects were large enough to be statistically significant against placebo in RCTs, which is exactly what creates the combination risk.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural BERBERINE CEYLON CINNAMON COMPLEX 60 CAPSULES", chemicalForm: "Berberine-Ceylon cinnamon complex + BioPerine", compoundAmount: 200, unit: "mg", servingSize: "1 capsule", notes: "Per label: 200mg Berberine-Ceylon Complex + 2mg BioPerine black pepper extract per capsule; exact berberine-only amount within the complex not separately stated on label." },
    ],
  },
  {
    id: "chromium", categoryId: "liver-detox-metabolic", name: "Chromium Picolinate", commonName: "Chromium", scientificName: "Chromium picolinate",
    description: "An essential trace mineral marketed for blood-sugar and metabolic support, most commonly as the picolinate form.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A meta-analysis of 25 RCTs found chromium supplementation significantly improved glycemic control (HbA1c and fasting glucose) in diabetes, with adverse-event risk not different from placebo at usual doses (Suksomboon et al., J Clin Pharm Ther 2014, PMID 24635480). Because of this real glucose-lowering effect, a separate review specifically cautions that individual type 2 diabetes patients may have an increased risk of hypoglycemic episodes when taking chromium supplements as self-medication alongside their regular diabetes treatment (Kleefstra et al., Ned Tijdschr Geneeskd 2004, PMID 14983576).",
    precautions: "A review of high-dose chromium safety notes that chromium picolinate specifically has shown DNA fragmentation (clastogenic) effects in some studies, though anecdotal reports of high-dose toxicity in humans are described as few and ambiguous; chromium does accumulate in tissue (especially kidney) with supplementation, without a demonstrated pathogenic effect in that review (Lamson & Plaza, Altern Med Rev 2002, PMID 12126463).",
    repQuickTakeaway: [
      "What it is: an essential trace mineral, most often supplemented as chromium picolinate, marketed for blood-sugar/metabolic support.",
      "Real effect, real interaction risk: a 25-RCT meta-analysis found chromium meaningfully improves glycemic control in diabetes (PMID 24635480) — which is exactly why a patient already on diabetes medication can be pushed toward hypoglycemia by adding it on their own (PMID 14983576).",
      "Adverse events overall: not different from placebo at usual doses in the meta-analysis, though a separate review flags that the picolinate form specifically has shown DNA-fragmentation effects in some lab studies, with human toxicity reports described as rare and ambiguous (PMID 12126463).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on any diabetes medication? Ask specifically — chromium's own glucose-lowering effect is real enough in trials to meaningfully add to a medication's effect and increase hypoglycemia risk if self-added without medical supervision.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim chromium picolinate is risk-free to combine with diabetes medication — the same glucose-lowering effect that makes it popular is what creates a real, published hypoglycemia-risk concern.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Chromium Picolinate 400 Mcg 100tab", chemicalForm: "Chromium picolinate + calcium", compoundAmount: 400, unit: "mcg", servingSize: "1 tablet", notes: "Per label: chromium 400mcg + calcium 92mg per tablet." },
      { productName: "Mason Natural Chromium Picolinate 200mcg 100tab", chemicalForm: "Chromium picolinate (Chromax) + calcium", compoundAmount: 200, unit: "mcg", servingSize: "1 tablet", notes: "Per label: chromium 200mcg as Chromax chromium picolinate + calcium 51mg per tablet." },
    ],
  },
  {
    id: "bitter-orange", categoryId: "weight-management", name: "Bitter Orange (Synephrine)", commonName: "Bitter Orange", scientificName: "Citrus aurantium (p-synephrine)",
    description: "A stimulant botanical (synephrine, structurally related to ephedrine/adrenaline) used in weight-management/fat-burner blends for its thermogenic effect.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A systematic review and meta-analysis of 18 placebo-controlled trials found synephrine significantly raised both systolic and diastolic blood pressure with prolonged use, with no significant weight-loss benefit (Koncz et al., Nutrients 2022, PMID 36235672). The German Federal Institute for Risk Assessment's review cites published case reports of hypertension, cardiac arrhythmia, and myocardial infarction associated with synephrine- and caffeine-containing weight-loss supplements, with effects enhanced by concurrent caffeine and physical exercise (Bakhyia et al., Bundesgesundheitsblatt 2017, PMID 28058460).",
    repQuickTakeaway: [
      "What it is: a stimulant compound (synephrine) from bitter orange, structurally related to ephedrine/adrenaline, used in fat-burner blends for its thermogenic effect.",
      "The most important safety point in this entire category: an 18-trial meta-analysis found synephrine significantly raises blood pressure with prolonged use, with no proven weight-loss benefit to offset that risk (PMID 36235672). A government risk-assessment review cites real case reports of hypertension, arrhythmia, and heart attack linked to synephrine+caffeine supplements, worsened by concurrent caffeine and exercise (PMID 28058460).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Does the patient have hypertension, a cardiac arrhythmia history, or take any stimulant or cardiovascular medication? This is the single highest-caution ingredient in the Product Expert catalog for exactly this reason.",
      "Is the patient also consuming caffeine (coffee, energy drinks, the product's own caffeine content) or exercising vigorously while taking this? Both are documented to amplify the cardiovascular effect.",
      "Does the patient take an MAOI or other sympathomimetic-interacting medication? Synephrine's adrenergic mechanism makes this a relevant question even though a specific interaction trial wasn't found in this review.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not present this as a safe, proven weight-loss aid — the best available meta-analysis found a significant blood-pressure increase and no significant weight loss.",
      "Do not minimize the cardiovascular risk — real case reports of hypertension, arrhythmia, and myocardial infarction exist in the published literature, specifically for synephrine+caffeine combination products like this one.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA ALFAHYDROXY FAT BURNER & WEIGHT CONTROL 90CAPS", chemicalForm: "Bitter orange (synephrine)", compoundAmount: 225, unit: "mg", servingSize: "3 capsules", notes: "Per label, one component of a multi-ingredient blend (chromium, bitter orange 225mg, apple cider vinegar powder 225mg, garcinia 195mg, green tea 90mg, uva ursi 90mg, cascara 90mg, caffeine 45mg, grapefruit 45mg per 3-capsule serving)." },
    ],
  },
  {
    id: "garcinia-cambogia", categoryId: "weight-management", name: "Garcinia Cambogia", commonName: "Garcinia Cambogia (HCA)", scientificName: "Garcinia gummi-gutta (hydroxycitric acid)",
    description: "A tropical fruit extract (active component hydroxycitric acid, HCA) marketed for appetite suppression and weight loss, commonly included in fat-burner blends.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A published case report documents fulminant hepatic failure requiring liver transplantation in a patient taking a Garcinia cambogia/HCA-containing weight-loss supplement — the authors note HCA is also found in weight-loss products the FDA banned in 2009 for hepatotoxicity (Lunsford et al., World J Gastroenterol 2016, PMID 28018115). This is balanced against a 12-week double-blind RCT of a Garcinia-containing blend that found modest weight/fat-mass reduction with no serious adverse events reported (Chong et al., Phytother Res 2014, PMID 24797657) — serious liver injury appears to be rare but real, not a theoretical risk.",
    repQuickTakeaway: [
      "What it is: a tropical fruit extract (hydroxycitric acid, HCA) marketed for appetite suppression, commonly found in fat-burner blends.",
      "The key safety fact for doctors: a published case report describes fulminant liver failure requiring transplantation in a patient taking an HCA-containing weight-loss supplement (PMID 28018115) — this is a rare but documented, serious outcome, not a theoretical concern.",
      "Context: a separate 91-patient RCT of a Garcinia-containing blend found modest weight loss with no serious adverse events reported over 12 weeks (PMID 24797657) — so serious liver injury appears rare, but it has happened and been published.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Does the patient have any history of liver disease, or are they on other medications metabolized by the liver? Ask specifically given the published hepatic-failure case report.",
      "Advise the patient to stop and seek care immediately for jaundice, dark urine, abdominal pain, or unusual fatigue while using any Garcinia/HCA-containing product.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim Garcinia cambogia/HCA is free of serious risk — a published case report documents liver failure requiring transplantation from an HCA-containing supplement.",
      "Do not overstate the risk as common either — the cited RCT of 91 patients reported no serious adverse events; the honest framing is 'rare but real and serious.'",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA ALFAHYDROXY FAT BURNER & WEIGHT CONTROL 90CAPS", chemicalForm: "Garcinia (HCA)", compoundAmount: 195, unit: "mg", servingSize: "3 capsules", notes: "Per label, one component of a multi-ingredient blend — see Bitter Orange entry for the full ingredient list of this product." },
      { productName: "Mason Natural Fat Burner 60 Tab", chemicalForm: "Garcinia Cambogia", compoundAmount: 500, unit: "mg", servingSize: "2 tablets", notes: "Per label, one component of a multi-ingredient blend (calcium, chromium, garcinia cambogia 500mg, griffonia seed extract/5-HTP 50mg, thermogenic herbal blend 600mg including yerba mate/guarana/green tea/green coffee/cinnamon extract, per 2-tablet serving)." },
    ],
  },
  {
    id: "cla", categoryId: "weight-management", name: "CLA (Conjugated Linoleic Acid)", commonName: "CLA", scientificName: "Conjugated linoleic acid",
    description: "A fatty acid marketed for body-composition support, often combined with exercise programs.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A meta-analysis of 20 RCTs/crossover trials found CLA combined with exercise modestly reduced body fat and insulin resistance versus exercise alone, but did not improve body weight, exercise performance, or lipid profile, and was not associated with a higher risk of adverse events (Liang et al., Nutr Rev 2023, PMID 36048508). A separate review of muscle-mass supplements explicitly rated the evidence for CLA as weak, and noted there is insufficient evidence to fully determine its safety at commonly used doses (Valenzuela et al., Eur J Nutr 2019, PMID 30604177).",
    repQuickTakeaway: [
      "What it is: a fatty acid supplement marketed for body-composition support.",
      "Honest evidence picture: combined with exercise, a 20-trial meta-analysis found modest body-fat and insulin-resistance improvements, but no effect on body weight, performance, or lipids — and no increased adverse-event risk in that analysis (PMID 36048508). A separate review rates the overall evidence for CLA as weak and says safety data is still insufficient to fully determine (PMID 30604177).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Set expectations accurately: CLA is not shown to produce weight loss on its own — only modest body-fat/insulin-resistance changes when paired with an exercise program.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim CLA causes weight loss — the cited meta-analysis found no significant effect on body weight.",
      "Do not claim CLA's safety is fully established — a review specifically flags insufficient safety data for it.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum CLA 2000 Mg 100 Softgels", chemicalForm: "Safflower oil (CLA)", compoundAmount: 2000, unit: "mg", servingSize: "2 softgels", notes: "Per label: safflower oil 2,000mg, typically 80% CLA; exact CLA amount per serving not separately stated on label." },
    ],
  },
  {
    id: "apple-cider-vinegar", categoryId: "weight-management", name: "Apple Cider Vinegar", commonName: "Apple Cider Vinegar (ACV)", scientificName: "Acetic acid (from fermented apple)",
    description: "A fermented product (primary active: acetic acid) marketed for weight management and blood-sugar support, taken here in capsule form.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A 2025 systematic review and meta-analysis of 10 RCTs (789 participants) found daily ACV intake (commonly 30mL/day for up to 12 weeks) significantly reduced body weight, BMI, and waist circumference in overweight/obese adults and those with type 2 diabetes (Castagna et al., Nutrients 2025, PMID 41010525). The trials behind this finding largely used liquid vinegar; this product is a capsule, which sidesteps the direct esophageal/dental-contact concern associated with drinking liquid vinegar, though the same acetic-acid-related GI and glycemic effects would still apply.",
    repQuickTakeaway: [
      "What it is: a capsule form of apple cider vinegar (acetic acid), marketed for weight management and blood-sugar support.",
      "Real efficacy signal: a 2025 meta-analysis of 10 RCTs (789 participants) found daily ACV intake significantly reduced body weight, BMI, and waist circumference over up to 12 weeks in overweight/obese or type 2 diabetic adults (PMID 41010525) — one of the stronger efficacy findings in this whole batch.",
      "Form matters: the classic esophageal/dental-erosion caution associated with ACV applies to drinking liquid vinegar directly — this is a capsule, which avoids that specific direct-contact risk, though GI and blood-sugar effects from the acetic acid itself would still apply.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on a diabetes medication? Acetic acid has real glycemic effects per the cited trials, so combined glucose-lowering is plausible, though a specific interaction study wasn't found in this review.",
      "If the patient is also using liquid vinegar/ACV drinks alongside this capsule, the esophageal/dental caution applies to that liquid use, not to the capsule itself.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim this capsule carries the same esophageal/dental-erosion risk as drinking liquid vinegar — that specific concern is tied to direct liquid contact, not this product's form.",
      "Do not overstate long-term safety — the cited meta-analysis covers trials of 12 weeks or less.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Apple Cider Vinegar 1000 Mg 60 Caps.", chemicalForm: "Apple cider vinegar", compoundAmount: 1000, unit: "mg", servingSize: "2 capsules", notes: "Per label: 1,000mg per serving; labeled serving size 2 capsules." },
    ],
  },
];

let phase5CategoriesSeedChecked = false;
const ensurePhase5CategoriesSeeded = singleFlight(async function ensurePhase5CategoriesSeeded() {
  if (phase5CategoriesSeedChecked) return;
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  await ensurePhase4CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE5_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase5CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE5_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase5CategoriesSeedChecked = true;
});

// ---------- Men's Health / Brain-Cognitive / Joint-Bone-Mobility
// (Recall Phase 6) ----------
// Same sourcing discipline as every prior phase. Several ingredients below
// (Horny Goat Weed, Guarana, Maca) come from the same product -- ALFA Libi
// Max, a multi-ingredient aphrodisiac blend -- split into their 3 headline
// actives per the user's explicit decision, rather than treated as one
// vague "blend" ingredient.
const PHASE6_SOURCES_SEED = [
  { id: "src-pmid-12649580", sourceType: "Clinical study", sourceName: "PubMed",
    title: "Adrenopause and dehydroepiandrosterone: pharmacological therapy versus replacement therapy",
    pmid: "12649580", doi: "10.1159/000069165", journal: "Gynakologisch-geburtshilfliche Rundschau", publicationYear: "2003",
    url: "https://pubmed.ncbi.nlm.nih.gov/12649580/", sourceQuality: "Dose-finding study, 100 men + 100 women" },
  { id: "src-pmid-9660430", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Postmenopausal dehydroepiandrosterone administration increases free insulin-like growth factor-I and decreases high-density lipoprotein",
    pmid: "9660430", doi: "10.1016/s0015-0282(98)00121-6", journal: "Fertility and Sterility", publicationYear: "1998",
    url: "https://pubmed.ncbi.nlm.nih.gov/9660430/", sourceQuality: "Double-blind RCT, 6-month trial" },
  { id: "src-pmid-15636426", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Effects of dehydroepiandrosterone (DHEA) supplementation on hormonal, metabolic and behavioral status in patients with hypoadrenalism",
    pmid: "15636426", doi: "10.1007/BF03347515", journal: "Journal of Endocrinological Investigation", publicationYear: "2004",
    url: "https://pubmed.ncbi.nlm.nih.gov/15636426/", sourceQuality: "Placebo-controlled RCT, n=20" },
  { id: "src-pmid-42480876", sourceType: "Pharmacovigilance study", sourceName: "PubMed",
    title: "Post-marketing safety profile and potential aspirin interaction of Serenoa repens extract: A real-world study using FAERS and network toxicology",
    pmid: "42480876", doi: "10.1016/j.jep.2026.122221", journal: "Journal of Ethnopharmacology", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42480876/", sourceQuality: "FAERS real-world pharmacovigilance study, 634 reports" },
  { id: "src-pmid-25233607", sourceType: "Review", sourceName: "PubMed",
    title: "Warfarin interactions with medicinal herbs",
    pmid: "25233607", journal: "Natural Product Communications", publicationYear: "2014",
    url: "https://pubmed.ncbi.nlm.nih.gov/25233607/", sourceQuality: "Narrative review of case reports" },
  { id: "src-pmid-20359149", sourceType: "Review", sourceName: "PubMed",
    title: "Under-hyped and over-hyped drug-dietary supplement interactions and issues",
    pmid: "20359149", journal: "Urologic Nursing", publicationYear: "2010",
    url: "https://pubmed.ncbi.nlm.nih.gov/20359149/", sourceQuality: "Narrative review/commentary" },
  { id: "src-pmid-33137431", sourceType: "Review", sourceName: "PubMed",
    title: "Medicinal plants as a potential source of Phosphodiesterase-5 inhibitors: A review",
    pmid: "33137431", doi: "10.1016/j.jep.2020.113536", journal: "Journal of Ethnopharmacology", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/33137431/", sourceQuality: "Narrative review" },
  { id: "src-pmid-36587222", sourceType: "Laboratory study", sourceName: "PubMed",
    title: "Isolation, bioassay and 3D-QSAR analysis of 8-isopentenyl flavonoids from Epimedium sagittatum as PDE5A inhibitors",
    pmid: "36587222", doi: "10.1186/s13020-022-00705-5", journal: "Chinese Medicine", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/36587222/", sourceQuality: "Preclinical/cellular mechanism study" },
  { id: "src-pmid-20633025", sourceType: "Review", sourceName: "PubMed",
    title: "Safety of herbal supplements: a guide for cardiologists",
    pmid: "20633025", doi: "10.1111/j.1755-5922.2010.00193.x", journal: "Cardiovascular Therapeutics", publicationYear: "2010",
    url: "https://pubmed.ncbi.nlm.nih.gov/20633025/", sourceQuality: "Clinical review" },
  { id: "src-pmid-21037046", sourceType: "Review", sourceName: "PubMed",
    title: "Energy beverages: content and safety",
    pmid: "21037046", doi: "10.4065/mcp.2010.0381", journal: "Mayo Clinic Proceedings", publicationYear: "2010",
    url: "https://pubmed.ncbi.nlm.nih.gov/21037046/", sourceQuality: "Narrative review" },
  { id: "src-pmid-18054420", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Maca (Lepidium meyenii) and yacon (Smallanthus sonchifolius) in combination with silymarin as food supplements: in vivo safety assessment",
    pmid: "18054420", doi: "10.1016/j.fct.2007.10.031", journal: "Food and Chemical Toxicology", publicationYear: "2007",
    url: "https://pubmed.ncbi.nlm.nih.gov/18054420/", sourceQuality: "Placebo-controlled 90-day RCT" },
  { id: "src-pmid-32478963", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Warfarin and food, herbal or dietary supplement interactions: A systematic review",
    pmid: "32478963", doi: "10.1111/bcp.14404", journal: "British Journal of Clinical Pharmacology", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/32478963/", sourceQuality: "Systematic review, 149 articles / 78 herbs" },
  { id: "src-pmid-29196903", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Concurrent Use of Prescription Drugs and Herbal Medicinal Products in Older Adults: A Systematic Review",
    pmid: "29196903", doi: "10.1007/s40266-017-0501-7", journal: "Drugs & Aging", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/29196903/", sourceQuality: "Systematic review, 22 studies" },
  { id: "src-pmid-12020172", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Panax ginseng: a systematic review of adverse effects and drug interactions",
    pmid: "12020172", doi: "10.2165/00002018-200225050-00003", journal: "Drug Safety", publicationYear: "2002",
    url: "https://pubmed.ncbi.nlm.nih.gov/12020172/", sourceQuality: "Systematic review" },
  { id: "src-pmid-35024906", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Efficacy and safety of the combination of glucosamine and chondroitin for knee osteoarthritis",
    pmid: "35024906", doi: "10.1007/s00402-021-04326-9", journal: "Archives of Orthopaedic and Trauma Surgery", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/35024906/", sourceQuality: "Meta-analysis of 8 RCTs, n=3793" },
];

const PHASE6_INGREDIENTS_SEED = [
  {
    id: "mens-multivitamin", categoryId: "mens-health", name: "Men's Multivitamin", commonName: "Multivitamin (men's formula)", scientificName: "",
    description: "A multivitamin/multimineral blend formulated for men, distinct from a general-purpose multivitamin mainly in its micronutrient dosing.",
    evidenceLevel: "NOT_VERIFIED",
    productMatches: [
      { productName: "ALFA Multi Men 100 Tabs", chemicalForm: "Multivitamin/mineral blend", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 tablet", notes: "Contains Vitamin A, C, D, E, K, B1, B2, B3, B6, folate, B12, biotin, pantothenic acid, calcium, iron, phosphorus, iodine, magnesium, zinc, selenium, copper, manganese, chromium, molybdenum, and boron per the product's own ingredient text." },
    ],
  },
  {
    id: "dhea", categoryId: "mens-health", name: "DHEA", commonName: "Dehydroepiandrosterone", scientificName: "Dehydroepiandrosterone",
    description: "A hormone precursor supplement, converted in the body toward androgens (e.g. testosterone) and estrogens.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A dose-finding study in 100 men and 100 women found that an un-individualized, fixed DHEA dose produced side effects including acne/hirsutism, hair thinning (effluvium), sleepiness, restlessness, headache, and odor in a meaningful minority of women, which dropped sharply once the dose was adjusted down to the individual's actual deficiency (Rommler, Gynakol Geburtshilfliche Rundsch 2003, PMID 12649580). A 6-month RCT of oral DHEA in postmenopausal women found a decrease in HDL cholesterol and apolipoprotein A1 by the end of the trial (Casson et al., Fertil Steril 1998, PMID 9660430). A placebo-controlled RCT in patients with hypoadrenalism found DHEA 50mg/day significantly raised testosterone and androstenedione levels in women (though not in men) (Libe et al., J Endocrinol Invest 2004, PMID 15636426).",
    repQuickTakeaway: [
      "What it is: a hormone precursor that the body converts toward androgens (like testosterone) and estrogens.",
      "Real effect in women specifically: a placebo-controlled trial found DHEA 50mg/day significantly raised testosterone and androstenedione levels in women (not in men) (PMID 15636426) — this is a genuine androgenic effect, not a marketing claim.",
      "Side effects seen at non-individualized dosing: acne/hirsutism, hair thinning, sleepiness, restlessness, headache, and odor in a meaningful share of women in a 200-person dose-finding study, dropping sharply once dosed down to the person's actual need (PMID 12649580).",
      "Lipid effect: a 6-month RCT in postmenopausal women found a decrease in HDL cholesterol with oral DHEA (PMID 9660430).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is this patient female? The androgenic effects (and associated side effects like acne/hirsutism) were specifically demonstrated in women in the cited trials.",
      "Does the patient have any hormone-sensitive condition? This wasn't specifically tested in the cited trials, but the demonstrated androgen/estrogen-precursor mechanism is worth flagging for discussion with the prescribing doctor.",
      "Check cholesterol panel history — a measurable HDL decrease was observed in one RCT.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim DHEA has no hormonal effect in women — a controlled trial found it significantly raised testosterone and androstenedione.",
      "Do not claim DHEA has no effect on cholesterol — an RCT found a measurable HDL decrease.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Dhea 50 Mg 60 Caps.", chemicalForm: "DHEA", compoundAmount: 50, unit: "mg", servingSize: "2 capsules", notes: "Per label: DHEA 50mg per 2-capsule serving." },
    ],
  },
  {
    id: "saw-palmetto", categoryId: "mens-health", name: "Saw Palmetto", commonName: "Saw Palmetto", scientificName: "Serenoa repens",
    description: "An herbal extract widely used for benign prostatic hyperplasia (BPH)/urinary symptom support in men.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A 2026 real-world pharmacovigilance study using the FDA Adverse Event Reporting System (634 reports) found significant hepatobiliary and hematologic safety signals for saw palmetto, with age 75+ and concomitant aspirin use associated with significantly elevated reporting odds for hemorrhage (OR 3.89) and fatal outcomes (OR 2.87-7.26) (Guo et al., J Ethnopharmacol 2026, PMID 42480876). A review of warfarin-herb interactions lists Serenoa repens among herbs with case reports of severe bleeding when combined with warfarin (Milic et al., Nat Prod Commun 2014, PMID 25233607). A counterpoint review argues saw palmetto's adverse-interaction potential, along with several other common supplements, may have been overstated relative to the actual evidence (Moyad, Urol Nurs 2010, PMID 20359149) — so the honest picture is a real, elevated-risk signal in older/aspirin-using patients specifically, not a universal alarm.",
    repQuickTakeaway: [
      "What it is: an herbal extract widely used for BPH/urinary symptom support in men.",
      "Important real-world safety signal: a 2026 FDA adverse-event database study found significantly elevated bleeding and fatal-outcome reporting specifically in patients 75+ who were also taking aspirin (PMID 42480876) — this is a specific, identifiable risk group, not a vague caution.",
      "Context: one review flags saw palmetto among herbs with warfarin bleeding case reports (PMID 25233607), while a separate review argues such interaction concerns for saw palmetto specifically may be overstated (PMID 20359149) — the honest takeaway is real risk is concentrated in older, aspirin/anticoagulant-using patients.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient 75 or older AND taking aspirin or another antiplatelet/anticoagulant? This is the specific combination flagged with a significantly elevated bleeding/fatality reporting odds in a 2026 real-world database study.",
      "Ask about any new bruising, bleeding, or liver-related symptoms (jaundice, dark urine) given the hepatobiliary signal in the same study.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim saw palmetto has no bleeding risk — a large real-world adverse-event database study found a significantly elevated hemorrhage/fatality signal in older aspirin users specifically.",
      "Do not present this as a universal, high-probability danger for every user either — a separate review argues the interaction risk for saw palmetto specifically has been overstated relative to the evidence; the honest framing is 'real risk in a specific, identifiable group.'",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Saw Palmetto 60 capsules", chemicalForm: "Saw palmetto extract + powder", compoundAmount: 300, unit: "mg", servingSize: "2 capsules", notes: "Per label: saw palmetto extract 200mg + saw palmetto powder 100mg per 2-capsule serving." },
    ],
  },
  {
    id: "horny-goat-weed", categoryId: "mens-health", name: "Horny Goat Weed", commonName: "Horny Goat Weed", scientificName: "Epimedium (icariin)",
    description: "An herb whose active compound, icariin, has been identified as a PDE5-inhibitor — the same mechanism class as prescription erectile-dysfunction medications (e.g. sildenafil) — used in libido/aphrodisiac blends.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A review of medicinal plants as PDE5 inhibitors identifies icariin (from Epimedium/horny goat weed) as the most effective natural PDE5 inhibitor identified to date from any plant source (Anand Ganapathy et al., J Ethnopharmacol 2020, PMID 33137431), and a laboratory study confirmed icariin and related compounds activate the same cGMP/PKG signaling pathway targeted by prescription PDE5 inhibitors (Li et al., Chin Med 2022, PMID 36587222). This is a mechanistic finding, not a clinical drug-interaction trial, but the shared mechanism with sildenafil-class medications and with nitrates (used for angina) is a real pharmacological basis for caution, not a theoretical one invented for this entry.",
    repQuickTakeaway: [
      "What it is: the active ingredient (icariin) in horny goat weed acts as a PDE5 inhibitor — the SAME mechanism class as prescription ED medications like sildenafil, confirmed in laboratory studies (PMID 33137431, PMID 36587222).",
      "Why this matters: this isn't a theoretical concern — it's a real shared mechanism, which is the basis for caution combining it with nitrate medications (used for angina) or prescription PDE5 inhibitors, even though a dedicated clinical drug-interaction trial wasn't found in this review.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on a nitrate medication (for angina) or a prescription PDE5 inhibitor (sildenafil, tadalafil, etc.)? The shared mechanism is a real pharmacological basis for caution.",
      "Is the patient's reason for use overlapping with what a doctor is already treating with a prescription ED medication? Worth surfacing so it's not taken in addition without the doctor knowing.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim horny goat weed has no relationship to prescription ED medications — its active compound shares the exact same PDE5-inhibitor mechanism, confirmed in laboratory studies.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Libi Max 30 Caps", chemicalForm: "Horny goat weed (part of proprietary blend)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 capsule", notes: "Per label, one component of an 800mg proprietary blend (horny goat weed, guarana extract, maca, hydrolyzed collagen/amino acids); individual horny goat weed amount not disclosed on label." },
    ],
  },
  {
    id: "guarana", categoryId: "mens-health", name: "Guarana", commonName: "Guarana", scientificName: "Paullinia cupana",
    description: "A caffeine-containing seed extract used as a stimulant in energy, weight-management, and libido products.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A cardiology review of herbal supplement safety lists guarana among the herbal stimulants (alongside bitter orange, ephedra, and caffeine) most commonly linked to adverse cardiovascular effects and interactions with cardiovascular medications (Cohen & Ernst, Cardiovasc Ther 2010, PMID 20633025). A review of energy-beverage safety likewise notes that the long-term cardiovascular safety of guarana/caffeine-containing products has not been fully established (Higgins et al., Mayo Clin Proc 2010, PMID 21037046).",
    repQuickTakeaway: [
      "What it is: a caffeine-containing seed extract used as a stimulant in energy, weight-management, and libido products.",
      "Safety point: a cardiology review names guarana among the herbal stimulants most commonly linked to adverse cardiovascular effects and interactions with heart medications (PMID 20633025); a separate review notes long-term cardiovascular safety for guarana/caffeine products isn't fully established (PMID 21037046).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Add up the patient's total caffeine exposure across all sources (coffee, energy drinks, other supplements) when this product is one of several caffeine-containing items they use.",
      "Is the patient on any cardiovascular medication? Guarana is specifically named among stimulant herbs flagged for cardiovascular medication interactions.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim guarana's long-term cardiovascular safety is established — a published review states it specifically has not been.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Libi Max 30 Caps", chemicalForm: "Guarana extract (part of proprietary blend)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 capsule", notes: "Per label, one component of an 800mg proprietary blend; individual guarana amount not disclosed on label." },
      { productName: "Mason Natural Fat Burner 60 Tab", chemicalForm: "Guarana seed extract", compoundAmount: 40, unit: "mg", servingSize: "2 tablets", notes: "Per label: guarana seed extract amount not individually stated, but supplies 40mg caffeine per 2-tablet serving." },
    ],
  },
  {
    id: "maca", categoryId: "mens-health", name: "Maca", commonName: "Maca", scientificName: "Lepidium meyenii",
    description: "An Andean root vegetable marketed as an adaptogen for energy and libido.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A placebo-controlled 90-day RCT testing maca (in combination with silymarin) found a moderate AST (liver enzyme) elevation and an increase in diastolic blood pressure in the group receiving 0.6g/day maca, an effect the study authors note should be considered when using high doses of maca powder (Valentova et al., Food Chem Toxicol 2007, PMID 18054420). The same study found no adverse effects in groups using silymarin alone or silymarin+yacon.",
    repQuickTakeaway: [
      "What it is: an Andean root vegetable marketed as an adaptogen for energy and libido — often assumed to be essentially risk-free.",
      "Real finding worth knowing: a 90-day controlled trial found a moderate liver-enzyme (AST) elevation and a diastolic blood pressure increase specifically in the higher-dose maca group (0.6g/day), an effect the study authors say should be considered at high maca doses (PMID 18054420).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Ask about the daily dose — the liver-enzyme and blood-pressure signal was observed at a specific higher dose (0.6g/day) in the cited trial.",
      "Consider baseline liver function and blood pressure for patients using maca regularly at higher doses.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim maca is risk-free at all doses — a controlled trial found a measurable liver-enzyme and blood-pressure effect at a specific higher dose.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Libi Max 30 Caps", chemicalForm: "Maca root (part of proprietary blend)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 capsule", notes: "Per label, one component of an 800mg proprietary blend; individual maca amount not disclosed on label." },
    ],
  },
  {
    id: "ginkgo-biloba", categoryId: "brain-cognitive-health-memory", name: "Ginkgo Biloba", commonName: "Ginkgo Biloba", scientificName: "Ginkgo biloba",
    description: "An herbal extract marketed for cognitive/circulatory support, among the most-studied herb-drug interaction cases in the literature.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A systematic review of warfarin-herb interactions specifically names Ginkgo biloba among the herbs associated with bleeding events ranging from minor (purpura, gum bleeding) to major, including intracranial bleeding that led to death in reported cases (Tan & Lee, Br J Clin Pharmacol 2020, PMID 32478963). A separate systematic review of concurrent prescription and herbal medicine use in older adults found that bleeding risk from Ginkgo biloba, garlic, or ginseng combined with aspirin or warfarin was the single most frequently reported herb-drug interaction (Agbabiaka et al., Drugs Aging 2017, PMID 29196903).",
    repQuickTakeaway: [
      "What it is: an herbal extract marketed for cognitive/circulatory support.",
      "This is the most serious documented interaction risk in this category: a systematic review of warfarin-herb interactions specifically names Ginkgo among herbs linked to bleeding events up to and including fatal intracranial bleeding (PMID 32478963). A separate review of older-adult prescription+herbal use found Ginkgo+aspirin/warfarin to be the single most frequently reported herb-drug interaction of all (PMID 29196903).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on warfarin, a DOAC, or an antiplatelet drug (aspirin, clopidogrel)? This is the single most important question for this ingredient — it's the most frequently reported herb-drug interaction in the literature on older adults.",
      "Is the patient scheduled for any surgical or dental procedure? The same bleeding-risk logic applies to the standard pre-procedure herbal-supplement-discontinuation recommendation.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not minimize Ginkgo's bleeding-interaction risk — a systematic review documents cases up to and including fatal intracranial bleeding with concurrent warfarin use.",
      "Do not claim this interaction is rare or theoretical — it's reported as the single most common herb-drug interaction involving anticoagulants/antiplatelets in a systematic review of older adults.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Ginkgo Biloba 120 Mg 60 Caps.", chemicalForm: "Ginkgo biloba extract", compoundAmount: 120, unit: "mg", servingSize: "1 capsule", notes: "Per label: Ginkgo biloba extract 120mg/capsule." },
      { productName: "ALFA Ginseng & Ginkgo Biloba 90 Caps", chemicalForm: "Ginkgo biloba extract (combination product)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "", notes: "Combination product with Korean ginseng; individual Ginkgo amount not captured from label text." },
      { productName: "ALFA Memorin 60 Caps.", chemicalForm: "Ginkgo biloba powder (component)", compoundAmount: 300, unit: "mg", servingSize: "2 capsules", notes: "Per label, one component of a combination memory-support formula (also contains B-vitamins, glutamic acid, choline bitartrate): Ginkgo biloba powder 300mg per 2-capsule serving." },
    ],
  },
  {
    id: "ginseng", categoryId: "brain-cognitive-health-memory", name: "Ginseng", commonName: "Korean Ginseng", scientificName: "Panax ginseng",
    description: "An herb traditionally used for vitality, cognitive, and physical performance support.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A systematic review found that Panax ginseng monopreparations are rarely associated with adverse events (incidence similar to placebo in trials; the most common reported effects are headache, sleep disturbance, and GI upset), but documented drug interactions have been reported with warfarin, phenelzine (an MAOI), and alcohol — combination products containing ginseng alongside other ingredients were more often linked to serious adverse events, though causality for those is harder to pin on ginseng specifically (Coon & Ernst, Drug Saf 2002, PMID 12020172).",
    repQuickTakeaway: [
      "What it is: an herb traditionally used for vitality, cognitive, and physical-performance support.",
      "Honest safety picture: a systematic review found ginseng alone (not combined with other herbs) is rarely linked to adverse events — similar incidence to placebo — but real drug interactions are documented with warfarin, phenelzine (an MAOI), and alcohol (PMID 12020172). Combination products (ginseng mixed with other actives) were more often linked to serious adverse events.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on warfarin? A documented interaction.",
      "Is the patient on an MAOI (phenelzine or similar)? A documented interaction.",
      "Is this a ginseng-only product, or a combination product with other actives? The safety profile differs — combination products are more often linked to serious adverse events.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim ginseng has no drug interactions — documented interactions exist with warfarin, MAOIs, and alcohol.",
      "Do not extend the 'ginseng alone is low-risk' finding to combination products — those were more often linked to serious adverse events in the same review.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Korean Ginseng 1000 mg 60 Caps", chemicalForm: "Korean ginseng", compoundAmount: 1000, unit: "mg", servingSize: "2 capsules", notes: "Per label: Korean ginseng 1,000mg per 2-capsule serving." },
      { productName: "Mason Natural Korean Ginseng 100 Caps", chemicalForm: "Korean ginseng", compoundAmount: "", activeAmount: "", unit: "", servingSize: "", notes: "Amount not captured from label text." },
      { productName: "ALFA Ginseng & Ginkgo Biloba 90 Caps", chemicalForm: "Korean ginseng (combination product)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "", notes: "Combination product with Ginkgo biloba; individual ginseng amount not captured from label text." },
    ],
  },
  {
    id: "glucosamine-chondroitin", categoryId: "joint-bone-mobility", name: "Glucosamine & Chondroitin", commonName: "Glucosamine & Chondroitin", scientificName: "Glucosamine sulfate / Chondroitin sulfate",
    description: "A combination joint-support supplement, most commonly used for knee osteoarthritis symptom management.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A meta-analysis of 8 RCTs (3,793 patients) found glucosamine+chondroitin combination therapy produced a statistically significant improvement in WOMAC osteoarthritis symptom scores versus placebo, with safety analysis showing no significant difference in adverse events compared with placebo or other comparator treatments (Meng et al., Arch Orthop Trauma Surg 2022, PMID 35024906).",
    repQuickTakeaway: [
      "What it is: a combination joint-support supplement, most commonly used for knee osteoarthritis.",
      "Evidence picture: a meta-analysis of 8 RCTs (3,793 patients) found a real, statistically significant symptom improvement versus placebo, with no significant difference in adverse events compared to placebo or other treatments (PMID 35024906) — one of the better-supported combination supplements in this whole project.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Set expectations on timeline: osteoarthritis supplements in this class are generally understood to take several weeks to show benefit, not immediate relief.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim glucosamine/chondroitin works faster than it does, or claim it's proven for anything beyond osteoarthritis symptom management — the cited meta-analysis is specific to knee osteoarthritis.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Alflexil 60 Caps", chemicalForm: "Glucosamine sulfate + Chondroitin sulfate", compoundAmount: 1500, unit: "mg", servingSize: "1 capsule", notes: "Per label: glucosamine sulfate 1500mg + chondroitin sulfate 750mg + MSM 300mg + collagen hydrolysate 300mg + hyaluronic acid 10mg per capsule; glucosamine amount shown here, see notes for the full combination." },
    ],
  },
];

let phase6CategoriesSeedChecked = false;
const ensurePhase6CategoriesSeeded = singleFlight(async function ensurePhase6CategoriesSeeded() {
  if (phase6CategoriesSeedChecked) return;
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  await ensurePhase4CategoriesSeeded();
  await ensurePhase5CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE6_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase6CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE6_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase6CategoriesSeedChecked = true;
});

// ---------- Women's Health / Immune Support / Digestive-Gut Health /
// Collagen / Hair-Skin-Nails / Zinc / Probiotics (Recall Phase 7) ----------
// Same sourcing discipline as every prior phase.
const PHASE7_SOURCES_SEED = [
  { id: "src-pmid-40311928", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Efficacy and safety of Echinacea purpurea in treating upper respiratory infections and complications of otitis media in children",
    pmid: "40311928", doi: "10.1016/j.clnesp.2025.04.025", journal: "Clinical Nutrition ESPEN", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/40311928/", sourceQuality: "Meta-analysis of 9 RCTs, n=3169" },
  { id: "src-pmid-15449760", sourceType: "Case report", sourceName: "PubMed",
    title: "A 76-year-old woman with erratic anticoagulation",
    pmid: "15449760", doi: "10.3949/ccjm.71.8.651", journal: "Cleveland Clinic Journal of Medicine", publicationYear: "2004",
    url: "https://pubmed.ncbi.nlm.nih.gov/15449760/", sourceQuality: "Case report" },
  { id: "src-pmid-11144706", sourceType: "Review", sourceName: "PubMed",
    title: "Interactions of warfarin with garlic, ginger, ginkgo, or ginseng: nature of the evidence",
    pmid: "11144706", doi: "10.1345/aph.10031", journal: "The Annals of Pharmacotherapy", publicationYear: "2000",
    url: "https://pubmed.ncbi.nlm.nih.gov/11144706/", sourceQuality: "Narrative review" },
  { id: "src-pmid-32761612", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Pancreatic enzyme replacement therapy for people with cystic fibrosis",
    pmid: "32761612", doi: "10.1002/14651858.CD008227.pub4", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/32761612/", sourceQuality: "Cochrane systematic review, 14 trials" },
  { id: "src-pmid-42342959", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Efficacy and safety of hydrolyzed collagen supplementation on skin health outcomes",
    pmid: "42342959", doi: "10.1038/s41430-026-01778-3", journal: "European Journal of Clinical Nutrition", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42342959/", sourceQuality: "Systematic review of 25 RCTs" },
  { id: "src-pmid-31944861", sourceType: "Laboratory study", sourceName: "PubMed",
    title: "Interference From High-Dose Biotin Intake in Immunoassays for Potentially Time-Critical Analytes by Roche",
    pmid: "31944861", doi: "10.5858/arpa.2019-0425-OA", journal: "Archives of Pathology & Laboratory Medicine", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/31944861/", sourceQuality: "Laboratory interference study" },
  { id: "src-pmid-30296442", sourceType: "Laboratory study", sourceName: "PubMed",
    title: "Comprehensive assessment of biotin interference in immunoassays",
    pmid: "30296442", doi: "10.1016/j.cca.2018.10.013", journal: "Clinica Chimica Acta", publicationYear: "2018",
    url: "https://pubmed.ncbi.nlm.nih.gov/30296442/", sourceQuality: "Laboratory interference study" },
  { id: "src-pmid-42757636", sourceType: "Case report", sourceName: "PubMed",
    title: "Zinc-associated Copper Deficiency Myelopathy: A Case Report",
    pmid: "42757636", doi: "10.1097/WNF.0000000000000701", journal: "Clinical Neuropharmacology", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42757636/", sourceQuality: "Case report" },
  { id: "src-pmid-2094240", sourceType: "Case report", sourceName: "PubMed",
    title: "Excessive zinc ingestion. A reversible cause of sideroblastic anemia and bone marrow depression",
    pmid: "2094240", doi: "10.1001/jama.264.11.1441", journal: "JAMA", publicationYear: "1990",
    url: "https://pubmed.ncbi.nlm.nih.gov/2094240/", sourceQuality: "Case reports (2 patients)" },
  { id: "src-pmid-41742039", sourceType: "Case report", sourceName: "PubMed",
    title: "Lacticaseibacillus paracasei bacteremia and mediastinitis secondary to esophageal invasion by left hilar pleomorphic carcinoma",
    pmid: "41742039", doi: "10.1186/s12879-026-12971-x", journal: "BMC Infectious Diseases", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/41742039/", sourceQuality: "Case report" },
  { id: "src-pmid-26130690", sourceType: "Case report / review", sourceName: "PubMed",
    title: "The potential risks of probiotics among HIV-infected persons: Bacteraemia due to Lactobacillus acidophilus",
    pmid: "26130690", doi: "10.1177/0956462415590725", journal: "International Journal of STD & AIDS", publicationYear: "2015",
    url: "https://pubmed.ncbi.nlm.nih.gov/26130690/", sourceQuality: "Case report with literature review" },
];

const PHASE7_INGREDIENTS_SEED = [
  {
    id: "womens-multivitamin", categoryId: "womens-health", name: "Women's Multivitamin", commonName: "Multivitamin (women's formula)", scientificName: "",
    description: "A multivitamin/multimineral blend formulated for women.",
    evidenceLevel: "NOT_VERIFIED",
    productMatches: [
      { productName: "ALFA Multi Women 100 Tabs", chemicalForm: "Multivitamin/mineral blend", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 tablet", notes: "Contains Vitamin A, C, D, E, K, B1, B2, B3, B6, folate, B12, biotin, pantothenic acid, calcium, iron, phosphorus, iodine, magnesium, zinc, selenium, copper, manganese, chromium, molybdenum, and boron per the product's own ingredient text." },
      { productName: "Mason Natural Women's Daily Formula 90caplets", chemicalForm: "Multivitamin/mineral blend", compoundAmount: "", activeAmount: "", unit: "", servingSize: "1 caplet", notes: "Per the product's own ingredient text (a full-spectrum multivitamin/mineral formula)." },
    ],
  },
  {
    id: "echinacea", categoryId: "immune-support", name: "Echinacea", commonName: "Echinacea", scientificName: "Echinacea purpurea",
    description: "An herb traditionally used for short-term immune support during upper respiratory infections.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A 2025 systematic review and meta-analysis of 9 RCTs (3,169 children) found Echinacea purpurea significantly reduced upper respiratory infection (URTI) duration, incidence, and antibiotic use, and reduced otitis media episode incidence — but adverse events were moderately increased versus placebo (RR 1.38), though generally described as mild (Pham et al., Clin Nutr ESPEN 2025, PMID 40311928).",
    repQuickTakeaway: [
      "What it is: an herb traditionally used for short-term immune support during colds/upper respiratory infections.",
      "Balanced evidence picture: a 2025 meta-analysis of 9 trials in children found real benefits (shorter infections, less antibiotic use, fewer ear-infection episodes) but ALSO a moderately increased rate of adverse events versus placebo, even though those were generally mild (PMID 40311928) — it's not a free lunch.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Ask about any known allergy to the Asteraceae/daisy plant family, which Echinacea belongs to.",
      "This is generally intended for short-course use during an active cold/URI, not indefinite daily use — worth confirming how the patient is actually using it.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim Echinacea is adverse-event-free — a meta-analysis found a moderately increased adverse-event rate versus placebo, even though effects were generally mild.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Echinacea 1200mg 90 Capsules", chemicalForm: "Echinacea", compoundAmount: 1200, unit: "mg", servingSize: "", notes: "Amount per the product's own label text." },
    ],
  },
  {
    id: "ginger", categoryId: "digestive-gut-health", name: "Ginger", commonName: "Ginger", scientificName: "Zingiber officinale",
    description: "An herbal supplement commonly used for digestive/nausea support.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A published case report describes an elderly woman on warfarin who developed erratic anticoagulation with gingival bleeding and hematuria, with ginger use identified as a contributing factor (Lesho et al., Cleve Clin J Med 2004, PMID 15449760). However, a dedicated review of the evidence for warfarin interactions with garlic, ginger, ginkgo, and ginseng concluded that evidence for an interaction between warfarin and garlic or ginger specifically is lacking, in contrast to ginkgo (case report of intracerebral hemorrhage) and ginseng (case report of decreased anticoagulation effect) (Vaes & Chyka, Ann Pharmacother 2000, PMID 11144706) — so the honest picture is an isolated case report exists, but the broader evidence base does not confirm a reliable interaction.",
    repQuickTakeaway: [
      "What it is: an herbal supplement commonly used for digestive/nausea support.",
      "Nuanced safety picture: one published case report links ginger to erratic anticoagulation and bleeding in a patient on warfarin (PMID 15449760), but a dedicated review of the overall evidence concluded that a reliable warfarin-ginger interaction is NOT well-established, unlike ginkgo or ginseng which have their own documented interaction patterns (PMID 11144706).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on warfarin or another anticoagulant? Worth asking even though the broader evidence doesn't confirm a reliable interaction — one case report exists.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim a confirmed warfarin-ginger interaction exists as established fact — the best available review found the evidence lacking, despite one case report.",
      "Do not claim ginger has zero bleeding-risk reports either — a specific case report does exist.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural Ginger 500 Mg 60 Caps.", chemicalForm: "Whole herb ginger", compoundAmount: 500, unit: "mg", servingSize: "1 capsule", notes: "Per label: whole herb ginger 500mg." },
    ],
  },
  {
    id: "digestive-enzymes", categoryId: "digestive-gut-health", name: "Digestive Enzymes", commonName: "Pancreatin / Papain / Bromelain", scientificName: "Pancreatin, Papain, Bromelain, Amylase",
    description: "An enzyme blend marketed to support digestion of proteins, fats, and carbohydrates.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Prescription-strength pancreatic enzyme replacement therapy (PERT), used for conditions like cystic fibrosis with true pancreatic insufficiency, is a distinct, much higher-dose medical therapy from this OTC digestive-support product — a Cochrane review of PERT notes it is dosed and adjusted specifically to the food consumed and the degree of pancreatic insufficiency (Somaraju & Solis-Moya, Cochrane Database Syst Rev 2020, PMID 32761612). This OTC blend should not be assumed equivalent to a patient's prescribed PERT medication.",
    repQuickTakeaway: [
      "What it is: an enzyme blend (pancreatin, papain, bromelain, amylase) marketed to support digestion.",
      "Important distinction for doctors: prescription-strength pancreatic enzyme replacement therapy (PERT) for conditions like cystic fibrosis is a much higher, individually-dosed medical therapy (PMID 32761612) — this OTC product is not equivalent and should never be assumed to substitute for a patient's prescribed PERT.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Does the patient have a diagnosed condition requiring prescription pancreatic enzyme replacement (e.g. cystic fibrosis, chronic pancreatitis)? If so, this OTC product is not a substitute for their prescribed therapy.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim this OTC enzyme blend is equivalent to or can substitute for prescription pancreatic enzyme replacement therapy — they are different dose classes for different medical purposes.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural Chewable Papaya 100tab", chemicalForm: "Pancreatin + Papain + Papaya fruit powder + Bromelain + Amylase", compoundAmount: 40, unit: "mg", servingSize: "1 chewable", notes: "Per label: Pancreatin 40mg + Papain 10mg + Papaya fruit powder 10mg + Bromelain 6mg + Amylase 4mg per chewable." },
    ],
  },
  {
    id: "collagen", categoryId: "collagen", name: "Collagen", commonName: "Hydrolyzed Collagen", scientificName: "Hydrolyzed collagen peptides",
    description: "A protein supplement marketed for skin, joint, and connective-tissue support.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A 2026 systematic review of 25 RCTs found hydrolyzed collagen supplementation improved skin hydration (10 of 15 trials), elasticity (10 of 13 trials), and wrinkle depth/volume (9 of 10 trials) versus placebo, and was generally well-tolerated with a low incidence of adverse events — though most included trials were rated high risk of bias, so the evidence is preliminary rather than definitive (Bassila et al., Eur J Clin Nutr 2026, PMID 42342959).",
    repQuickTakeaway: [
      "What it is: a protein supplement (hydrolyzed collagen peptides) marketed for skin, joint, and connective-tissue support.",
      "Evidence picture: a 2026 systematic review of 25 RCTs found real improvements in skin hydration, elasticity, and wrinkle depth in most trials, with generally good tolerability and a low rate of adverse events — but most trials had a high risk of bias, so call this 'promising, not proven' (PMID 42342959).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Set realistic expectations on evidence quality — real signal across multiple trials, but most individual trials carry a high risk of bias per the systematic review.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not present collagen's skin benefits as definitively proven — the systematic review rated most included trials as high risk of bias, even though the direction of effect was consistently positive.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Collagen Hydrolysate+c 60 Caps", chemicalForm: "Collagen hydrolysate + Vitamin C + Biotin", compoundAmount: 1000, unit: "mg", servingSize: "3 capsules", notes: "Per label: Vitamin C 90mg + Biotin 1,000mcg + Collagen hydrolysate 1,000mg per 3-capsule serving." },
    ],
  },
  {
    id: "biotin-hsn", categoryId: "hair-skin-nails", name: "Biotin", commonName: "Biotin (hair/skin/nails context)", scientificName: "Biotin (Vitamin B7)",
    description: "A B-vitamin marketed at high doses for hair, skin, and nail support — a genuinely different dose context from the small amount found in a routine multivitamin.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "Two independent laboratory studies found that high-dose biotin intake causes clinically significant interference in common immunoassay-based lab tests — most notably falsely LOW high-sensitivity troponin T and thyroid-stimulating hormone (TSH) results, and falsely HIGH triiodothyronine and vitamin D results (Li et al., Clin Chim Acta 2018, PMID 30296442; Mrosewski et al., Arch Pathol Lab Med 2020, PMID 31944861). A falsely low troponin T result in a patient having a heart attack, or a falsely abnormal thyroid panel, are real, clinically significant patient-safety risks from this interference, not a minor lab footnote.",
    repQuickTakeaway: [
      "What it is: a B-vitamin, taken here at a high dose specifically for hair/skin/nails — not the small amount in a routine multivitamin.",
      "The single most clinically important fact about this ingredient: high-dose biotin causes real, documented interference in common lab immunoassays — most notably FALSELY LOW troponin T (the heart-attack blood test) and TSH, and falsely HIGH thyroid/vitamin D results (PMID 30296442, PMID 31944861). This is a genuine patient-safety issue, not a theoretical footnote.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Always ask if the patient is taking a high-dose biotin supplement before any lab panel is drawn, especially troponin (cardiac) or thyroid testing — tell the patient to inform their doctor/lab, and that stopping biotin 1-2 days before bloodwork is a commonly recommended precaution.",
      "If a patient on biotin gets a surprising or inconsistent troponin or thyroid result, biotin interference should be considered as a possible explanation worth raising with their doctor.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not fail to mention the lab-interference issue when discussing biotin — this is one of the best-documented, clinically significant safety points of any ingredient in this catalog, directly affecting how doctors interpret real test results.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA HAIR NAILS SKIN 60 CAPS", chemicalForm: "Biotin-based hair/skin/nails blend (B12, zinc, copper also present)", compoundAmount: "", activeAmount: "", unit: "", servingSize: "2 capsules", notes: "Per label: multiple vitamins/minerals including B12, biotin, zinc, and copper; exact individual amounts not captured from the page text." },
    ],
  },
  {
    id: "zinc", categoryId: "zinc", name: "Zinc", commonName: "Zinc", scientificName: "Zinc (as zinc oxide/other salts)",
    description: "An essential trace mineral with roles in immune function and wound healing, also sold combined with calcium/magnesium.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Two independent published case reports document zinc-induced copper deficiency from chronic zinc supplementation: a 2026 case report of a 70-year-old woman on long-term zinc supplementation who developed copper-deficiency myelopathy (progressive gait problems, falls, sensory deficits), which substantially reversed after stopping zinc and replacing copper (Goodrich & Schneider, Clin Neuropharmacol 2026, PMID 42757636); and a JAMA case series of 2 patients who developed reversible sideroblastic anemia and bone marrow depression from excessive zinc ingestion via zinc-induced copper deficiency (Broun et al., JAMA 1990, PMID 2094240).",
    repQuickTakeaway: [
      "What it is: an essential trace mineral for immune function and wound healing.",
      "Real, documented risk with chronic use: two separate published case reports describe patients who developed copper deficiency from long-term zinc supplementation — one causing a reversible neurologic disorder (gait problems, falls) (PMID 42757636), another causing reversible anemia and bone marrow suppression (PMID 2094240). Both reversed once zinc was stopped and copper was replaced.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Ask about duration of use — these are documented as CHRONIC, long-term zinc exposure cases, not single-dose concerns.",
      "New unexplained gait problems, falls, sensory symptoms, or unexplained anemia in a chronic zinc user should prompt consideration of copper deficiency.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim zinc has no risk with long-term use — two independent published case reports document reversible but serious neurologic and hematologic effects from zinc-induced copper deficiency.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural Calcium Magnesium Zinc100tab", chemicalForm: "Zinc (combined with calcium and magnesium)", compoundAmount: 5, unit: "mg", servingSize: "1 tablet", notes: "Per label: Calcium 334mg + Magnesium 134mg + Zinc 5mg per tablet." },
    ],
  },
  {
    id: "probiotic", categoryId: "probiotics", name: "Probiotic", commonName: "Probiotic (strain not disclosed on label)", scientificName: "",
    description: "Live microorganisms marketed for digestive/immune support; the specific strain and CFU count are not disclosed on this product's label.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Probiotics have an established general safety record, but published case reports document rare but serious bloodstream infections (bacteremia) from probiotic organisms specifically in immunocompromised patients or those with a disrupted gastrointestinal barrier: one case of Lacticaseibacillus paracasei bacteremia in a cancer patient with esophageal tumor invasion (Kushima et al., BMC Infect Dis 2026, PMID 41742039), and one case of Lactobacillus acidophilus bacteremia in a patient with AIDS following heavy probiotic yogurt consumption (Haghighat & Crum-Cianflone, Int J STD AIDS 2015, PMID 26130690).",
    repQuickTakeaway: [
      "What it is: live microorganisms marketed for digestive/immune support — this product's label doesn't disclose the specific strain or CFU count.",
      "Real but rare risk group: published case reports document bloodstream infections (bacteremia) from probiotic organisms specifically in immunocompromised patients or those with GI-barrier disruption, such as cancer or AIDS patients (PMID 41742039, PMID 26130690) — probiotics are generally safe, but not a zero-risk choice for every patient.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient immunocompromised (cancer treatment, HIV/AIDS, transplant, etc.) or do they have a condition disrupting the GI tract lining? These are the specific populations where rare but serious bacteremia has been documented.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim probiotics are risk-free for every patient — documented case reports exist of serious bloodstream infections in immunocompromised patients specifically.",
      "Do not alarm patients broadly either — these are rare events in specific high-risk populations, not a general population concern.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural Highly Concentrated Cranberry with Probiotic 60 tabs", chemicalForm: "Probiotic (strain not disclosed) + cranberry + calcium + vitamin C", compoundAmount: "", activeAmount: "", unit: "", servingSize: "", notes: "Per label, a cranberry/calcium/vitamin C/probiotic combination; specific probiotic strain and CFU count not captured from the page text." },
    ],
  },
];

let phase7CategoriesSeedChecked = false;
const ensurePhase7CategoriesSeeded = singleFlight(async function ensurePhase7CategoriesSeeded() {
  if (phase7CategoriesSeedChecked) return;
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  await ensurePhase4CategoriesSeeded();
  await ensurePhase5CategoriesSeeded();
  await ensurePhase6CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE7_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase7CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE7_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase7CategoriesSeedChecked = true;
});

// ---------- Sports Nutrition & Performance (Recall Phase 8 — final phase) ----------
// Same sourcing discipline as every prior phase. This completes the plan to
// fill in every Product Expert category with a real linkable product.
const PHASE8_SOURCES_SEED = [
  { id: "src-pmid-42035842", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "The Effect of Creatine Supplementation on Kidney Function: A Systematic Review and Meta-Analysis of Randomized Controlled Trials",
    pmid: "42035842", doi: "10.1053/j.jrn.2026.04.010", journal: "Journal of Renal Nutrition", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42035842/", sourceQuality: "Meta-analysis of 19 RCTs + 1 crossover study" },
  { id: "src-pmid-41199218", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Effect of creatine supplementation on kidney function: a systematic review and meta-analysis",
    pmid: "41199218", doi: "10.1186/s12882-025-04558-6", journal: "BMC Nephrology", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/41199218/", sourceQuality: "Systematic review of 21 studies" },
  { id: "src-pmid-37062432", sourceType: "Narrative review", sourceName: "PubMed",
    title: "Tolerable Upper Intake Level for Individual Amino Acids in Humans: A Narrative Review of Recent Clinical Studies",
    pmid: "37062432", doi: "10.1016/j.advnut.2023.04.004", journal: "Advances in Nutrition", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/37062432/", sourceQuality: "Narrative review establishing human UL dose-response data" },
  { id: "src-pmid-27934655", sourceType: "Clinical study", sourceName: "PubMed",
    title: "Safety and Tolerability of Leucine Supplementation in Elderly Men",
    pmid: "27934655", doi: "10.3945/jn.116.234930", journal: "The Journal of Nutrition", publicationYear: "2016",
    url: "https://pubmed.ncbi.nlm.nih.gov/27934655/", sourceQuality: "Dose-response clinical study" },
  { id: "src-pmid-39722590", sourceType: "Mechanistic study", sourceName: "PubMed",
    title: "Gut microbes with the cntA/cntB genes determine TMAO production from L-carnitine intake and serve as a biomarker for precision nutrition",
    pmid: "39722590", doi: "10.1080/19490976.2024.2446374", journal: "Gut Microbes", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/39722590/", sourceQuality: "Multi-cohort mechanistic/metagenomic study" },
  { id: "src-pmid-23435582", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Arginine supplementation for improving maternal and neonatal outcomes in hypertensive disorder of pregnancy: a systematic review",
    pmid: "23435582", doi: "10.1177/1470320313475910", journal: "Journal of the Renin-Angiotensin-Aldosterone System", publicationYear: "2013",
    url: "https://pubmed.ncbi.nlm.nih.gov/23435582/", sourceQuality: "Meta-analysis of 7 RCTs, n=916" },
  { id: "src-pmid-32877810", sourceType: "Overview of systematic reviews", sourceName: "PubMed",
    title: "Effects of glutamine supplementation on critically ill patients: Focus on efficacy and safety",
    pmid: "32877810", doi: "10.1016/j.nut.2020.110960", journal: "Nutrition", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/32877810/", sourceQuality: "Overview of 17 systematic reviews, 117 RCTs, n=9933" },
];

const PHASE8_INGREDIENTS_SEED = [
  {
    id: "creatine", categoryId: "sports-nutrition-performance", name: "Creatine", commonName: "Creatine Monohydrate", scientificName: "Creatine monohydrate",
    description: "One of the most-studied sports-performance supplements, used to support strength and power output.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "Two independent 2025/2026 systematic reviews and meta-analyses of creatine supplementation and kidney function (19-21 RCTs each) found a small, statistically significant rise in serum creatinine, but no significant change in estimated glomerular filtration rate (eGFR) or urea — both review teams concluded this reflects increased metabolic turnover/creatinine production rather than true kidney impairment (Tsiaras et al., J Ren Nutr 2026, PMID 42035842; Naeini et al., BMC Nephrol 2025, PMID 41199218).",
    repQuickTakeaway: [
      "What it is: one of the most-studied sports supplements, used to support strength and power output.",
      "Important doctor-facing point: two separate, very recent (2025/2026) meta-analyses found creatine use raises serum creatinine slightly, but does NOT significantly change actual kidney filtration (eGFR) or urea (PMID 42035842, PMID 41199218) — this is a key distinction, because a doctor seeing elevated serum creatinine in a creatine user could otherwise misread it as kidney impairment when it's a benign metabolic artifact.",
    ].join("\n"),
    clinicalCheckpoints: [
      "If a patient using creatine has an elevated serum creatinine on routine labs, ask about creatine use before assuming kidney impairment — the best current evidence shows this is a common, benign artifact that doesn't track with actual eGFR/urea changes.",
      "This evidence covers short-to-medium-term use; both reviews note longer-term (over 1 year) data is still limited.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim creatine definitively has zero effect on any kidney-related lab value — it does raise serum creatinine measurably — but do not claim it causes kidney damage either, since eGFR and urea were not significantly affected in either meta-analysis.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum Creatine 1200 Mg 100 Caps.", chemicalForm: "Creatine monohydrate", compoundAmount: 1200, unit: "mg", servingSize: "2 capsules", notes: "Per label: creatine monohydrate 1,200mg per 2-capsule serving." },
    ],
  },
  {
    id: "bcaa", categoryId: "sports-nutrition-performance", name: "BCAA", commonName: "Branched-Chain Amino Acids", scientificName: "L-Leucine, L-Isoleucine, L-Valine",
    description: "A combination of three essential amino acids (leucine, isoleucine, valine) marketed to support muscle protein synthesis and recovery.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A narrative review establishing human tolerable upper intake levels found leucine (the most-studied BCAA component) well tolerated up to a breakpoint of roughly 35g/day in young adults and 30g/day in elderly adults (Elango, Adv Nutr 2023, PMID 37062432); a dedicated dose-response study found blood ammonia concentrations rose above normal levels at leucine intakes above that breakpoint (Elango et al., J Nutr 2016, PMID 27934655), indicating a real upper-limit safety signal at high doses rather than unlimited safety.",
    repQuickTakeaway: [
      "What it is: a combination of 3 essential amino acids (leucine, isoleucine, valine) for muscle protein synthesis/recovery support.",
      "Dose matters: human dose-finding studies found leucine (the main BCAA studied) well tolerated at typical doses, but blood ammonia rose above normal at very high intakes, giving a real, identified upper limit rather than an assumption of unlimited safety (PMID 37062432, PMID 27934655).",
    ].join("\n"),
    clinicalCheckpoints: [
      "Ask about total daily dose if the patient uses multiple protein/amino-acid products together — the identified safety signal (elevated blood ammonia) was dose-dependent at high cumulative leucine intake.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim BCAA/leucine has no upper safety limit — a dose-response study found blood ammonia rose above normal at high leucine intakes.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum Bcaa 100 Capsules", chemicalForm: "L-Leucine + L-Isoleucine + L-Valine", compoundAmount: 500, unit: "mg", servingSize: "2 capsules", notes: "Per label: L-Leucine 500mg + L-Isoleucine 320mg + L-Valine 440mg per 2-capsule serving." },
    ],
  },
  {
    id: "l-carnitine", categoryId: "sports-nutrition-performance", name: "L-Carnitine", commonName: "L-Carnitine", scientificName: "L-Carnitine",
    description: "An amino-acid derivative marketed for fat metabolism and exercise-recovery support.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "A 2024 multi-cohort mechanistic study confirmed that specific gut bacteria convert dietary/supplemental L-carnitine into trimethylamine N-oxide (TMAO), a metabolite that has been linked to cardiovascular risk in the broader research literature, and found that this conversion increases with L-carnitine supplementation itself (Wu et al., Gut Microbes 2024, PMID 39722590). This is a real, biologically confirmed pathway, not a theoretical concern, though the clinical significance for a given individual depends heavily on their specific gut microbiome composition.",
    repQuickTakeaway: [
      "What it is: an amino-acid derivative marketed for fat metabolism and exercise recovery.",
      "Worth knowing: gut bacteria in some people convert L-carnitine into TMAO, a metabolite linked to cardiovascular risk in the research literature — a 2024 study confirmed this conversion pathway increases with L-carnitine supplementation itself and identified the specific bacteria responsible (PMID 39722590). How much this matters varies person-to-person based on their gut microbiome.",
    ].join("\n"),
    clinicalCheckpoints: [
      "For patients with existing cardiovascular risk factors, this TMAO-production pathway is worth being aware of, even though individual risk varies by gut microbiome composition.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim L-carnitine supplementation has no connection to TMAO production — a 2024 mechanistic study confirmed gut bacteria convert it to TMAO and that supplementation increases this conversion.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum L-carnitine 500 Mg 60 Caps", chemicalForm: "L-carnitine", compoundAmount: 500, unit: "mg", servingSize: "1 capsule", notes: "Per label: L-carnitine 500mg per capsule." },
    ],
  },
  {
    id: "l-arginine", categoryId: "sports-nutrition-performance", name: "L-Arginine", commonName: "L-Arginine", scientificName: "L-Arginine",
    description: "An amino acid and nitric-oxide precursor marketed as a pre-workout/pump-support supplement.",
    evidenceLevel: "NOT_VERIFIED",
    drugInteractionSummary: "A meta-analysis of 7 RCTs (916 patients) found L-arginine supplementation produced a real, measurable reduction in diastolic blood pressure in patients with hypertensive disorders of pregnancy (Gui et al., J Renin Angiotensin Aldosterone Syst 2013, PMID 23435582) — direct clinical evidence that arginine's nitric-oxide-mediated blood-pressure-lowering effect is real, not just theoretical, which is the basis for caution combining it with antihypertensive medication or PDE5 inhibitors (e.g. sildenafil, which works through the same nitric-oxide pathway).",
    precautions: "A review establishing human tolerable upper intake levels found a no-observed-adverse-effect level (NOAEL) for arginine of 30g/day in healthy adults (Elango, Adv Nutr 2023, PMID 37062432).",
    repQuickTakeaway: [
      "What it is: an amino acid and nitric-oxide precursor, marketed as a pre-workout/pump-support supplement.",
      "Real mechanism, real effect: a clinical meta-analysis found arginine supplementation produces a genuine, measurable blood-pressure-lowering effect (PMID 23435582) — this is the same nitric-oxide pathway that prescription PDE5 inhibitors (like sildenafil) work through, which is the real basis for caution combining the two, not a theoretical worry.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Is the patient on an antihypertensive medication? Arginine has a demonstrated blood-pressure-lowering effect that could add to the medication's effect.",
      "Is the patient on a PDE5 inhibitor (sildenafil, tadalafil) or a nitrate? Both work through the same nitric-oxide pathway as arginine.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim arginine has no effect on blood pressure — a clinical meta-analysis found a real, measurable blood-pressure-lowering effect.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum L-arginine 1000mc 100 Caps", chemicalForm: "L-arginine HCl", compoundAmount: 1000, unit: "mg", servingSize: "2 capsules", notes: "Per label: L-arginine 1,000mg (as L-arginine HCl) per 2-capsule serving." },
    ],
  },
  {
    id: "l-glutamine", categoryId: "sports-nutrition-performance", name: "L-Glutamine", commonName: "L-Glutamine", scientificName: "L-Glutamine",
    description: "A conditionally essential amino acid marketed for recovery and gut-health support.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "An overview of 17 systematic reviews (117 RCTs, 9,933 patients) of glutamine supplementation in critically ill patients — a much higher-dose, clinically supervised context than an OTC sports supplement — found glutamine was not associated with a change in overall mortality, and may reduce infectious complications, with no safety signal identified even in this vulnerable population (Apostolopoulou et al., Nutrition 2020, PMID 32877810). This is reassuring general safety context rather than a direct study of OTC sports-supplement dosing.",
    repQuickTakeaway: [
      "What it is: a conditionally essential amino acid marketed for recovery and gut-health support.",
      "Reassuring context: a large overview of 117 clinical trials (9,933 patients) studied glutamine in critically ill hospital patients — a much higher-dose, more vulnerable population than typical supplement users — and found no mortality signal and possibly fewer infections, with no safety concern raised (PMID 32877810). This isn't a study of the OTC product specifically, but it's a reassuring safety signal even in a high-risk population.",
    ].join("\n"),
    clinicalCheckpoints: [
      "No specific interaction or contraindication was found in this review's research — flag this to the user/doctor as an area with limited direct OTC-dose safety data rather than asserting an unfounded caution.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim glutamine's safety at OTC sports-supplement doses is directly proven by the critically-ill-patient research — that population and dosing context is different; the finding is reassuring context, not a direct equivalence.",
    ].join("\n"),
    productMatches: [
      { productName: "ALFA Maximum L-glutamine 1000mg 100 Capsules", chemicalForm: "L-glutamine", compoundAmount: 1000, unit: "mg", servingSize: "2 capsules", notes: "Per label: L-glutamine 1,000mg per 2-capsule serving." },
    ],
  },
];

let phase8CategoriesSeedChecked = false;
const ensurePhase8CategoriesSeeded = singleFlight(async function ensurePhase8CategoriesSeeded() {
  if (phase8CategoriesSeedChecked) return;
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  await ensurePhase4CategoriesSeeded();
  await ensurePhase5CategoriesSeeded();
  await ensurePhase6CategoriesSeeded();
  await ensurePhase7CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE8_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase8CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE8_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase8CategoriesSeedChecked = true;
});

// ---------- Eye Health & Vision / Respiratory-Allergy-Seasonal Support
// (Recall Phase 9) ----------
// Correction to the Phase 5-8 planning round: these 2 categories were
// initially skipped as "no matching product," but that was an incomplete
// audit — Mason Natural Beta Carotene Vit A (labeled "Supports Healthy
// Vision") covers eye health, and NAC (already in the catalog as a
// prescription-grade mucolytic ingredient) has real respiratory evidence.
// Same sourcing discipline as every prior phase.
//
// NAC id collision note: the existing "nac" ingredient (Phase 4, category
// "nac") already owns the real competitor-product auto-links found in the
// user's market-analysis Excel. This entry uses a distinct name ("NAC
// (Respiratory)") rather than "NAC" so it does NOT collide in
// ensureCompetitorIngredientAutoLinking()'s exact-name-match Map — avoiding
// any risk of silently moving those existing real links away from the
// "nac" category. This entry surfaces our own product + respiratory-
// specific clinical content only; it does not duplicate competitor linking.
const PHASE9_SOURCES_SEED = [
  { id: "src-pmid-42514387", sourceType: "Review", sourceName: "PubMed",
    title: "Lycopene, Carotenoids, and Retinoids in Cancer Chemoprevention: Molecular Mechanisms and Clinical Implications",
    pmid: "42514387", doi: "10.3390/nu18142318", journal: "Nutrients", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42514387/", sourceQuality: "Narrative review" },
  { id: "src-pmid-37702300", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Antioxidant vitamin and mineral supplements for slowing the progression of age-related macular degeneration",
    pmid: "37702300", doi: "10.1002/14651858.CD000254.pub5", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/37702300/", sourceQuality: "Cochrane systematic review, 26 studies, n=11,952" },
  { id: "src-pmid-39413571", sourceType: "Systematic review / meta-analysis", sourceName: "PubMed",
    title: "Efficacy and safety of mucolytics in patients with stable chronic obstructive pulmonary disease",
    pmid: "39413571", doi: "10.1016/j.resinv.2024.10.004", journal: "Respiratory Investigation", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/39413571/", sourceQuality: "Meta-analysis of 23 RCTs" },
  { id: "src-pmid-31598901", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Effect of Orally Administered N-Acetylcysteine on Chronic Bronchitis: A Meta-analysis",
    pmid: "31598901", doi: "10.1007/s12325-019-01111-4", journal: "Advances in Therapy", publicationYear: "2019",
    url: "https://pubmed.ncbi.nlm.nih.gov/31598901/", sourceQuality: "Meta-analysis of 11 RCTs, n=1564" },
  { id: "src-pmid-19138505", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Fluticasone and N-acetylcysteine in primary care patients with COPD or chronic bronchitis",
    pmid: "19138505", doi: "10.1016/j.rmed.2008.11.003", journal: "Respiratory Medicine", publicationYear: "2009",
    url: "https://pubmed.ncbi.nlm.nih.gov/19138505/", sourceQuality: "3-year placebo-controlled RCT, n=286" },
];

const PHASE9_INGREDIENTS_SEED = [
  {
    id: "beta-carotene", categoryId: "eye-health-vision", name: "Beta Carotene (Vitamin A)", commonName: "Beta Carotene", scientificName: "Provitamin A (beta-carotene)",
    description: "A provitamin-A carotenoid marketed for eye/vision support, immune function, and cell health.",
    evidenceLevel: "NOT_VERIFIED",
    precautions: "Randomized trials of isolated high-dose beta-carotene supplementation have found null or harmful effects specifically in smokers, including a confirmed increased risk of lung cancer, mostly in former smokers — a finding distinct from and in contrast to the generally protective associations seen with dietary (food-based) carotenoid intake (Kalemoglu et al., Nutrients 2026, PMID 42514387; Evans & Lawrenson, Cochrane Database Syst Rev 2023, PMID 37702300). The same Cochrane review (the AREDS/AREDS2 eye-health trials) found antioxidant formulas including beta-carotene, vitamin C, E, and zinc probably slow progression of age-related macular degeneration in people who already have intermediate AMD, but the follow-on AREDS2 trial replaced beta-carotene with lutein/zeaxanthin specifically because of this lung-cancer signal.",
    repQuickTakeaway: [
      "What it is: a provitamin-A carotenoid marketed for eye/vision support.",
      "The single most important safety fact for this ingredient: large randomized trials found high-dose beta-carotene supplements increase lung cancer risk specifically in smokers and former smokers (PMID 42514387, PMID 37702300) — this is exactly why the follow-on AREDS2 eye-health trial replaced beta-carotene with lutein/zeaxanthin in its updated formula.",
      "For non-smokers with intermediate age-related macular degeneration specifically, the original AREDS antioxidant formula (including beta-carotene) showed a real benefit in slowing progression to late AMD (PMID 37702300) — so the risk is concentrated in smokers, not a blanket contraindication.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Does the patient currently smoke, or have a significant smoking history? This is the single most important question for this ingredient — the lung-cancer risk signal is specific to smokers and former smokers.",
      "Is this being used for general eye-health marketing, or does the patient have a diagnosed intermediate-stage AMD? The real evidence of benefit is specifically in that AMD population, not general eye-health maintenance.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not recommend this product to a current or former smoker without flagging the documented lung-cancer risk increase found in randomized trials — this is one of the most serious, well-established supplement safety findings in this entire catalog.",
      "Do not claim beta-carotene supplements are interchangeable with dietary carotenoid intake from food — the harmful trial findings are specific to isolated high-dose supplementation, not food-based intake.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural Beta Carotene Vit A", chemicalForm: "Beta-carotene (Vitamin A)", compoundAmount: 3750, unit: "mcg", servingSize: "1 softgel", notes: "Per label: Vitamin A 3,750mcg, as 100% beta-carotene (25,000 IU)." },
    ],
  },
  {
    id: "nac-respiratory", categoryId: "respiratory-allergy-seasonal-support", name: "NAC (Respiratory)", commonName: "NAC", scientificName: "N-Acetyl-L-Cysteine",
    description: "N-Acetyl-L-Cysteine used specifically in its mucolytic (mucus-thinning) role for chronic respiratory conditions — a different clinical angle from the general-antioxidant NAC entry elsewhere in this catalog.",
    evidenceLevel: "NOT_VERIFIED",
    evidenceSummary: "A 2024 systematic review and meta-analysis of 23 RCTs found mucolytics, including NAC, significantly reduced exacerbation and hospitalization rates and shortened exacerbation duration in patients with stable COPD, with a safety profile comparable to placebo (Ohnishi et al., Respir Investig 2024, PMID 39413571). A meta-analysis of 11 RCTs (1,564 patients) found oral NAC significantly reduced chronic bronchitis exacerbation frequency and improved symptoms versus placebo, without a significant increase in adverse effects, at doses under 1200mg/day for at least 3 months (Wei et al., Adv Ther 2019, PMID 31598901). However, this is not a uniform finding: a 3-year placebo-controlled RCT of 286 primary-care COPD/chronic bronchitis patients found oral NAC 600mg/day did NOT significantly improve exacerbation rate, quality of life, or FEV1 decline versus placebo (Schermer et al., Respir Med 2009, PMID 19138505) — so the honest picture is that meta-analyses lean positive, but not every individual trial has confirmed a benefit.",
    repQuickTakeaway: [
      "What it is: N-Acetyl-L-Cysteine used specifically for its mucolytic (mucus-thinning) effect in chronic respiratory conditions like COPD/chronic bronchitis — a different use case from the general-antioxidant NAC entry in this catalog's NAC category.",
      "Evidence picture, told honestly: meta-analyses pooling multiple trials found NAC reduces COPD/chronic bronchitis exacerbations and hospitalizations with a safety profile comparable to placebo (PMID 39413571, PMID 31598901) — but at least one well-designed 3-year RCT found no significant benefit at a lower dose (PMID 19138505). The evidence leans positive on balance, but isn't unanimous.",
    ].join("\n"),
    clinicalCheckpoints: [
      "Confirm the patient's diagnosis and current treatment plan for their respiratory condition — NAC here is a supplement-level mucolytic aid, not a replacement for prescribed COPD/asthma medications.",
      "Effective doses in the positive meta-analysis were under 1200mg/day for at least 3 months — a single dose or short course is unlikely to reflect the evidence base.",
    ].join("\n"),
    whatNotToClaim: [
      "Do not claim NAC is a universally proven respiratory treatment — one solid 3-year RCT found no significant benefit, even though pooled meta-analyses lean positive.",
      "Do not suggest NAC replaces a patient's prescribed respiratory medication (inhalers, steroids, etc.) — it was studied as an add-on, not a replacement.",
    ].join("\n"),
    productMatches: [
      { productName: "Mason Natural N-Acetyl-L-Cysteine (NAC) 60 caps", chemicalForm: "N-Acetyl-L-Cysteine", compoundAmount: 500, unit: "mg", servingSize: "1 capsule", notes: "Per the product's own ingredient text. Same physical product as the general NAC category entry — this entry covers its respiratory/mucolytic use case specifically." },
    ],
  },
];

let phase9CategoriesSeedChecked = false;
const ensurePhase9CategoriesSeeded = singleFlight(async function ensurePhase9CategoriesSeeded() {
  if (phase9CategoriesSeedChecked) return;
  await ensureRecallCategoriesSeeded();
  await ensureOurProductsMasterDataSeeded();
  await ensurePhase1CategoriesSeeded();
  await ensurePhase2CategoriesSeeded();
  await ensurePhase3CategoriesSeeded();
  await ensurePhase4CategoriesSeeded();
  await ensurePhase5CategoriesSeeded();
  await ensurePhase6CategoriesSeeded();
  await ensurePhase7CategoriesSeeded();
  await ensurePhase8CategoriesSeeded();

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const existingIngredientIds = new Set(existingIngredients.map((i) => i.id));
  const missingIngredientDefs = PHASE9_INGREDIENTS_SEED.filter((def) => !existingIngredientIds.has(def.id));
  if (missingIngredientDefs.length === 0) { phase9CategoriesSeedChecked = true; return; }

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE9_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const catalog = await db.getAllRows("ProductCatalog");
  const catalogByName = new Map(catalog.map((p) => [p.name, p]));
  const newIngredientRows = [];
  const newLinkRows = [];

  for (const def of missingIngredientDefs) {
    newIngredientRows.push({
      id: def.id, categoryId: def.categoryId, name: def.name, commonName: def.commonName || "", scientificName: def.scientificName || "",
      description: def.description || "", physiologicalRole: "", clinicalUses: "",
      evidenceSummary: def.evidenceSummary || "", evidenceLevel: def.evidenceLevel || "NOT_VERIFIED",
      precautions: def.precautions || "", contraindications: "", drugInteractionSummary: def.drugInteractionSummary || "",
      clinicalCheckpoints: def.clinicalCheckpoints || "", repQuickTakeaway: def.repQuickTakeaway || "", whatNotToClaim: def.whatNotToClaim || "", lastReviewed: "",
      absorptionTimingNotes: "", repTakeawayQuestions: "", repTakeaway30Second: "",
    });
    for (const m of def.productMatches || []) {
      const product = catalogByName.get(m.productName);
      if (!product) continue; // never invents a product — only links one that's already in the catalog
      newLinkRows.push({
        id: `rpi-${def.id}-${crypto.randomUUID()}`, productId: product.id, ingredientId: def.id,
        chemicalForm: m.chemicalForm || "", compoundAmount: m.compoundAmount ?? "", activeAmount: m.activeAmount ?? "", unit: m.unit || "",
        servingSize: m.servingSize || "", dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "PARTIALLY_VERIFIED",
        notes: m.notes || "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "Product catalog import", sourceUrl: "",
      });
    }
  }

  if (newIngredientRows.length) await db.appendRows("RecallIngredients", newIngredientRows);
  if (newLinkRows.length) await db.appendRows("RecallProductIngredients", newLinkRows);

  phase9CategoriesSeedChecked = true;
});

// ---------- Recall: Phase 10 — ingredient "importance"/efficacy enrichment
// ----------
// Phases 4-9 focused on precautions, contraindications, and drug
// interactions (the user's original "doctors need more safety information"
// request). This phase adds the complementary half: real PubMed/NCBI
// evidence for WHY each ingredient is used — its actual efficacy data —
// for ingredients whose existing entries were safety-only.
//
// Unlike every phase above, this one does not create new ingredients or
// categories — it UPDATES existing RecallIngredients rows via
// db.batchUpdateRows(), so it has no missing-id-filter + appendRows pattern.
// Idempotency instead works by checking whether the importance text is
// already present in repQuickTakeaway before appending to it (appending
// twice is the real risk here, since this never inserts new rows).
//
// RecallView.jsx only renders repQuickTakeaway, clinicalCheckpoints, and
// whatNotToClaim — evidenceSummary is stored but not shown in the current
// UI. So the efficacy text is appended to repQuickTakeaway (preserving
// whatever safety content is already there) rather than only filling the
// unrendered evidenceSummary field.
const PHASE10_SOURCES_SEED = [
  { id: "src-pmid-38888087", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Optimizing the Time and Dose of Melatonin as a Sleep-Promoting Drug: A Systematic Review of Randomized Controlled Trials and Dose-Response Meta-Analysis",
    pmid: "38888087", doi: "10.1111/jpi.12985", journal: "Journal of Pineal Research", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/38888087/", sourceQuality: "Dose-response meta-analysis of 26 RCTs, n=1689" },
  { id: "src-pmid-36179487", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Efficacy of melatonin for chronic insomnia: Systematic reviews and meta-analyses",
    pmid: "36179487", doi: "10.1016/j.smrv.2022.101692", journal: "Sleep Medicine Reviews", publicationYear: "2022",
    url: "https://pubmed.ncbi.nlm.nih.gov/36179487/", sourceQuality: "Meta-analysis of 24 RCTs" },
  { id: "src-pmid-33420602", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Efficacy of Valerian Extract on Sleep Quality after Coronary Artery Bypass Graft Surgery: A Triple-Blind Randomized Controlled Trial",
    pmid: "33420602", doi: "10.1007/s11655-020-2727-1", journal: "Chinese Journal of Integrative Medicine", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/33420602/", sourceQuality: "Triple-blind RCT, n=72" },
  { id: "src-pmid-40580481", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Effects of Garlic Supplementation on Cardiovascular Risk Factors in Adults: A Comprehensive Updated Systematic Review and Meta-Analysis of Randomized Controlled Trials",
    pmid: "40580481", doi: "10.1093/nutrit/nuaf090", journal: "Nutrition Reviews", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/40580481/", sourceQuality: "Meta-analysis of 108 RCTs, n=7137" },
  { id: "src-pmid-39683546", sourceType: "Systematic review", sourceName: "PubMed",
    title: "Polyphenol Intervention Ameliorates Non-Alcoholic Fatty Liver Disease: An Updated Comprehensive Systematic Review",
    pmid: "39683546", doi: "10.3390/nu16234150", journal: "Nutrients", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/39683546/", sourceQuality: "Systematic review of 29 RCTs, n=1840" },
  { id: "src-pmid-28723522", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Efficacy and Safety of Hexanic Lipidosterolic Extract of Serenoa repens (Permixon) in the Treatment of Lower Urinary Tract Symptoms Due to Benign Prostatic Hyperplasia",
    pmid: "28723522", doi: "10.1016/j.euf.2016.04.002", journal: "European Urology Focus", publicationYear: "2016",
    url: "https://pubmed.ncbi.nlm.nih.gov/28723522/", sourceQuality: "Meta-analysis of 12 RCTs, extract-specific" },
  { id: "src-pmid-32418876", sourceType: "Letter/commentary", sourceName: "PubMed",
    title: "New Evidence Changing Clinical Practice or Misunderstanding of Statistical Analyses? The Case of Serenoa repens and alpha-Blockers",
    pmid: "32418876", doi: "10.1016/j.euf.2020.03.011", journal: "European Urology Focus", publicationYear: "2020",
    url: "https://pubmed.ncbi.nlm.nih.gov/32418876/", sourceQuality: "Commentary citing Cochrane/network meta-analysis findings" },
  { id: "src-pmid-36728740", sourceType: "Umbrella review", sourceName: "PubMed",
    title: "Efficacy and safety of herbal medicine on dementia and cognitive function: An umbrella review of systematic reviews and meta-analysis",
    pmid: "36728740", doi: "10.1002/ptr.7759", journal: "Phytotherapy Research", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/36728740/", sourceQuality: "Umbrella review of 37 articles covering 13 herbal medicines" },
  { id: "src-pmid-42322087", sourceType: "Umbrella review", sourceName: "PubMed",
    title: "Treatment of Nausea and Vomiting With Zingiber officinale in Pregnancy: An Umbrella Review of Systematic Reviews With Meta-Synthesis",
    pmid: "42322087", doi: "10.1002/ptr.70405", journal: "Phytotherapy Research", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42322087/", sourceQuality: "Umbrella review of 18 systematic reviews" },
  { id: "src-pmid-36969661", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "The efficacy and safety of complementary and alternative medicine in the treatment of nausea and vomiting during pregnancy: A systematic review and meta-analysis",
    pmid: "36969661", doi: "10.3389/fpubh.2023.1108756", journal: "Frontiers in Public Health", publicationYear: "2023",
    url: "https://pubmed.ncbi.nlm.nih.gov/36969661/", sourceQuality: "Meta-analysis of 33 RCTs" },
  { id: "src-pmid-42765482", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Resistance training combined with creatine supplementation: a three-level meta-analysis of multidimensional outcomes from strength enhancement to body composition remodeling",
    pmid: "42765482", doi: "10.1080/15502783.2026.2718316", journal: "Journal of the International Society of Sports Nutrition", publicationYear: "2026",
    url: "https://pubmed.ncbi.nlm.nih.gov/42765482/", sourceQuality: "Meta-analysis of 63 studies, n=1489" },
  { id: "src-pmid-40944139", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "The Effects of Creatine Supplementation on Upper- and Lower-Body Strength and Power: A Systematic Review and Meta-Analysis",
    pmid: "40944139", doi: "10.3390/nu17172748", journal: "Nutrients", publicationYear: "2025",
    url: "https://pubmed.ncbi.nlm.nih.gov/40944139/", sourceQuality: "Meta-analysis of 69 studies, n=1937" },
  { id: "src-pmid-23775705", sourceType: "Systematic review (Cochrane)", sourceName: "Cochrane",
    title: "Zinc for the common cold",
    pmid: "23775705", doi: "10.1002/14651858.CD001364.pub4", journal: "Cochrane Database of Systematic Reviews", publicationYear: "2013",
    url: "https://pubmed.ncbi.nlm.nih.gov/23775705/", sourceQuality: "Cochrane review, 16 therapeutic + 2 preventive trials" },
  { id: "src-pmid-34385227", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Probiotics for the prevention of antibiotic-associated diarrhoea: a systematic review and meta-analysis",
    pmid: "34385227", doi: "10.1136/bmjopen-2020-043054", journal: "BMJ Open", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/34385227/", sourceQuality: "Meta-analysis of 42 RCTs, n=11,305" },
  { id: "src-pmid-33234881", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Probiotics for the Prevention of Antibiotic-associated Diarrhea in Adults: A Meta-Analysis of Randomized Placebo-Controlled Trials",
    pmid: "33234881", doi: "10.1097/MCG.0000000000001464", journal: "Journal of Clinical Gastroenterology", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/33234881/", sourceQuality: "Meta-analysis of 36 RCTs, n=9312" },
  { id: "src-pmid-28879195", sourceType: "Systematic review", sourceName: "PubMed",
    title: "A Review of the Use of Biotin for Hair Loss",
    pmid: "28879195", doi: "10.1159/000462981", journal: "Skin Appendage Disorders", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/28879195/", sourceQuality: "Systematic review of case reports and RCTs" },
  { id: "src-pmid-28628687", sourceType: "Review", sourceName: "PubMed",
    title: "The Infatuation With Biotin Supplementation: Is There Truth Behind Its Rising Popularity?",
    pmid: "28628687", doi: "", journal: "Journal of Drugs in Dermatology", publicationYear: "2017",
    url: "https://pubmed.ncbi.nlm.nih.gov/28628687/", sourceQuality: "Comparative literature review" },
  { id: "src-pmid-25287168", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Lipase Supplementation before a High-Fat Meal Reduces Perceptions of Fullness in Healthy Subjects",
    pmid: "25287168", doi: "10.5009/gnl14005", journal: "Gut and Liver", publicationYear: "2015",
    url: "https://pubmed.ncbi.nlm.nih.gov/25287168/", sourceQuality: "Double-blind placebo-controlled crossover RCT, n=16" },
  { id: "src-pmid-30938579", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Effect of Branched-Chain Amino Acid Supplementation on Muscle Soreness following Exercise: A Meta-Analysis",
    pmid: "30938579", doi: "10.1024/0300-9831/a000543", journal: "International Journal for Vitamin and Nutrition Research", publicationYear: "2019",
    url: "https://pubmed.ncbi.nlm.nih.gov/30938579/", sourceQuality: "Meta-analysis of 8 studies" },
  { id: "src-pmid-34842765", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "Clinical Effects of L-Carnitine Supplementation on Physical Performance in Healthy Subjects",
    pmid: "34842765", doi: "10.3390/jfmk6040093", journal: "Journal of Functional Morphology and Kinesiology", publicationYear: "2021",
    url: "https://pubmed.ncbi.nlm.nih.gov/34842765/", sourceQuality: "Systematic review and meta-analysis of 30 publications" },
  { id: "src-pmid-18801111", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "A double-blind, randomized, pilot dose-finding study of maca root (L. meyenii) for the management of SSRI-induced sexual dysfunction",
    pmid: "18801111", doi: "10.1111/j.1755-5949.2008.00052.x", journal: "CNS Neuroscience & Therapeutics", publicationYear: "2008",
    url: "https://pubmed.ncbi.nlm.nih.gov/18801111/", sourceQuality: "Double-blind pilot RCT, n=20" },
  { id: "src-pmid-38931247", sourceType: "Randomized controlled trial", sourceName: "PubMed",
    title: "Effects of Acute Guarana Ingestion on Mental Performance and Vagal Modulation Compared to a Low Dose of Caffeine",
    pmid: "38931247", doi: "10.3390/nu16121892", journal: "Nutrients", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/38931247/", sourceQuality: "Double-blind crossover RCT, n=20" },
  { id: "src-pmid-38555190", sourceType: "Meta-analysis", sourceName: "PubMed",
    title: "N-acetylcysteine Treatment in Chronic Obstructive Pulmonary Disease (COPD) and Chronic Bronchitis/Pre-COPD: Distinct Meta-analyses",
    pmid: "38555190", doi: "10.1016/j.arbres.2024.03.010", journal: "Archivos de Bronconeumologia", publicationYear: "2024",
    url: "https://pubmed.ncbi.nlm.nih.gov/38555190/", sourceQuality: "Meta-analysis of 20 studies" },
];

const INGREDIENT_IMPORTANCE_ENRICHMENT = [
  {
    id: "melatonin",
    evidenceSummary: "A dose-response meta-analysis of 26 RCTs found melatonin reduces sleep onset latency and increases total sleep time, peaking around 4mg/day taken ~3 hours before desired bedtime (PMID 38888087). A separate meta-analysis of 24 RCTs found melatonin was not significantly effective for sleep onset latency, total sleep time, or sleep efficiency in adults specifically with chronic insomnia, though it was effective in children/adolescents and in insomnia comorbid with another condition (PMID 36179487).",
    importanceAddition: "Why this matters (efficacy evidence), told honestly: a 2024 dose-response meta-analysis of 26 RCTs found melatonin reduces sleep onset latency and increases total sleep time, with effects peaking around 4mg/day taken about 3 hours before the desired bedtime (PMID 38888087). But a separate meta-analysis of 24 RCTs found melatonin was NOT significantly effective for sleep onset latency, total sleep time, or sleep efficiency in adults specifically with chronic insomnia — it was only clearly effective in children/adolescents and in insomnia comorbid with another condition (PMID 36179487). Melatonin's real-world benefit in healthy adults with simple insomnia is more modest than its popularity suggests.",
  },
  {
    id: "valerian",
    evidenceSummary: "A triple-blind RCT in post-cardiac-surgery patients found 530mg of valerian root extract nightly for 30 nights significantly improved total sleep quality, sleep latency, sleep duration, sleep efficiency, and daytime dysfunction on the Pittsburgh Sleep Quality Index versus placebo, with no effect on coagulation markers (PMID 33420602).",
    importanceAddition: "Why this matters (efficacy evidence): a triple-blind randomized controlled trial in post-cardiac-surgery patients found 530mg of valerian root extract nightly for 30 nights significantly improved total sleep quality, sleep latency, sleep duration, sleep efficiency, and daytime dysfunction versus placebo, with no measurable effect on coagulation markers (PMID 33420602).",
  },
  {
    id: "garlic",
    evidenceSummary: "A 2026 meta-analysis of 108 RCTs (7,137 participants) found garlic supplementation significantly improved triglycerides, total and LDL cholesterol, HDL cholesterol, fasting glucose, insulin resistance, systolic/diastolic blood pressure, and inflammatory/oxidative-stress markers, though it did not significantly affect ALT, BMI, or several other markers (PMID 40580481).",
    importanceAddition: "Why this matters (efficacy evidence): a large 2026 meta-analysis of 108 randomized controlled trials (7,137 participants) found garlic supplementation significantly improved triglycerides, total and LDL cholesterol, HDL cholesterol, fasting glucose, insulin resistance, blood pressure, and inflammatory/oxidative-stress markers (PMID 40580481) — the evidence base behind garlic's cardiovascular-support positioning, separate from the antiplatelet/bleeding-risk caution already noted for this ingredient.",
  },
  {
    id: "milk-thistle",
    evidenceSummary: "A 2024 systematic review of polyphenol supplements for non-alcoholic fatty liver disease found most trials of silymarin (milk thistle's active compound) showed reductions in liver enzymes and improved lipid profile, though no consistent change in inflammatory cytokine levels (PMID 39683546).",
    importanceAddition: "Why this matters (efficacy evidence): a 2024 systematic review of polyphenol supplements for non-alcoholic fatty liver disease found most trials of silymarin (milk thistle's active compound) showed reductions in liver enzymes and improved lipid profile, though no consistent change in inflammatory cytokine levels (PMID 39683546) — evidence for silymarin as an adjunct in existing liver conditions, not a general-population liver \"cleanse.\"",
  },
  {
    id: "saw-palmetto",
    evidenceSummary: "A meta-analysis of 12 RCTs found the specific hexanic lipidosterolic extract \"Permixon\" significantly reduced BPH symptoms and improved urinary flow versus placebo, performing as well as tamsulosin or short-term finasteride with fewer sexual side effects (PMID 28723522). A separate Cochrane-level analysis found generic Serenoa repens extracts overall showed no significant benefit over placebo (PMID 32418876) — the effect appears extract-specific, not universal to the ingredient name.",
    importanceAddition: "Why this matters (efficacy evidence), told honestly: the evidence is extract-specific, not universal to all saw palmetto products. A meta-analysis of 12 RCTs found the specific hexanic lipidosterolic extract \"Permixon\" significantly reduced BPH urinary symptoms and improved flow rate versus placebo, performing as well as tamsulosin or short-term finasteride with notably fewer sexual side effects (PMID 28723522). But a separate Cochrane-level analysis found generic Serenoa repens extracts overall showed no significant benefit over placebo (PMID 32418876) — which extract/formulation a patient uses matters more than the ingredient name alone.",
  },
  {
    id: "ginkgo-biloba",
    evidenceSummary: "A 2023 umbrella review grading evidence across 13 herbal medicines for dementia/cognitive function rated Ginkgo biloba's evidence as only \"weak\" — it was not among the 3 herbs the review found \"suggestive\" evidence for (PMID 36728740).",
    importanceAddition: "Why this matters (efficacy evidence), told honestly: a 2023 umbrella review grading evidence across 13 herbal medicines for dementia/cognitive function rated Ginkgo biloba's evidence as only \"weak\" — it was NOT among the 3 herbs the same review found \"suggestive\" evidence for (PMID 36728740). Don't oversell Ginkgo's cognitive benefit; the best current evidence synthesis does not place it among the stronger-evidence herbal options for cognition.",
  },
  {
    id: "ginger",
    evidenceSummary: "Two recent systematic reviews/meta-analyses (18 and 33 studies respectively) found ginger supplementation (typically 450-1950mg/day) significantly reduces the severity and frequency of nausea and vomiting of pregnancy, with efficacy comparable to vitamin B6 and conventional antiemetics and no increased risk of adverse effects such as miscarriage (PMID 42322087, PMID 36969661).",
    importanceAddition: "Why this matters (efficacy evidence): ginger's best-supported real-world use is nausea and vomiting in pregnancy. Two recent systematic reviews/meta-analyses (18 and 33 studies respectively) found ginger supplementation, typically 450-1950mg/day, significantly reduces the severity and frequency of nausea and vomiting of pregnancy, with efficacy comparable to vitamin B6 and conventional antiemetics and no increased risk of adverse effects such as miscarriage (PMID 42322087, PMID 36969661).",
  },
  {
    id: "creatine",
    evidenceSummary: "Two large, recent meta-analyses (63 studies/1,489 participants and 69 studies/1,937 participants) confirm creatine combined with resistance training produces measurable increases in upper- and lower-body strength, muscular power, and lean body mass versus resistance training alone, with effects strongest in younger adults and males (PMID 42765482, PMID 40944139).",
    importanceAddition: "Why this matters (efficacy evidence): this is one of the best-evidenced ingredients in this entire catalog. Two large, recent meta-analyses (63 studies/1,489 participants and 69 studies/1,937 participants) confirm that creatine combined with resistance training produces real, measurable increases in upper- and lower-body strength, muscular power, and lean body mass compared to resistance training alone, with effects strongest in younger adults and males (PMID 42765482, PMID 40944139).",
  },
  {
    id: "zinc",
    evidenceSummary: "A Cochrane systematic review of 16 therapeutic trials found zinc taken within 24 hours of cold-symptom onset significantly reduced the duration of common cold symptoms by about 1 day on average, though it did not significantly reduce symptom severity (PMID 23775705).",
    importanceAddition: "Why this matters (efficacy evidence): a Cochrane systematic review of 16 therapeutic trials found zinc taken within 24 hours of cold-symptom onset significantly reduced the duration of common cold symptoms by about 1 day on average, though it did not significantly reduce symptom severity (PMID 23775705). This benefit must be weighed against zinc's own adverse effects — bad taste and nausea were also significantly more common than placebo in the same review.",
  },
  {
    id: "probiotic",
    evidenceSummary: "Two independent meta-analyses (42 studies/11,305 patients, and 36 studies/9,312 patients) found that taking a probiotic alongside antibiotics reduces the risk of antibiotic-associated diarrhea in adults by roughly 37-38%, with no significant increase in adverse events (PMID 34385227, PMID 33234881).",
    importanceAddition: "Why this matters (efficacy evidence): this is one of the best-supported uses for probiotics. Two independent meta-analyses (42 studies/11,305 patients, and 36 studies/9,312 patients) both found that taking a probiotic alongside antibiotics reduces the risk of antibiotic-associated diarrhea in adults by roughly 37-38%, with no significant increase in adverse events — benefit was strongest with Lactobacillus/Bifidobacterium strains at higher doses, started early in the antibiotic course (PMID 34385227, PMID 33234881).",
  },
  {
    id: "biotin-hsn",
    evidenceSummary: "Two independent reviews found no randomized controlled trials demonstrating that biotin supplementation improves hair or nail growth in healthy individuals without an underlying deficiency — documented benefit is essentially limited to confirmed biotin deficiency or specific pathologies like brittle nail syndrome (PMID 28879195, PMID 28628687).",
    importanceAddition: "Why this matters (efficacy evidence), told honestly: despite biotin's popularity for hair/skin/nails, two independent reviews found no randomized controlled trials demonstrating that biotin supplementation improves hair or nail growth in healthy individuals without an underlying deficiency — documented benefit is essentially limited to confirmed biotin deficiency or specific pathologies like brittle nail syndrome (PMID 28879195, PMID 28628687). Set expectations accordingly: in healthy people, this is a popularity-driven product, not a strongly evidence-backed one.",
  },
  {
    id: "digestive-enzymes",
    evidenceSummary: "A small double-blind, placebo-controlled crossover study (16 healthy adults) found acid-resistant lipase taken before a high-fat meal significantly reduced reported stomach fullness versus placebo, though it did not significantly affect bloating, nausea, or gastric myoelectrical activity (PMID 25287168).",
    importanceAddition: "Why this matters (efficacy evidence): a small double-blind, placebo-controlled crossover study (16 healthy adults) found acid-resistant lipase taken before a high-fat meal significantly reduced reported stomach fullness versus placebo, though it did not significantly affect bloating, nausea, or gastric myoelectrical activity (PMID 25287168). This is modest, single-study evidence in healthy volunteers for mild postprandial fullness — a different clinical context from prescription pancreatic enzyme replacement therapy used for diagnosed exocrine pancreatic insufficiency.",
  },
  {
    id: "bcaa",
    evidenceSummary: "A meta-analysis of 8 studies found BCAA supplementation produced a significant, large reduction in delayed-onset muscle soreness (DOMS) following exercise compared to placebo (PMID 30938579).",
    importanceAddition: "Why this matters (efficacy evidence): a meta-analysis of 8 studies found BCAA supplementation produced a significant, large reduction in delayed-onset muscle soreness (DOMS) following exercise compared to placebo (PMID 30938579).",
  },
  {
    id: "l-carnitine",
    evidenceSummary: "A systematic review and meta-analysis found L-carnitine supplementation significantly increased maximal oxygen consumption (VO2) and serum carnitine levels at specific doses (around 2g/day for 3-4 weeks), though it did not significantly change serum lactate (PMID 34842765).",
    importanceAddition: "Why this matters (efficacy evidence): a systematic review and meta-analysis found L-carnitine supplementation significantly increased maximal oxygen consumption (VO2) and serum carnitine levels at specific doses, around 2g/day for 3-4 weeks, though it did not significantly change serum lactate — the performance benefit is real but dose-dependent, not seen on every exercise-physiology marker tested (PMID 34842765).",
  },
  {
    id: "maca",
    evidenceSummary: "A small double-blind, randomized pilot dose-finding trial (20 patients) found higher-dose maca (3.0g/day) significantly improved sexual dysfunction scores and libido in patients with SSRI-induced sexual dysfunction, while a lower dose (1.5g/day) did not reach significance (PMID 18801111).",
    importanceAddition: "Why this matters (efficacy evidence): a small double-blind, randomized pilot dose-finding trial (20 patients) found higher-dose maca (3.0g/day) significantly improved sexual dysfunction scores and libido in patients with SSRI-induced sexual dysfunction, while a lower dose (1.5g/day) did not reach significance (PMID 18801111) — maca's traditional aphrodisiac reputation has some real, dose-dependent clinical support, though from a small pilot study.",
  },
  {
    id: "guarana",
    evidenceSummary: "A 2024 double-blind crossover trial found neither acute guarana (500mg, ~130mg caffeine) nor a low dose of caffeine alone (100mg) significantly improved cognitive performance or mood versus placebo in healthy adults (PMID 38931247).",
    importanceAddition: "Why this matters (efficacy evidence), told honestly: a 2024 double-blind crossover trial found that neither acute guarana (500mg, ~130mg caffeine) nor a low dose of caffeine alone (100mg) significantly improved cognitive performance or mood versus placebo in healthy adults (PMID 38931247). This challenges the common \"natural energy booster\" marketing framing — at least at these doses, in this trial, the acute cognitive-boost claim was not confirmed.",
  },
  {
    id: "nac",
    evidenceSummary: "A 2024 meta-analysis of 20 studies found NAC significantly reduced the frequency of exacerbations and improved respiratory symptoms/quality of life in patients with COPD or chronic bronchitis compared to placebo (PMID 38555190).",
    importanceAddition: "Why this matters (efficacy evidence): a 2024 meta-analysis of 20 studies found NAC significantly reduced the frequency of exacerbations and improved respiratory symptoms and quality of life in patients with COPD or chronic bronchitis compared to placebo (PMID 38555190) — the main evidence-backed clinical use behind this ingredient, distinct from its antioxidant/glutathione-precursor marketing framing.",
  },
];

let phase10ImportanceEnrichmentChecked = false;
const ensureIngredientImportanceEnriched = singleFlight(async function ensureIngredientImportanceEnriched() {
  if (phase10ImportanceEnrichmentChecked) return;
  await ensurePhase9CategoriesSeeded();

  const existingSources = await db.getAllRows("RecallResearchSources");
  const existingSourceIds = new Set(existingSources.map((s) => s.id));
  const newSources = PHASE10_SOURCES_SEED.filter((s) => !existingSourceIds.has(s.id));
  if (newSources.length) {
    await db.appendRows("RecallResearchSources", newSources.map((s) => ({
      id: s.id, sourceType: s.sourceType, sourceName: s.sourceName, title: s.title, authors: "",
      journal: s.journal || "", pmid: s.pmid || "", pmcid: "", doi: s.doi || "", url: s.url || "",
      publicationYear: s.publicationYear || "", sourceDate: "", sourceQuality: s.sourceQuality || "", notes: "",
    })));
  }

  const existingIngredients = await db.getAllRows("RecallIngredients");
  const byId = new Map(existingIngredients.map((i) => [i.id, i]));
  const updates = [];
  for (const def of INGREDIENT_IMPORTANCE_ENRICHMENT) {
    const row = byId.get(def.id);
    if (!row) continue; // never invents an ingredient that doesn't exist
    const patch = {};
    if (!row.evidenceSummary && def.evidenceSummary) patch.evidenceSummary = def.evidenceSummary;
    const currentTakeaway = row.repQuickTakeaway || "";
    if (def.importanceAddition && !currentTakeaway.includes(def.importanceAddition)) {
      patch.repQuickTakeaway = currentTakeaway ? `${currentTakeaway}\n${def.importanceAddition}` : def.importanceAddition;
    }
    if (Object.keys(patch).length) updates.push({ id: def.id, patch });
  }
  if (updates.length) await db.batchUpdateRows("RecallIngredients", updates);

  phase10ImportanceEnrichmentChecked = true;
});

// ---------- Recall: auto-link ANY competitor product into its matching
// category, by shared ingredient ----------
// Not a one-time seed step like the functions above — a competitor product
// can get its genericName filled in at any time (manual research, bulk
// import, or the name-derived backfill), and the moment that happens it
// should show up in the matching category's comparison table without
// anyone manually searching for it and clicking "Add existing competitor".
// Runs on every category read; cheap (a handful of full-table reads plus
// in-memory matching) and safe to re-run (the existing-relationship check
// below makes it a no-op once a pair is already linked) — this is the same
// "recompute live, never trust what was last written" approach already
// used for research-status derivation elsewhere in this file, not a new
// pattern.
//
// Matching is by EXACT (case-insensitive) ingredient name, never a fuzzy
// guess: a competitor's genericName is split on commas (it's already a
// comma-separated ingredient list, e.g. "Vitamin B12, Vitamin B1"), and
// each piece is checked against real RecallIngredients.name values. A term
// that doesn't exactly match a real ingredient name is simply not linked —
// never partially matched or inferred.
const ensureCompetitorIngredientAutoLinking = singleFlight(async function ensureCompetitorIngredientAutoLinking() {
  const norm = (s) => String(s || "").trim().toLowerCase();
  const [allIngredients, links, competitorProducts, existingRels] = await Promise.all([
    db.getAllRows("RecallIngredients"),
    db.getAllRows("RecallProductIngredients"),
    db.getAllRows("CompetitorProducts"),
    db.getAllRows("RecallCompetitorRelationships"),
  ]);
  const categoryIdByIngredientId = new Map(allIngredients.map((i) => [i.id, i.categoryId]));
  const anchorProductIdByCategory = new Map();
  for (const link of links) {
    const categoryId = categoryIdByIngredientId.get(link.ingredientId);
    if (categoryId && !anchorProductIdByCategory.has(categoryId)) anchorProductIdByCategory.set(categoryId, link.productId);
  }
  if (anchorProductIdByCategory.size === 0) return; // no our-products loaded into any category yet

  const categoryIdByNormalizedIngredientName = new Map(allIngredients.map((i) => [norm(i.name), i.categoryId]));
  const existingRelKeys = new Set(existingRels.map((r) => `${r.ourProductId}|${r.competitorProductId}`));
  const newRels = [];
  for (const cp of competitorProducts) {
    if (!cp.genericName) continue;
    const matchedCategoryIds = new Set(
      cp.genericName.split(",").map((term) => categoryIdByNormalizedIngredientName.get(norm(term))).filter(Boolean)
    );
    for (const categoryId of matchedCategoryIds) {
      const anchorProductId = anchorProductIdByCategory.get(categoryId);
      if (!anchorProductId) continue;
      const relKey = `${anchorProductId}|${cp.id}`;
      if (existingRelKeys.has(relKey)) continue;
      newRels.push({
        id: `cr-auto-${crypto.randomUUID()}`, ourProductId: anchorProductId, competitorProductId: cp.id,
        comparisonType: "dose-and-form-comparison", notes: "", sourceIds: "", createdAt: new Date().toISOString(),
      });
      existingRelKeys.add(relKey);
    }
  }
  if (newRels.length) await db.appendRows("RecallCompetitorRelationships", newRels);
});

// ---------- Recall: one-time removal of miscategorized/excluded competitor brands ----------
// The bulk retail price-list import that seeded most of CompetitorProducts
// (predates this session) included our OWN brands -- "Mason" and
// "Alfa"/"Alfa Sports" -- as if they were competitor rows, which is exactly
// backwards: they're our own products, not a rival brand, and showing them
// as a "competitor" in a category comparison is a real data error, not a
// judgment call. "Healthy Sense" is a genuine Lebanese-market brand (it's
// in the user-provided market reference list) but was explicitly requested
// for removal too. Matched by EXACT competitorName (case-insensitive), never
// a substring of the product name, so this can't collateral-damage an
// unrelated brand that merely mentions one of these words.
//
// A real, permanent delete (per explicit instruction) -- not a "hide from
// comparisons" toggle. Uses replaceAllRows (one clear + one rewrite per
// table) instead of looping deleteRowById per row, which would repeat the
// exact Sheets-API-quota mistake already fixed once this session for a
// table this size.
const EXCLUDED_COMPETITOR_BRAND_NAMES = ["mason", "mason natural", "alfa", "alfa sports", "healthy sense"];
let excludedCompetitorBrandsRemoved = false;
const ensureExcludedCompetitorBrandsRemoved = singleFlight(async function ensureExcludedCompetitorBrandsRemoved() {
  if (excludedCompetitorBrandsRemoved) return;
  const norm = (s) => String(s || "").trim().toLowerCase();
  const [products, listings, rels, conflicts] = await Promise.all([
    db.getAllRows("CompetitorProducts"),
    db.getAllRows("RecallRetailerListings"),
    db.getAllRows("RecallCompetitorRelationships"),
    db.getAllRows("RecallFieldConflicts"),
  ]);
  const removedIds = new Set(products.filter((p) => EXCLUDED_COMPETITOR_BRAND_NAMES.includes(norm(p.competitorName))).map((p) => p.id));
  if (removedIds.size === 0) { excludedCompetitorBrandsRemoved = true; return; }

  const keptProducts = products.filter((p) => !removedIds.has(p.id));
  const keptListings = listings.filter((l) => !removedIds.has(l.competitorProductId));
  const keptRels = rels.filter((r) => !removedIds.has(r.competitorProductId));
  const keptConflicts = conflicts.filter((c) => !(c.entityType === "CompetitorProducts" && removedIds.has(c.entityId)));

  // Only rewrite a table that actually lost rows — a table with nothing to
  // remove doesn't need a clear+rewrite round trip.
  await db.replaceAllRows("CompetitorProducts", keptProducts);
  if (keptListings.length !== listings.length) await db.replaceAllRows("RecallRetailerListings", keptListings);
  if (keptRels.length !== rels.length) await db.replaceAllRows("RecallCompetitorRelationships", keptRels);
  if (keptConflicts.length !== conflicts.length) await db.replaceAllRows("RecallFieldConflicts", keptConflicts);

  excludedCompetitorBrandsRemoved = true;
});

// ---------- Recall Phase 2D: research status derivation + editing ----------
// A record's researchStatus/missingFields are ALWAYS derived here from its
// own current field values — never accepted verbatim from a client patch.
// This is what keeps "VERIFIED" meaningful (a manager can't just declare
// it) and keeps the missing-information checklist honest as fields get
// filled in. These required-field lists are this phase's own definition —
// the architecture didn't previously specify one — and are disclosed here
// (and in the implementation report) for review/override.
const OUR_PRODUCT_REQUIRED_FIELDS = [
  { key: "chemicalForm", label: "chemical form" },
  { key: "compoundAmount", label: "amount" },
  { key: "dosageForm", label: "dosage form" },
  { key: "servingSize", label: "serving size" },
  { key: "dailyAmount", label: "recommended daily use" },
  { key: "ingredients", label: "complete ingredients" },
  { key: "sourceUrl", label: "manufacturer source URL" },
  { key: "sku", label: "SKU" },
];
const COMPETITOR_PRODUCT_REQUIRED_FIELDS = [
  { key: "genericName", label: "chemical form" },
  { key: "dosage", label: "amount" },
  { key: "form", label: "dosage form" },
  { key: "packSize", label: "pack size" },
  { key: "ingredients", label: "complete ingredients" },
  { key: "sourceUrl", label: "manufacturer source URL" },
  { key: "sku", label: "SKU" },
];

function isFieldFilled(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return v.trim() !== "" && v.trim() !== "[]";
  return true;
}

// hasOpenConflict: true if any RecallFieldConflicts row for this record still
// has status "CONFLICT" (not yet resolved).
function deriveResearchStatus(record, requiredFields, hasOpenConflict) {
  if (hasOpenConflict) return "CONFLICT";
  const presentCount = requiredFields.filter((f) => isFieldFilled(record[f.key])).length;
  if (presentCount === 0) return "INCOMPLETE";
  if (presentCount === requiredFields.length) return "VERIFIED";
  return "PARTIALLY_VERIFIED";
}

function computeMissingFieldLabels(record, requiredFields, extra = []) {
  const missing = requiredFields.filter((f) => !isFieldFilled(record[f.key])).map((f) => f.label);
  extra.forEach(({ present, label }) => { if (!present) missing.push(label); });
  return missing;
}

function conflictsFor(allConflicts, entityType, entityId) {
  return allConflicts.filter((c) => c.entityType === entityType && c.entityId === entityId);
}

function hasOpenConflictOn(allConflicts, entityType, entityId, fieldName) {
  return allConflicts.some((c) => c.entityType === entityType && c.entityId === entityId && c.status === "CONFLICT" && (!fieldName || c.fieldName === fieldName));
}

// Recomputes and persists researchStatus/missingFields for a competitor
// product from its OWN current row data plus whether any retailer listing
// for it has a sourceUrl (retailer source is tracked as a missing-info item
// even though it isn't one of the fields that gates VERIFIED status — a
// manufacturer-only reference product, per Phase 2C, legitimately has none).
async function recomputeCompetitorResearchStatus(id) {
  const [products, conflicts, listings] = await Promise.all([
    db.getAllRows("CompetitorProducts"),
    db.getAllRows("RecallFieldConflicts"),
    db.getAllRows("RecallRetailerListings"),
  ]);
  const product = products.find((p) => p.id === id);
  if (!product) return null;
  const hasConflict = hasOpenConflictOn(conflicts, "CompetitorProducts", id);
  const researchStatus = deriveResearchStatus(product, COMPETITOR_PRODUCT_REQUIRED_FIELDS, hasConflict);
  const hasRetailerSource = listings.some((l) => l.competitorProductId === id && String(l.sourceUrl || "").trim());
  const missingFields = computeMissingFieldLabels(product, COMPETITOR_PRODUCT_REQUIRED_FIELDS, [
    { present: hasRetailerSource, label: "retailer source URL" },
  ]).join(", ");
  await db.updateRowById("CompetitorProducts", id, { researchStatus, missingFields });
  return { researchStatus, missingFields };
}

// Same idea for an our-product link — merges the RecallProductIngredients
// row with its ProductCatalog row's shared fields (dosage form/ingredients
// live on ProductCatalog, not the link) before deriving status.
async function recomputeOurProductResearchStatus(linkId) {
  const [links, catalog, conflicts] = await Promise.all([
    db.getAllRows("RecallProductIngredients"),
    db.getAllRows("ProductCatalog"),
    db.getAllRows("RecallFieldConflicts"),
  ]);
  const link = links.find((l) => l.id === linkId);
  if (!link) return null;
  const product = catalog.find((p) => p.id === link.productId);
  const merged = { ...link, dosageForm: product?.form || "", ingredients: product?.ingredients || "", sku: product?.sku || "" };
  const hasConflict = hasOpenConflictOn(conflicts, "RecallProductIngredients", linkId) || hasOpenConflictOn(conflicts, "ProductCatalog", link.productId);
  const researchStatus = deriveResearchStatus(merged, OUR_PRODUCT_REQUIRED_FIELDS, hasConflict);
  const missingFields = computeMissingFieldLabels(merged, OUR_PRODUCT_REQUIRED_FIELDS).join(", ");
  await db.updateRowById("RecallProductIngredients", linkId, { verificationStatus: researchStatus, missingFields });
  return { researchStatus, missingFields };
}

// One combined read per page load (categories + the three empty-for-now
// knowledge tabs used to compute counts), rather than one Sheets call per
// category — the whole point of Phase J's performance rule.
app.get("/api/recall/categories", requireTabAccess("recall"), async (req, res) => {
  try {
    await ensureRecallCategoriesSeeded();
    await ensureRecallB12Seeded();
    await ensureB12ProductDataSeeded();
    await ensureCompetitorMasterDataSeeded();
    await ensureCompetitorNameDerivedFieldsBackfilled();
    await ensureOurProductsMasterDataSeeded();
    await ensurePhase1CategoriesSeeded();
    await ensurePhase2CategoriesSeeded();
    await ensurePhase3CategoriesSeeded();
    await ensurePhase4CategoriesSeeded();
    await ensurePhase5CategoriesSeeded();
    await ensurePhase6CategoriesSeeded();
    await ensurePhase7CategoriesSeeded();
    await ensurePhase8CategoriesSeeded();
    await ensurePhase9CategoriesSeeded();
    await ensureIngredientImportanceEnriched();
    await ensureCompetitorIngredientAutoLinking();
    await ensureExcludedCompetitorBrandsRemoved();
    const [categories, ingredients, productIngredients, evidence, assignments] = await Promise.all([
      db.getAllRows("RecallCategories"),
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("RecallClinicalEvidence"),
      req.repName ? db.getAllRows("RepCategoryAssignments") : Promise.resolve([]),
    ]);
    const ingredientIdsByCategory = new Map();
    ingredients.forEach((ing) => {
      const list = ingredientIdsByCategory.get(ing.categoryId) || [];
      list.push(ing.id);
      ingredientIdsByCategory.set(ing.categoryId, list);
    });
    const result = categories
      .filter((c) => c.active !== "false")
      .sort((a, b) => (Number(a.displayOrder) || 0) - (Number(b.displayOrder) || 0))
      .map((c) => {
        const ingredientIds = new Set(ingredientIdsByCategory.get(c.id) || []);
        const productIds = new Set(
          productIngredients.filter((pi) => ingredientIds.has(pi.ingredientId)).map((pi) => pi.productId)
        );
        const evidenceCount = evidence.filter((e) => ingredientIds.has(e.ingredientId)).length;
        return {
          id: c.id, name: c.name, description: c.description || "", displayOrder: Number(c.displayOrder) || 0,
          productCount: productIds.size,
          knowledgeCount: ingredientIds.size,
          evidenceCount,
        };
      });
    const myAssignedCategoryIds = req.repName
      ? assignments.filter((a) => a.repId === req.repName).map((a) => a.categoryId)
      : [];
    res.json({ categories: result, myAssignedCategoryIds });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// A single detail bundle for one category — every section the category
// page needs, computed from currently-empty tables. Sections legitimately
// show real empty arrays right now; the client renders each as an
// empty-state message rather than fabricating placeholder content.
// A compact PubMed/NCBI study-citation list for a set of RecallClinicalEvidence
// rows — only sources with a real PMID, deduped, with the evidence's own
// population/intervention/key-finding context folded in. Shared by the
// Recall category-detail route (whole category) and
// GET /api/product-catalog/:id/studies (one product's linked ingredient(s)),
// so "the studies we added in Product Expert" is the exact same data either
// way it's viewed, never a second copy.
function buildStudyReferences(relevantEvidence, sources) {
  const sourceIds = new Set(relevantEvidence.map((e) => e.sourceId).filter(Boolean));
  return sources
    .filter((s) => sourceIds.has(s.id) && String(s.pmid || "").trim())
    .map((s) => {
      const relatedEvidence = relevantEvidence.filter((e) => e.sourceId === s.id);
      return {
        id: s.id,
        title: s.title,
        pmid: s.pmid,
        url: s.url || `https://pubmed.ncbi.nlm.nih.gov/${s.pmid}/`,
        sourceName: s.sourceName || "",
        journal: s.journal || "",
        publicationYear: s.publicationYear || relatedEvidence.find((e) => e.publicationYear)?.publicationYear || "",
        studyType: relatedEvidence.find((e) => e.studyType)?.studyType || "",
        population: relatedEvidence.find((e) => e.population)?.population || "",
        sampleSize: relatedEvidence.find((e) => e.sampleSize)?.sampleSize || "",
        intervention: relatedEvidence.find((e) => e.intervention)?.intervention || "",
        comparator: relatedEvidence.find((e) => e.comparator)?.comparator || "",
        keyFinding: relatedEvidence.map((e) => e.result).filter(Boolean).join(" ") || "",
        limitations: relatedEvidence.map((e) => e.limitations).filter(Boolean).join(" ") || "",
      };
    });
}

// A product's name/linked-ingredient names are matched against a
// TrainingStudies row's free-text "nutrient" tag (e.g. "Magnesium",
// "Vitamin B12") on whole-word/phrase containment in either direction, so
// "ALFA Magnesium Glycinate 200mg" matches a study tagged "Magnesium" even
// though the two strings aren't identical, and a short tag like "Zinc"
// can't accidentally match on a stray substring.
function normNutrientTag(s) {
  return String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, " ").trim();
}
function containsPhrase(haystack, needle) {
  if (!haystack || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(haystack);
}
function productMatchesNutrientTag(nutrientTag, productName, ingredientNames) {
  const tag = normNutrientTag(nutrientTag);
  if (!tag) return false;
  const haystacks = [normNutrientTag(productName), ...ingredientNames.map(normNutrientTag)].filter(Boolean);
  return haystacks.some((h) => containsPhrase(h, tag) || containsPhrase(tag, h));
}

// Knowledge's "By Specialty" view surfaces a contributed product's linked
// research without requiring the viewer to also have Product Expert (Recall)
// tab access — gated on the Knowledge tab instead, since that's who actually
// consumes this. Reuses the same ensure*Seeded prerequisite chain the Recall
// routes use so this works even if nobody has opened Product Expert yet.
app.get("/api/product-catalog/:id/studies", requireTabAccess("knowledge"), async (req, res) => {
  try {
    await ensureRecallCategoriesSeeded();
    await ensureRecallB12Seeded();
    await ensureB12ProductDataSeeded();
    await ensureOurProductsMasterDataSeeded();
    await ensurePhase1CategoriesSeeded();
    await ensurePhase2CategoriesSeeded();
    await ensurePhase3CategoriesSeeded();
    await ensurePhase4CategoriesSeeded();
    await ensurePhase5CategoriesSeeded();
    await ensurePhase6CategoriesSeeded();
    await ensurePhase7CategoriesSeeded();
    await ensurePhase8CategoriesSeeded();
    await ensurePhase9CategoriesSeeded();
    await ensureIngredientImportanceEnriched();

    const [productIngredients, ingredientsAll, evidence, sources, advantageRows, productCatalogRows, trainingStudiesAll] = await Promise.all([
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallClinicalEvidence"),
      db.getAllRows("RecallResearchSources"),
      db.getAllRows("RecallProductAdvantages"),
      db.getAllRows("ProductCatalog"),
      db.getAllRows("TrainingStudies"),
    ]);

    const links = productIngredients.filter((pi) => pi.productId === req.params.id);
    const ingredientIds = new Set(links.map((l) => l.ingredientId));
    const ingredients = ingredientsAll.filter((i) => ingredientIds.has(i.id));
    const relevantEvidence = evidence.filter((e) => ingredientIds.has(e.ingredientId));
    const studies = buildStudyReferences(relevantEvidence, sources);

    // The real, actively-curated study library managers keep lives in
    // TrainingStudies (surfaced today as Product Expert → Studies), tagged
    // by free-text nutrient name rather than linked to one specific catalog
    // product — so it's matched here by name/ingredient instead of by id.
    const productRow = productCatalogRows.find((p) => p.id === req.params.id);
    const ingredientNames = ingredients.map((i) => i.name);
    // ingredientId, once set, is authoritative for that study — a
    // deliberate link overrides the fuzzy text match entirely rather than
    // adding to it, so a study linked to "Magnesium" never also leaks onto
    // an unrelated product just because its free-text tag happens to share
    // a word with that other product's name/ingredient.
    const trainingStudies = trainingStudiesAll
      .filter((s) => (s.ingredientId ? ingredientIds.has(s.ingredientId) : productMatchesNutrientTag(s.nutrient, productRow?.name, ingredientNames)))
      .map(parseTrainingStudy)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Short rep-facing bullet claims (e.g. "Supports heart health") for a
    // product export/visual card — reused as-is from Product Expert's "Why
    // Our Products" advantages rather than inventing new copy, never shown
    // if a manager hasn't entered any there yet.
    const highlights = advantageRows
      .filter((a) => (a.productIds || "").split(",").map((s) => s.trim()).includes(req.params.id))
      .map((a) => a.benefit || a.feature)
      .filter(Boolean);

    res.json({
      ingredients: ingredients.map((i) => ({ id: i.id, name: i.name, repQuickTakeaway: i.repQuickTakeaway || "" })),
      studies,
      trainingStudies,
      highlights,
    });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/recall/categories/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    await ensureRecallCategoriesSeeded();
    await ensureRecallB12Seeded();
    await ensureB12ProductDataSeeded();
    await ensureCompetitorMasterDataSeeded();
    await ensureCompetitorNameDerivedFieldsBackfilled();
    await ensureOurProductsMasterDataSeeded();
    await ensurePhase1CategoriesSeeded();
    await ensurePhase2CategoriesSeeded();
    await ensurePhase3CategoriesSeeded();
    await ensurePhase4CategoriesSeeded();
    await ensurePhase5CategoriesSeeded();
    await ensurePhase6CategoriesSeeded();
    await ensurePhase7CategoriesSeeded();
    await ensurePhase8CategoriesSeeded();
    await ensurePhase9CategoriesSeeded();
    await ensureIngredientImportanceEnriched();
    await ensureCompetitorIngredientAutoLinking();
    await ensureExcludedCompetitorBrandsRemoved();
    const [categories, ingredients, forms, productIngredients, evidence, interactions, quiz, catalog, competitorRels, competitorProducts, retailerListings, fieldConflicts, sources, features, benefits, uspRows, advantageRows] = await Promise.all([
      db.getAllRows("RecallCategories"),
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallIngredientForms"),
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("RecallClinicalEvidence"),
      db.getAllRows("RecallDrugInteractions"),
      db.getAllRows("RecallQuizQuestions"),
      db.getAllRows("ProductCatalog"),
      db.getAllRows("RecallCompetitorRelationships"),
      db.getAllRows("CompetitorProducts"),
      db.getAllRows("RecallRetailerListings"),
      db.getAllRows("RecallFieldConflicts"),
      db.getAllRows("RecallResearchSources"),
      db.getAllRows("RecallProductFeatures"),
      db.getAllRows("RecallProductBenefits"),
      db.getAllRows("RecallCategoryUsp"),
      db.getAllRows("RecallProductAdvantages"),
    ]);
    const category = categories.find((c) => c.id === req.params.id);
    if (!category) return res.status(404).json({ error: "Recall category not found." });

    const categoryIngredients = ingredients.filter((ing) => ing.categoryId === category.id);
    const ingredientIds = new Set(categoryIngredients.map((ing) => ing.id));
    const ingredientForms = forms.filter((f) => ingredientIds.has(f.ingredientId));
    const links = productIngredients.filter((pi) => ingredientIds.has(pi.ingredientId));
    const linkByProductId = new Map(links.map((pi) => [pi.productId, pi]));
    const productIds = new Set(links.map((pi) => pi.productId));
    const splitFields = (s) => (s ? s.split(",").map((v) => v.trim()).filter(Boolean) : []);
    // Our products, enriched with this category's ingredient-link facts
    // (amount, chemical form, research status, missing fields, edit
    // metadata) — additive fields on top of the raw ProductCatalog row, not
    // a replacement for it. researchStatus/missingFields are DERIVED live
    // from current data on every read (Phase 2D), not just whatever was
    // last written, so the checklist can never go stale.
    const products = catalog.filter((p) => productIds.has(p.id)).map((p) => {
      const link = linkByProductId.get(p.id);
      // sku lives on the ProductCatalog row itself (p.sku, already present
      // via the ...p spread below) — also editable under Settings ->
      // Product Catalog — not on the Recall-specific link.
      const merged = { ...(link || {}), dosageForm: p.form || "", ingredients: p.ingredients || "", sku: p.sku || "" };
      const hasConflict = hasOpenConflictOn(fieldConflicts, "RecallProductIngredients", link?.id) || hasOpenConflictOn(fieldConflicts, "ProductCatalog", p.id);
      const researchStatus = link ? deriveResearchStatus(merged, OUR_PRODUCT_REQUIRED_FIELDS, hasConflict) : "";
      const missingFields = link ? computeMissingFieldLabels(merged, OUR_PRODUCT_REQUIRED_FIELDS) : [];
      return {
        ...p,
        linkId: link?.id || "",
        chemicalForm: link?.chemicalForm || "",
        compoundAmount: link?.compoundAmount || "",
        unit: link?.unit || "",
        servingSize: link?.servingSize || "",
        dailyAmount: link?.dailyAmount || "",
        manufacturer: link?.manufacturer || "",
        sourceLabel: link?.sourceLabel || "",
        sourceUrl: link?.sourceUrl || "",
        verificationStatus: researchStatus,
        linkNotes: link?.notes || "",
        missingFields,
        conflicts: [
          ...conflictsFor(fieldConflicts, "RecallProductIngredients", link?.id),
          ...conflictsFor(fieldConflicts, "ProductCatalog", p.id),
        ],
      };
    });
    // Competitor products linked to this category via a comparison
    // relationship to one of our products above — enriched with the full
    // competitor product record and its retailer listings (never an
    // availability/stock field; see RecallRetailerListings schema comment).
    const competitorProductById = new Map(competitorProducts.map((p) => [p.id, p]));
    const listingsByCompetitorId = new Map();
    retailerListings.forEach((l) => {
      const list = listingsByCompetitorId.get(l.competitorProductId) || [];
      list.push(l);
      listingsByCompetitorId.set(l.competitorProductId, list);
    });
    const competitors = competitorRels
      .filter((r) => productIds.has(r.ourProductId))
      .map((r) => {
        const cp = competitorProductById.get(r.competitorProductId);
        const cpListings = listingsByCompetitorId.get(r.competitorProductId) || [];
        const hasRetailerSource = cpListings.some((l) => String(l.sourceUrl || "").trim());
        const hasConflict = cp ? hasOpenConflictOn(fieldConflicts, "CompetitorProducts", cp.id) : false;
        const researchStatus = cp ? deriveResearchStatus(cp, COMPETITOR_PRODUCT_REQUIRED_FIELDS, hasConflict) : "";
        const missingFields = cp
          ? computeMissingFieldLabels(cp, COMPETITOR_PRODUCT_REQUIRED_FIELDS, [{ present: hasRetailerSource, label: "retailer source URL" }])
          : [];
        return {
          id: r.id,
          comparisonType: r.comparisonType,
          notes: r.notes || "",
          ourProductId: r.ourProductId,
          competitorProduct: cp
            ? {
                id: cp.id, competitorName: cp.competitorName, productName: cp.productName,
                genericName: cp.genericName || "", form: cp.form || "", dosage: cp.dosage || "", packSize: cp.packSize || "",
                ingredients: cp.ingredients || "", sku: cp.sku || "", manufacturer: cp.manufacturer || "",
                unitsPerDay: cp.unitsPerDay || "", discountRate: cp.discountRate || "", manufacturingCountry: cp.manufacturingCountry || "",
                price: cp.price || "",
                servingSize: cp.servingSize || "", marketPriceUSD: cp.marketPriceUSD || "",
                marketPriceRetailer: cp.marketPriceRetailer || "", marketPriceNotes: cp.marketPriceNotes || "",
                sourceLabel: cp.sourceLabel || "", sourceUrl: cp.sourceUrl || "",
                researchStatus, notes: cp.notes || "",
                missingFields,
                conflicts: conflictsFor(fieldConflicts, "CompetitorProducts", cp.id),
              }
            : null,
          retailerListings: cpListings.map((l) => ({
            id: l.id, retailer: l.retailer, displayedPrice: l.displayedPrice, currency: l.currency,
            sourceUrl: l.sourceUrl || "", notes: l.notes || "",
            packCount: l.packCount || "", servingSize: l.servingSize || "", unitsPerDay: l.unitsPerDay || "",
          })),
        };
      })
      .filter((c) => c.competitorProduct);
    const categoryEvidence = evidence.filter((e) => ingredientIds.has(e.ingredientId));
    const categoryInteractions = interactions.filter((i) => ingredientIds.has(i.ingredientId));
    const categoryQuiz = quiz.filter((q) => q.categoryId === category.id && q.active !== "false");

    // A compact study-citation list, not a copy of the evidence section —
    // only sources with a real PMID (an actual PubMed/NCBI study, not a
    // fact-sheet/internal reference) that this category's evidence
    // actually cites. studyType/key finding are pulled from the linked
    // RecallClinicalEvidence row(s) already on file — nothing new
    // researched or invented here, just surfaced as its own compact list
    // with a link out to the real source instead of buried in prose.
    // (buildStudyReferences is shared with GET /api/product-catalog/:id/studies,
    // which surfaces the same citations scoped to one product's ingredient(s)
    // for Knowledge's "By Specialty" view instead of a whole category.)
    const references = buildStudyReferences(categoryEvidence, sources);

    const categoryFeatures = features.filter((f) => f.categoryId === category.id);
    const categoryBenefits = benefits.filter((b) => b.categoryId === category.id);
    const categoryAdvantagesExisting = advantageRows.filter((a) => a.categoryId === category.id);
    const categoryAdvantages = await ensureProductAdvantagesMigrated(category.id, categoryFeatures, categoryBenefits, categoryAdvantagesExisting);

    res.json({
      category: { id: category.id, name: category.name, description: category.description || "" },
      ingredients: categoryIngredients,
      ingredientForms,
      products,
      competitors,
      evidence: categoryEvidence,
      interactions: categoryInteractions,
      references,
      quizAvailable: categoryQuiz.length > 0,
      quizQuestionCount: categoryQuiz.length,
      features: categoryFeatures.map(parseRecallFeature),
      benefits: categoryBenefits.map(parseRecallBenefit),
      usp: parseRecallUsp(uspRows.find((u) => u.categoryId === category.id) || null),
      advantages: categoryAdvantages.map(parseRecallProductAdvantage),
    });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Product Expert: Why Our Products? (Features / Benefits / USP) --------
// Create is open to any employee (same "reps are the ones who notice this
// stuff" reasoning as training studies / competitor research); edit,
// delete, and marking a differentiator are requireManager — this codebase
// has no "edit only your own record" concept anywhere, so that's the
// existing pattern being followed here too, not a new rule invented for
// this feature.
app.post("/api/recall/features", requireTabAccess("recall"), uploadDocument.single("image"), async (req, res) => {
  try {
    const { categoryId, productId, title, description } = req.body;
    if (!categoryId) return res.status(400).json({ error: "categoryId is required" });
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });

    let productName = "";
    if (productId) {
      const catalog = await db.getAllRows("ProductCatalog");
      const product = catalog.find((p) => p.id === productId);
      if (!product) return res.status(400).json({ error: "That product wasn't found." });
      productName = product.name;
    }

    const id = `rpf${crypto.randomUUID()}`;
    const feature = {
      id, categoryId, productId: productId || "", productName,
      title: String(title).trim(), description: description ? String(description).trim() : "",
      imageKey: "", imageName: "", imageMimeType: "",
      isKeyDifferentiator: "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(), updatedBy: "", updatedAt: "",
    };
    if (req.file) {
      const imageKey = `recall-features/${id}-${sanitizeFilename(req.file.originalname)}`;
      await uploadObjectToR2(req.file.buffer, imageKey, req.file.mimetype);
      feature.imageKey = imageKey;
      feature.imageName = req.file.originalname;
      feature.imageMimeType = req.file.mimetype;
    }
    await db.appendRow("RecallProductFeatures", feature);
    res.json(parseRecallFeature(feature));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/features/:id", requireTabAccess("recall"), uploadDocument.single("image"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RecallProductFeatures");
    const feature = rows.find((f) => f.id === req.params.id);
    if (!feature) return res.status(404).json({ error: "Feature not found" });

    const { productId, title, description } = req.body;
    const patch = { updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString() };
    if (productId !== undefined) {
      if (productId) {
        const catalog = await db.getAllRows("ProductCatalog");
        const product = catalog.find((p) => p.id === productId);
        if (!product) return res.status(400).json({ error: "That product wasn't found." });
        patch.productId = productId;
        patch.productName = product.name;
      } else {
        patch.productId = "";
        patch.productName = "";
      }
    }
    if (title !== undefined) {
      if (!String(title).trim()) return res.status(400).json({ error: "title can't be empty" });
      patch.title = String(title).trim();
    }
    if (description !== undefined) patch.description = String(description).trim();
    if (req.file) {
      const imageKey = `recall-features/${feature.id}-${sanitizeFilename(req.file.originalname)}`;
      await uploadObjectToR2(req.file.buffer, imageKey, req.file.mimetype);
      patch.imageKey = imageKey;
      patch.imageName = req.file.originalname;
      patch.imageMimeType = req.file.mimetype;
    }

    await db.updateRowById("RecallProductFeatures", feature.id, patch);
    res.json(parseRecallFeature({ ...feature, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/recall/features/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const ok = await db.deleteRowById("RecallProductFeatures", req.params.id);
    if (!ok) return res.status(404).json({ error: "Feature not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/features/:id/differentiator", requireTabAccess("recall"), async (req, res) => {
  try {
    const { isKeyDifferentiator } = req.body;
    const ok = await db.updateRowById("RecallProductFeatures", req.params.id, { isKeyDifferentiator: isKeyDifferentiator ? "true" : "" });
    if (!ok) return res.status(404).json({ error: "Feature not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/recall/features/:id/image-url", requireTabAccess("recall"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RecallProductFeatures");
    const feature = rows.find((f) => f.id === req.params.id);
    if (!feature || !feature.imageKey) return res.status(404).json({ error: "No image found" });
    const { url, expiresAt } = await createDocumentViewUrl(feature.imageKey);
    res.json({ url, expiresAt });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/recall/benefits", requireTabAccess("recall"), async (req, res) => {
  try {
    const { categoryId, productId, featureIds, title, description } = req.body;
    if (!categoryId) return res.status(400).json({ error: "categoryId is required" });
    if (!title || !String(title).trim()) return res.status(400).json({ error: "title is required" });

    let productName = "";
    if (productId) {
      const catalog = await db.getAllRows("ProductCatalog");
      const product = catalog.find((p) => p.id === productId);
      if (!product) return res.status(400).json({ error: "That product wasn't found." });
      productName = product.name;
    }

    const benefit = {
      id: `rpb${crypto.randomUUID()}`,
      categoryId, productId: productId || "", productName,
      featureIds: Array.isArray(featureIds) ? featureIds.join(",") : "",
      title: String(title).trim(), description: description ? String(description).trim() : "",
      isKeyDifferentiator: "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(), updatedBy: "", updatedAt: "",
    };
    await db.appendRow("RecallProductBenefits", benefit);
    res.json(parseRecallBenefit(benefit));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/benefits/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RecallProductBenefits");
    const benefit = rows.find((b) => b.id === req.params.id);
    if (!benefit) return res.status(404).json({ error: "Benefit not found" });

    const { productId, featureIds, title, description } = req.body;
    const patch = { updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString() };
    if (productId !== undefined) {
      if (productId) {
        const catalog = await db.getAllRows("ProductCatalog");
        const product = catalog.find((p) => p.id === productId);
        if (!product) return res.status(400).json({ error: "That product wasn't found." });
        patch.productId = productId;
        patch.productName = product.name;
      } else {
        patch.productId = "";
        patch.productName = "";
      }
    }
    if (featureIds !== undefined) patch.featureIds = Array.isArray(featureIds) ? featureIds.join(",") : "";
    if (title !== undefined) {
      if (!String(title).trim()) return res.status(400).json({ error: "title can't be empty" });
      patch.title = String(title).trim();
    }
    if (description !== undefined) patch.description = String(description).trim();

    await db.updateRowById("RecallProductBenefits", benefit.id, patch);
    res.json(parseRecallBenefit({ ...benefit, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/recall/benefits/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const ok = await db.deleteRowById("RecallProductBenefits", req.params.id);
    if (!ok) return res.status(404).json({ error: "Benefit not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/benefits/:id/differentiator", requireTabAccess("recall"), async (req, res) => {
  try {
    const { isKeyDifferentiator } = req.body;
    const ok = await db.updateRowById("RecallProductBenefits", req.params.id, { isKeyDifferentiator: isKeyDifferentiator ? "true" : "" });
    if (!ok) return res.status(404).json({ error: "Benefit not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// --- Product Expert: Product Advantages (unified Feature -> Products ->
// Benefit, replacing the separate Feature/Benefit lists above) -----------
// Create is open to any employee, same reasoning as everywhere else in
// Recall; edit and delete are requireManager. isKeyDifferentiator is
// accepted in the body but silently forced to false unless the caller is a
// manager — a rep filling out the unified form can never self-mark a
// differentiator, matching the manager-only rule this app already applies
// to every other "mark as X" action in Recall.
async function validateAdvantageProductIds(productIds) {
  if (!Array.isArray(productIds) || productIds.length === 0) return "At least one product is required.";
  const catalog = await db.getAllRows("ProductCatalog");
  const catalogIds = new Set(catalog.map((p) => p.id));
  const invalid = productIds.filter((id) => !catalogIds.has(id));
  if (invalid.length > 0) return "One or more selected products weren't found.";
  return null;
}

app.post("/api/recall/advantages", requireTabAccess("recall"), async (req, res) => {
  try {
    const { categoryId, feature, benefit, productIds, isKeyDifferentiator } = req.body;
    if (!categoryId) return res.status(400).json({ error: "categoryId is required" });
    if (!feature || !String(feature).trim()) return res.status(400).json({ error: "feature is required" });
    if (!benefit || !String(benefit).trim()) return res.status(400).json({ error: "benefit is required" });
    const productError = await validateAdvantageProductIds(productIds);
    if (productError) return res.status(400).json({ error: productError });

    const advantage = {
      id: `rpa${crypto.randomUUID()}`, categoryId,
      feature: String(feature).trim(), benefit: String(benefit).trim(),
      productIds: productIds.join(","),
      isKeyDifferentiator: (isKeyDifferentiator && req.role === "manager") ? "true" : "",
      createdBy: req.repName || "Manager", createdAt: new Date().toISOString(), updatedBy: "", updatedAt: "",
    };
    await db.appendRow("RecallProductAdvantages", advantage);
    res.json(parseRecallProductAdvantage(advantage));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/advantages/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RecallProductAdvantages");
    const advantage = rows.find((a) => a.id === req.params.id);
    if (!advantage) return res.status(404).json({ error: "Product advantage not found" });

    const { feature, benefit, productIds, isKeyDifferentiator } = req.body;
    const patch = { updatedBy: req.repName || "Manager", updatedAt: new Date().toISOString() };
    if (feature !== undefined) {
      if (!String(feature).trim()) return res.status(400).json({ error: "feature can't be empty" });
      patch.feature = String(feature).trim();
    }
    if (benefit !== undefined) {
      if (!String(benefit).trim()) return res.status(400).json({ error: "benefit can't be empty" });
      patch.benefit = String(benefit).trim();
    }
    if (productIds !== undefined) {
      const productError = await validateAdvantageProductIds(productIds);
      if (productError) return res.status(400).json({ error: productError });
      patch.productIds = productIds.join(",");
    }
    if (isKeyDifferentiator !== undefined) patch.isKeyDifferentiator = isKeyDifferentiator ? "true" : "";

    await db.updateRowById("RecallProductAdvantages", advantage.id, patch);
    res.json(parseRecallProductAdvantage({ ...advantage, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/recall/advantages/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const ok = await db.deleteRowById("RecallProductAdvantages", req.params.id);
    if (!ok) return res.status(404).json({ error: "Product advantage not found" });
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Suggest/edit the category's USP. Open to any employee, but always resets
// status to "draft" and stamps suggestedBy/suggestedAt — so a text edit
// after approval visibly stops claiming to be the approved wording rather
// than silently keeping a stale APPROVED badge. Upserts by categoryId (one
// row per category), same shape as the RepTargets-by-repName upsert.
app.put("/api/recall/categories/:id/usp", requireTabAccess("recall"), async (req, res) => {
  try {
    const { text } = req.body;
    if (!text || !String(text).trim()) return res.status(400).json({ error: "text is required" });
    const categories = await db.getAllRows("RecallCategories");
    if (!categories.find((c) => c.id === req.params.id)) return res.status(404).json({ error: "Category not found" });

    const rows = await db.getAllRows("RecallCategoryUsp");
    const existing = rows.find((u) => u.categoryId === req.params.id);
    const now = new Date().toISOString();
    if (existing) {
      const patch = { text: String(text).trim(), status: "draft", suggestedBy: req.repName || "Manager", suggestedAt: now };
      await db.updateRowById("RecallCategoryUsp", existing.id, patch);
      return res.json(parseRecallUsp({ ...existing, ...patch }));
    }
    const usp = {
      id: `rcu${crypto.randomUUID()}`, categoryId: req.params.id, text: String(text).trim(), status: "draft",
      suggestedBy: req.repName || "Manager", suggestedAt: now, approvedBy: "", approvedAt: "",
    };
    await db.appendRow("RecallCategoryUsp", usp);
    res.json(parseRecallUsp(usp));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/categories/:id/usp/approve", requireTabAccess("recall"), async (req, res) => {
  try {
    const rows = await db.getAllRows("RecallCategoryUsp");
    const existing = rows.find((u) => u.categoryId === req.params.id);
    if (!existing) return res.status(404).json({ error: "No USP has been suggested for this category yet." });
    const { text } = req.body;
    const patch = { status: "approved", approvedBy: req.repName || "Manager", approvedAt: new Date().toISOString() };
    if (text !== undefined && String(text).trim()) patch.text = String(text).trim();
    await db.updateRowById("RecallCategoryUsp", existing.id, patch);
    res.json(parseRecallUsp({ ...existing, ...patch }));
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/recall/assignments", requireTabAccess("recall"), async (req, res) => {
  try {
    const { repName } = req.query;
    if (!repName) return res.status(400).json({ error: "repName is required" });
    const assignments = await db.getAllRows("RepCategoryAssignments");
    const categoryIds = assignments.filter((a) => a.repId === repName).map((a) => a.categoryId);
    res.json({ categoryIds });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Replace-set semantics, matching the checkbox-list UI a manager actually
// uses (pick a rep, check/uncheck boxes, Save) — simpler and less
// error-prone than separate add/remove endpoints, and only ever touches
// this one rep's rows; every other rep's assignments are left untouched.
app.post("/api/recall/assignments", requireTabAccess("recall"), async (req, res) => {
  try {
    const { repName, categoryIds } = req.body;
    if (!repName) return res.status(400).json({ error: "repName is required" });
    const validCategoryIds = new Set(RECALL_CATEGORIES_SEED.map((c) => c.id));
    const cleanIds = [...new Set(Array.isArray(categoryIds) ? categoryIds : [])].filter((id) => validCategoryIds.has(id));

    const existing = await db.getAllRows("RepCategoryAssignments");
    const keptForOtherReps = existing.filter((a) => a.repId !== repName);
    const now = new Date().toISOString();
    const newRowsForThisRep = cleanIds.map((categoryId) => ({
      id: `rca${crypto.randomUUID()}`,
      repId: repName,
      categoryId,
      assignedBy: req.repName || "Manager",
      createdAt: now,
    }));
    await db.replaceAllRows("RepCategoryAssignments", [...keptForOtherReps, ...newRowsForThisRep]);
    res.json({ ok: true, count: newRowsForThisRep.length });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// The only four sources approved for the Lebanese competitor-product
// research effort. A listing naming anything else is rejected outright —
// this is the actual enforcement of "approved sources," not just a comment.
const APPROVED_RETAILERS = ["Skin Society", "Mazen Online", "Nicolas Care", "Sohati Care"];

app.get("/api/recall/retailer-listings", requireTabAccess("recall"), async (req, res) => {
  try {
    const { competitorProductId } = req.query;
    const listings = await db.getAllRows("RecallRetailerListings");
    const filtered = competitorProductId ? listings.filter((l) => l.competitorProductId === competitorProductId) : listings;
    res.json({ listings: filtered });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// One row per (competitor master product × retailer) — see the schema
// comment in sheetsDb.js. Deliberately reads only the fields named here:
// a caller sending "availability"/"inStock"/etc. in the body has it
// silently ignored, the same allowlist enforcement used for competitor
// products above. sourceUrl is a citation, not a live connection — no
// polling or refresh job ever touches this table.
// Open to any authenticated employee (not just managers) — completing
// Lebanese competitor research is explicitly a shared rep+manager task;
// this table only ever attaches to CompetitorProducts, never to our own
// products, so it can't be used to touch the (still manager-only) Product
// Catalog.
app.post("/api/recall/retailer-listings", requireTabAccess("recall"), async (req, res) => {
  try {
    const { competitorProductId, retailer, sourceUrl, displayedPrice, currency, researchDate, notes } = req.body;
    if (!competitorProductId || !String(competitorProductId).trim()) return res.status(400).json({ error: "competitorProductId is required." });
    if (!APPROVED_RETAILERS.includes(retailer)) {
      return res.status(400).json({ error: `retailer must be one of: ${APPROVED_RETAILERS.join(", ")}` });
    }
    if (!sourceUrl || !String(sourceUrl).trim()) return res.status(400).json({ error: "sourceUrl is required — a listing is only as good as its citation." });

    const competitorProducts = await db.getAllRows("CompetitorProducts");
    if (!competitorProducts.some((p) => p.id === competitorProductId)) {
      return res.status(404).json({ error: "That competitor product doesn't exist — add the master product first." });
    }

    const listing = {
      id: `rl${crypto.randomUUID()}`,
      competitorProductId,
      retailer,
      sourceUrl: String(sourceUrl).trim(),
      displayedPrice: displayedPrice === "" || displayedPrice == null ? "" : Number(displayedPrice),
      currency: currency || "",
      researchDate: researchDate || todayBeirutStr(),
      notes: notes || "",
      createdBy: req.repName || "Manager",
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("RecallRetailerListings", listing);
    res.json(listing);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/recall/field-conflicts", requireTabAccess("recall"), async (req, res) => {
  try {
    const { entityType, entityId } = req.query;
    const conflicts = await db.getAllRows("RecallFieldConflicts");
    const filtered = conflicts.filter((c) => (!entityType || c.entityType === entityType) && (!entityId || c.entityId === entityId));
    res.json({ conflicts: filtered });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Recording a conflict always keeps BOTH source values — there is no code
// path here that lets one source's value silently win. If a caller can't
// supply two distinct sourced values, it isn't a conflict; it's a single
// (possibly still-unverified) value on the record itself.
// Any employee can record a conflict found on COMPETITOR research (shared
// task); a conflict on OUR products (ProductCatalog/RecallProductIngredients)
// stays manager-only, same as editing those records directly.
app.post("/api/recall/field-conflicts", requireTabAccess("recall"), async (req, res) => {
  try {
    const { entityType, entityId, fieldName, sourceALabel, sourceAValue, sourceBLabel, sourceBValue, notes } = req.body;
    if (!entityType || !entityId || !fieldName) return res.status(400).json({ error: "entityType, entityId, and fieldName are required." });
    if (entityType !== "CompetitorProducts" && req.role !== "manager") {
      return res.status(403).json({ error: "Managers only." });
    }
    if (sourceAValue === undefined || sourceAValue === null || sourceAValue === "" || sourceBValue === undefined || sourceBValue === null || sourceBValue === "") {
      return res.status(400).json({ error: "Both sourceAValue and sourceBValue are required — a conflict needs two disagreeing sourced values, not one." });
    }
    const conflict = {
      id: `fc${crypto.randomUUID()}`,
      entityType, entityId, fieldName,
      sourceALabel: sourceALabel || "", sourceAValue: String(sourceAValue),
      sourceBLabel: sourceBLabel || "", sourceBValue: String(sourceBValue),
      status: "CONFLICT",
      notes: notes || "",
      createdAt: new Date().toISOString(),
    };
    await db.appendRow("RecallFieldConflicts", conflict);
    res.json(conflict);
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// ---------- Recall research/edit routes ----------
// These are DELIBERATELY separate from the app's existing, rep-open
// /api/competitor-products/:id and /api/product-catalog/:id routes (used
// for the day-to-day shared price list) — kept as their own routes so
// Recall's derived-status/missing-fields recompute always runs on save.
// Competitor research is open to any employee (any authenticated user
// reaches this line — see requireAuth mounted globally at the top of the
// file); OUR products (Product Catalog) stay manager-only below.
const RECALL_COMPETITOR_RESEARCH_FIELDS = ["genericName", "form", "dosage", "packSize", "manufacturer", "sku", "sourceLabel", "sourceUrl", "notes"];

app.patch("/api/recall/competitor-research/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const products = await db.getAllRows("CompetitorProducts");
    const existing = products.find((p) => p.id === req.params.id);
    if (!existing) return res.status(404).json({ error: "Competitor product not found." });

    const patch = {};
    for (const key of RECALL_COMPETITOR_RESEARCH_FIELDS) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    if (req.body.ingredients !== undefined) patch.ingredients = normalizeIngredients(req.body.ingredients);
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "No editable fields provided." });
    patch.updatedBy = req.repName || "Manager";
    patch.updatedAt = new Date().toISOString();

    await db.updateRowById("CompetitorProducts", req.params.id, patch);
    const derived = await recomputeCompetitorResearchStatus(req.params.id);
    res.json({ ok: true, ...derived });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Edits an "our product" — the RecallProductIngredients link's own facts
// (chemicalForm, amount, sourcing, ...) and, optionally in the same
// request, the shared ProductCatalog fields (name/dosage form/pack
// size/ingredients) that live on the master product record. Never creates
// a new product or link — 404s if the link id doesn't already exist.
// sku lives on ProductCatalog (the general master-product record — a
// manager can also see/edit it under Settings -> Product Catalog), not on
// this Recall-specific link, so it belongs in the catalog field list below.
const RECALL_OUR_PRODUCT_LINK_FIELDS = ["chemicalForm", "compoundAmount", "activeAmount", "unit", "servingSize", "dailyAmount", "amountBasis", "manufacturer", "sourceLabel", "sourceUrl", "linkNotes"];
const RECALL_OUR_PRODUCT_CATALOG_FIELDS = ["name", "price", "form", "packSize", "unitsPerDay", "ingredients", "catalogNotes", "sku"];

// Attaches an EXISTING ProductCatalog product to a category (via one of its
// ingredients) so it shows up in that category's Analysis table. Never
// creates a ProductCatalog row itself — a product not in the catalog yet has
// to be added under Settings -> Product Catalog first, same "add it at the
// source screen first" rule already used for competitor products. Manager-
// only, matching every other our-product edit/delete on this route.
app.post("/api/recall/product-links", requireTabAccess("recall"), async (req, res) => {
  try {
    const { ingredientId, productId } = req.body;
    if (!ingredientId || !productId) return res.status(400).json({ error: "ingredientId and productId are required." });
    const [ingredients, catalog, existingLinks] = await Promise.all([
      db.getAllRows("RecallIngredients"),
      db.getAllRows("ProductCatalog"),
      db.getAllRows("RecallProductIngredients"),
    ]);
    if (!ingredients.some((i) => i.id === ingredientId)) return res.status(404).json({ error: "Ingredient not found." });
    if (!catalog.some((p) => p.id === productId)) return res.status(404).json({ error: "Product not found." });
    if (existingLinks.some((l) => l.ingredientId === ingredientId && l.productId === productId)) {
      return res.status(400).json({ error: "That product is already linked to this ingredient." });
    }
    const row = {
      id: `rpi${crypto.randomUUID()}`, productId, ingredientId,
      chemicalForm: "", compoundAmount: "", activeAmount: "", unit: "", servingSize: "",
      dailyAmount: "", amountBasis: "", sourceId: "", verificationStatus: "NOT_VERIFIED",
      notes: "", missingFields: "", sku: "", manufacturer: "", sourceLabel: "", sourceUrl: "",
    };
    for (const key of RECALL_OUR_PRODUCT_LINK_FIELDS) {
      if (req.body[key] === undefined) continue;
      row[key === "linkNotes" ? "notes" : key] = req.body[key];
    }
    await db.appendRow("RecallProductIngredients", row);
    res.json({ ok: true, link: row });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/recall/product-links/:linkId", requireTabAccess("recall"), async (req, res) => {
  try {
    await db.deleteRowById("RecallProductIngredients", req.params.linkId);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

app.patch("/api/recall/our-products/:linkId", requireTabAccess("recall"), async (req, res) => {
  try {
    const links = await db.getAllRows("RecallProductIngredients");
    const link = links.find((l) => l.id === req.params.linkId);
    if (!link) return res.status(404).json({ error: "Recall product link not found." });

    const linkPatch = {};
    for (const key of RECALL_OUR_PRODUCT_LINK_FIELDS) {
      if (req.body[key] !== undefined) linkPatch[key === "linkNotes" ? "notes" : key] = req.body[key];
    }
    const catalogPatch = {};
    for (const key of RECALL_OUR_PRODUCT_CATALOG_FIELDS) {
      if (req.body[key] !== undefined) catalogPatch[key === "catalogNotes" ? "notes" : key] = req.body[key];
    }
    if (Object.keys(linkPatch).length === 0 && Object.keys(catalogPatch).length === 0) {
      return res.status(400).json({ error: "No editable fields provided." });
    }

    if (Object.keys(linkPatch).length) await db.updateRowById("RecallProductIngredients", req.params.linkId, linkPatch);
    if (Object.keys(catalogPatch).length) {
      const catalogValidationError = validateCompetitorProductNumbers(catalogPatch);
      if (catalogValidationError) return res.status(400).json({ error: catalogValidationError });
      if (catalogPatch.ingredients !== undefined) catalogPatch.ingredients = normalizeIngredients(catalogPatch.ingredients);
      catalogPatch.updatedBy = req.repName || "Manager";
      catalogPatch.updatedAt = new Date().toISOString();
      await db.updateRowById("ProductCatalog", link.productId, catalogPatch);
    }

    const derived = await recomputeOurProductResearchStatus(req.params.linkId);
    res.json({ ok: true, ...derived });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Edits an EXISTING retailer listing (price/URL/notes/retailer) — never
// creates a new one. Same allowlist-only field handling as the POST route
// above, so a caller sending "availability"/"inStock"/etc. is silently
// ignored, not stored. Open to any employee — see the POST route's comment.
app.patch("/api/recall/retailer-listings/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const listings = await db.getAllRows("RecallRetailerListings");
    if (!listings.some((l) => l.id === req.params.id)) return res.status(404).json({ error: "Retailer listing not found." });
    const { retailer, sourceUrl, displayedPrice, currency, notes } = req.body;
    if (retailer !== undefined && !APPROVED_RETAILERS.includes(retailer)) {
      return res.status(400).json({ error: `retailer must be one of: ${APPROVED_RETAILERS.join(", ")}` });
    }
    const patch = {};
    if (retailer !== undefined) patch.retailer = retailer;
    if (sourceUrl !== undefined) patch.sourceUrl = String(sourceUrl).trim();
    if (displayedPrice !== undefined) patch.displayedPrice = displayedPrice === "" ? "" : Number(displayedPrice);
    if (currency !== undefined) patch.currency = currency;
    if (notes !== undefined) patch.notes = notes;
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "No editable fields provided." });

    await db.updateRowById("RecallRetailerListings", req.params.id, patch);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Resolving a conflict picks ONE source's value onto the actual record —
// an explicit, auditable action, never automatic. The conflict row itself
// is kept (status flipped to RESOLVED, not deleted) so both original
// source values stay visible as history. Any employee can resolve a
// COMPETITOR conflict; a conflict on OUR products stays manager-only.
app.patch("/api/recall/field-conflicts/:id/resolve", requireTabAccess("recall"), async (req, res) => {
  try {
    const { resolution } = req.body;
    if (resolution !== "A" && resolution !== "B") return res.status(400).json({ error: "resolution must be 'A' or 'B'." });
    const conflicts = await db.getAllRows("RecallFieldConflicts");
    const conflict = conflicts.find((c) => c.id === req.params.id);
    if (!conflict) return res.status(404).json({ error: "Conflict not found." });
    if (conflict.status !== "CONFLICT") return res.status(400).json({ error: "This conflict has already been resolved." });

    const chosenValue = resolution === "A" ? conflict.sourceAValue : conflict.sourceBValue;
    const targetTable = conflict.entityType;
    if (!["CompetitorProducts", "RecallProductIngredients", "ProductCatalog", "RecallRetailerListings"].includes(targetTable)) {
      return res.status(400).json({ error: `Cannot resolve a conflict on entityType "${targetTable}" — unsupported table.` });
    }
    // Retailer-listing conflicts (a price/URL discrepancy on one retailer's
    // listing) are competitor research, same as CompetitorProducts itself —
    // open to any employee, matching the shared editing rule for that data.
    if (!["CompetitorProducts", "RecallRetailerListings"].includes(targetTable) && req.role !== "manager") {
      return res.status(403).json({ error: "Managers only." });
    }
    const applied = await db.updateRowById(targetTable, conflict.entityId, { [conflict.fieldName]: chosenValue });
    if (!applied) return res.status(404).json({ error: "The record this conflict refers to no longer exists." });

    await db.updateRowById("RecallFieldConflicts", req.params.id, {
      status: "RESOLVED", resolution, resolvedBy: req.repName || "Manager", resolvedAt: new Date().toISOString(),
    });

    if (targetTable === "CompetitorProducts") await recomputeCompetitorResearchStatus(conflict.entityId);
    res.json({ ok: true, appliedValue: chosenValue });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Which of OUR products actually belong to a Recall category (have a
// RecallProductIngredients link) — this is the picker used to attach an
// existing competitor product to a category, since a category's
// membership is defined entirely by its our-products, not by the
// competitor product itself. Open to any employee, matching the shared
// competitor-research editing rule.
app.get("/api/recall/linkable-products", requireTabAccess("recall"), async (req, res) => {
  try {
    const [links, catalog, ingredients, categories] = await Promise.all([
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("ProductCatalog"),
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallCategories"),
    ]);
    const catalogById = new Map(catalog.map((p) => [p.id, p]));
    const ingredientById = new Map(ingredients.map((i) => [i.id, i]));
    const categoryById = new Map(categories.map((c) => [c.id, c]));
    const seen = new Set();
    const products = [];
    for (const link of links) {
      if (seen.has(link.productId)) continue;
      const product = catalogById.get(link.productId);
      const ingredient = ingredientById.get(link.ingredientId);
      const category = ingredient ? categoryById.get(ingredient.categoryId) : null;
      if (!product || !category) continue;
      seen.add(link.productId);
      products.push({ ourProductId: product.id, productName: product.name, categoryId: category.id, categoryName: category.name });
    }
    res.json({ products });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Every existing competitor<->our-product comparison link, enriched with
// the category it puts the competitor product under — used by the
// Competitors tab to show "Already in Recall under: <category>" per row.
app.get("/api/recall/competitor-relationships", requireTabAccess("recall"), async (req, res) => {
  try {
    const [rels, catalog, links, ingredients, categories] = await Promise.all([
      db.getAllRows("RecallCompetitorRelationships"),
      db.getAllRows("ProductCatalog"),
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("RecallIngredients"),
      db.getAllRows("RecallCategories"),
    ]);
    const catalogById = new Map(catalog.map((p) => [p.id, p]));
    const ingredientIdByProductId = new Map(links.map((l) => [l.productId, l.ingredientId]));
    const ingredientById = new Map(ingredients.map((i) => [i.id, i]));
    const categoryById = new Map(categories.map((c) => [c.id, c]));
    const relationships = rels.map((r) => {
      const ingredientId = ingredientIdByProductId.get(r.ourProductId);
      const ingredient = ingredientId ? ingredientById.get(ingredientId) : null;
      const category = ingredient ? categoryById.get(ingredient.categoryId) : null;
      return {
        id: r.id, competitorProductId: r.competitorProductId, ourProductId: r.ourProductId,
        ourProductName: catalogById.get(r.ourProductId)?.name || "",
        categoryId: category?.id || "", categoryName: category?.name || "",
      };
    });
    res.json({ relationships });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Attaches an EXISTING competitor product to a Recall category by linking
// it against one of that category's our-products. Never creates a new
// competitor product or category here — both must already exist. Open to
// any employee: attaching research to a category is a research-completion
// action, same as editing the competitor product's own fields.
app.post("/api/recall/competitor-relationships", requireTabAccess("recall"), async (req, res) => {
  try {
    const { competitorProductId, ourProductId, comparisonType, notes } = req.body;
    if (!competitorProductId || !ourProductId) {
      return res.status(400).json({ error: "competitorProductId and ourProductId are required." });
    }
    const [competitorProducts, links, existingRels] = await Promise.all([
      db.getAllRows("CompetitorProducts"),
      db.getAllRows("RecallProductIngredients"),
      db.getAllRows("RecallCompetitorRelationships"),
    ]);
    if (!competitorProducts.some((p) => p.id === competitorProductId)) {
      return res.status(404).json({ error: "Competitor product not found." });
    }
    if (!links.some((l) => l.productId === ourProductId)) {
      return res.status(400).json({ error: "That product is not part of any Recall category." });
    }
    const already = existingRels.find((r) => r.ourProductId === ourProductId && r.competitorProductId === competitorProductId);
    if (already) return res.json({ ok: true, id: already.id, alreadyLinked: true });

    const row = {
      id: `cr-${crypto.randomUUID()}`, ourProductId, competitorProductId,
      comparisonType: comparisonType || "dose-and-form-comparison", notes: notes || "",
      sourceIds: "", createdAt: new Date().toISOString(),
    };
    await db.appendRows("RecallCompetitorRelationships", [row]);
    res.json({ ok: true, id: row.id });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

// Removes a competitor product from a category's comparison — an
// undo/structural action, so kept manager-only (unlike editing the
// competitor product's own research fields, which stays open to all
// employees). This never deletes the competitor product itself, only the
// link putting it under this category.
app.delete("/api/recall/competitor-relationships/:id", requireTabAccess("recall"), async (req, res) => {
  try {
    const rels = await db.getAllRows("RecallCompetitorRelationships");
    if (!rels.some((r) => r.id === req.params.id)) return res.status(404).json({ error: "Link not found." });
    await db.deleteRowById("RecallCompetitorRelationships", req.params.id);
    res.json({ ok: true });
  } catch (e) {
    logErr(e);
    res.status(500).json({ error: e.message });
  }
});

const clientDist = path.join(__dirname, "..", "client", "dist");
app.use(express.static(clientDist, {
  setHeaders: (res, filePath) => {
    // index.html must always be re-checked so phones/PWAs don't get stuck on an
    // old build referencing JS/CSS file names that no longer exist after a deploy.
    if (filePath.endsWith("index.html")) {
      res.setHeader("Cache-Control", "no-cache");
    } else {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
  },
}));
app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "not found" });
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(clientDist, "index.html"));
});

const TIER_CADENCE_DAYS = { A: 14, B: 30, C: 60 };

// Every background job below that fires once immediately at process boot
// (as opposed to only on its recurring setInterval) is delayed by this much
// instead of running the instant the process starts. Sheets API calls are
// now rate-limited to a shared, unprioritized queue (see callGoogleApi in
// sheetsDb.js) — on a cold start, ensureSheets alone issues ~1 read per
// schema tab (~48 calls), and without this delay every one of these jobs'
// own reads would pile into that same queue at the exact same moment,
// easily exceeding the per-minute budget and pushing a real user's very
// first request (e.g. loading the app right after a deploy) behind a queue
// that takes over a minute to drain — well past the client's 25s request
// timeout ("Couldn't reach the server"). Waiting lets ensureSheets and any
// early real traffic clear the queue first; background maintenance losing
// a couple of minutes at boot costs nothing since it's not user-facing.
const STARTUP_BACKGROUND_JOB_DELAY_MS = 90 * 1000;

// The 90s delay above only prevents a background job's Sheets calls from
// competing with the FIRST requests after a cold start — it does nothing to
// stop a real user request that happens to land at (or after) that same
// 90s mark from getting queued behind a background job's own calls, which
// is exactly what caused a Check-In save to take 47 seconds in production.
// Wrapping every scheduled background job with this marks its entire
// execution (including anything it awaits) as low-priority in sheetsDb's
// rate limiter — see runAsBackgroundJob there — so it can only ever use
// leftover quota, never quota a live request is waiting on.
const asBackgroundJob = (fn) => () => db.runAsBackgroundJob(fn);

async function checkExpiryAndOverdueAlerts() {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    const [products, clients, visits, rawSettings, subs] = await Promise.all([
      db.getAllRows("Products"),
      db.getAllRows("Clients"),
      db.getAllRows("Visits"),
      db.getSettings(),
      db.getAllRows("PushSubscriptions"),
    ]);
    const newlySent = {};

    for (const p of products) {
      if (!p.expiry) continue;
      const dLeft = daysUntilFromToday(p.expiry);
      if (dLeft <= 30) {
        const key = `alert_expiry_${p.id}`;
        if (!rawSettings[key]) {
          await notifyManagers({ title: "Product expiring soon", body: `${p.name} — ${dLeft}d left`, url: "/" }, subs);
          newlySent[key] = "sent";
        }
      }
    }

    // A client only becomes "overdue" once it has had a first visit AND has
    // a rep assigned — a freshly bulk-imported list (never visited, often
    // not yet assigned) must not immediately flood everyone with alerts.
    for (const c of clients) {
      if (!c.assignedRep) continue;
      const matches = visits.filter((v) => v.client.toLowerCase().trim() === c.name.toLowerCase().trim());
      const lastVisit = matches.length
        ? matches.reduce((a, b) => (new Date(b.time) > new Date(a.time) ? b : a), matches[0])
        : null;
      if (!lastVisit) continue;
      const daysSinceVisit = Math.round((Date.now() - new Date(lastVisit.time)) / 86400000);
      const cadence = TIER_CADENCE_DAYS[c.tier] || 30;
      if (daysSinceVisit > cadence) {
        const key = `alert_overdue_${c.id}`;
        if (!rawSettings[key]) {
          const payload = { title: "Client overdue for a visit", body: `${c.name} hasn't been visited in a while`, url: "/" };
          await notifyManagers(payload, subs);
          await notifyRep(c.assignedRep, payload, subs);
          newlySent[key] = "sent";
        }
      }
    }

    if (Object.keys(newlySent).length > 0) await db.setSettings(newlySent);
  } catch (e) {
    console.error("checkExpiryAndOverdueAlerts failed", e);
  }
}

const ALERT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  setTimeout(asBackgroundJob(checkExpiryAndOverdueAlerts), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setInterval(asBackgroundJob(checkExpiryAndOverdueAlerts), ALERT_CHECK_INTERVAL_MS);
}

// ---------- Every-other-day training nudge (alternating video/study) ----------
// Keeps every rep gently cycling through the training catalog: every 2 days
// they get pushed toward one item they haven't finished yet, alternating
// between a Training Video and a Training Study. State (when each rep was
// last nudged, and which type is next) lives in one Settings row so it
// survives restarts — this function just runs hourly and asks "has it been
// >= 2 days since this rep's last nudge?" rather than trying to schedule
// exact 48h timers per rep.
const TRAINING_NUDGE_INTERVAL_DAYS = 2;

async function checkTrainingNudges() {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    const [reps, videos, videoProgress, studies, studyViews, subs, rawSettings] = await Promise.all([
      db.getAllRows("Reps"),
      db.getAllRows("TrainingVideos"),
      db.getAllRows("TrainingProgress"),
      db.getAllRows("TrainingStudies"),
      db.getAllRows("TrainingStudyViews"),
      db.getAllRows("PushSubscriptions"),
      db.getSettings(),
    ]);
    const state = rawSettings.trainingNudgeState ? JSON.parse(rawSettings.trainingNudgeState) : {};
    const sortedVideos = [...videos].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const sortedStudies = [...studies].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    const now = Date.now();
    let anyNudged = false;

    for (const rep of reps) {
      const repState = state[rep.name];
      const dueForNudge = !repState || (now - new Date(repState.lastSentAt).getTime()) / 86400000 >= TRAINING_NUDGE_INTERVAL_DAYS;
      if (!dueForNudge) continue;

      const nudgeType = repState?.nextType === "study" ? "study" : "video";
      let payload;
      if (nudgeType === "video") {
        const completedIds = new Set(videoProgress.filter((p) => p.employeeId === rep.name).map((p) => p.videoId));
        const pick = sortedVideos.find((v) => !completedIds.has(v.id));
        payload = pick
          ? { title: "Training reminder", body: `Watch "${pick.title}" under Training Videos when you get a chance.`, url: "/" }
          : { title: "Training reminder", body: "Take a moment to revisit a video under Training Videos.", url: "/" };
      } else {
        const viewedIds = new Set(studyViews.filter((v) => v.employeeId === rep.name).map((v) => v.studyId));
        const pick = sortedStudies.find((s) => !viewedIds.has(s.id));
        payload = pick
          ? { title: "Training reminder", body: `Read "${pick.title}" under Training Studies when you get a chance.`, url: "/" }
          : { title: "Training reminder", body: "Take a moment to revisit a study under Training Studies.", url: "/" };
      }

      await notifyRep(rep.name, payload, subs);
      state[rep.name] = { lastSentAt: new Date().toISOString(), nextType: nudgeType === "video" ? "study" : "video" };
      anyNudged = true;
    }

    if (anyNudged) await db.setSettings({ trainingNudgeState: state });
  } catch (e) {
    console.error("checkTrainingNudges failed", e);
  }
}

const TRAINING_NUDGE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  setTimeout(asBackgroundJob(checkTrainingNudges), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setInterval(asBackgroundJob(checkTrainingNudges), TRAINING_NUDGE_CHECK_INTERVAL_MS);
}

// ---------- Monthly Telegram digest: Pick up vs Stress to sell ----------
// Two focused, actionable lists instead of one long wall of text (a single
// list mixing everything was too big for reps to actually read):
//   - Pick up: expires within 3 months — pharmacies won't take these, so
//     the move is to collect the stock back, not push more sales.
//   - Stress to sell: expires within a year AND moving slowly — still
//     sellable, but needs proactive pushing before it becomes a pick-up item.
// The manager approves via inline buttons before anything reaches reps; both
// the manager's and each rep's message stay short, with buttons to drill
// into either list's detail on demand.

// Prefers the real average from uploaded StockMovement history; falls back
// to the 90-day-sales proxy for any product with no matching movement data.
function turnoverPctFor(product, avgMonthlyMovement) {
  const qty = Number(product.qty) || 0;
  if (qty <= 0) return 0;
  const sold90Equivalent = avgMonthlyMovement != null ? avgMonthlyMovement * 3 : Number(product.sold90) || 0;
  return Math.round((sold90Equivalent / qty) * 100);
}

// Projects whether current stock will clear before the item expires. Mirrors
// isAtRisk in client/src/helpers.js.
function isAtRiskFor(product, daysLeft, avgMonthlyMovement) {
  if (daysLeft <= 0) return false;
  const qty = Number(product.qty) || 0;
  if (qty <= 0) return false;
  const monthlyMovement = avgMonthlyMovement != null ? avgMonthlyMovement : (Number(product.sold90) || 0) / 3;
  const monthsToSellThrough = monthlyMovement > 0 ? qty / monthlyMovement : Infinity;
  const monthsUntilExpiry = daysLeft / 30.44;
  return monthsToSellThrough > monthsUntilExpiry;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const PICKUP_WINDOW_DAYS = 90; // 3 months out
const PICKUP_GRACE_DAYS = -30; // still surface a batch briefly after it expires
const STRESS_WINDOW_DAYS = 365; // 1 year

// Pick-up items come from the uploaded PharmacySales ledger — real sales of
// specific expiry-dated batches to specific pharmacies — not from KayBee's
// own warehouse stock. That's the point: it tells a rep exactly which
// pharmacy is sitting on stock that's about to expire, not just that some
// SKU somewhere is expiring soon. Matched against Clients by name (trimmed,
// case-insensitive) to find the assignedRep; unmatched names still show up
// for the manager but can't be routed to a specific rep.
async function computeDigestLists(rawSettings) {
  const [products, movementRows, pharmacySales, clients] = await Promise.all([
    db.getAllRows("Products"),
    db.getAllRows("StockMovement"),
    db.getAllRows("PharmacySales"),
    db.getAllRows("Clients"),
  ]);
  const movementIndex = buildMovementIndex(movementRows);
  const slowThreshold = rawSettings.slowThreshold !== undefined ? Number(rawSettings.slowThreshold) : 15;
  const clientIndex = new Map(clients.map((c) => [String(c.name || "").trim().toLowerCase(), c]));

  const pickup = [];
  for (const row of pharmacySales) {
    if (!row.expiry) continue;
    const daysLeft = daysUntilFromToday(row.expiry);
    if (daysLeft < PICKUP_GRACE_DAYS || daysLeft > PICKUP_WINDOW_DAYS) continue;
    const client = clientIndex.get(String(row.pharmacyName || "").trim().toLowerCase());
    pickup.push({
      id: row.id,
      productName: row.productName,
      pharmacyName: row.pharmacyName,
      qty: Number(row.qty) || 0,
      expiry: row.expiry,
      daysLeft,
      assignedRep: client?.assignedRep || null,
    });
  }
  pickup.sort((a, b) => a.daysLeft - b.daysLeft);

  const stress = [];
  for (const p of products) {
    if (!p.expiry) continue;
    const daysLeft = daysUntilFromToday(p.expiry);
    if (daysLeft < 0) continue; // already expired — nothing left to push
    const avgMovement = avgMonthlyMovementFor(p.name, movementIndex);
    if (daysLeft <= STRESS_WINDOW_DAYS && (turnoverPctFor(p, avgMovement) < slowThreshold || isAtRiskFor(p, daysLeft, avgMovement))) {
      stress.push({ id: p.id, name: p.name, qty: Number(p.qty) || 0, expiry: p.expiry, daysLeft, turnover: turnoverPctFor(p, avgMovement) });
    }
  }
  stress.sort((a, b) => a.daysLeft - b.daysLeft);
  return { pickup, stress };
}

// forRepName narrows the pick-up count to that rep's own assigned
// pharmacies; omit it (manager view) to count every pick-up item.
function formatSummaryMessage({ pickup, stress }, forRepName) {
  const pickupCount = forRepName ? pickup.filter((it) => it.assignedRep === forRepName).length : pickup.length;
  if (pickupCount === 0 && stress.length === 0) {
    return "No items to flag this month — nothing is near enough to expiry or slow enough to need action.";
  }
  return (
    `📋 <b>This month's focus</b>\n\n` +
    `📦 <b>${pickupCount}</b> item${pickupCount === 1 ? "" : "s"} to pick up from pharmacies (expiring within 3 months)\n` +
    `📣 <b>${stress.length}</b> item${stress.length === 1 ? "" : "s"} to stress-sell (expiring within a year, moving slowly)\n\n` +
    `Tap a list below for details.`
  );
}

function formatCategoryDetail(items, title, isPickup) {
  if (items.length === 0) return `${title}: nothing to show.`;
  const lines = items.slice(0, 40).map((it) =>
    isPickup
      ? `• <b>${escapeHtml(it.productName)}</b> — ${it.qty} units at <b>${escapeHtml(it.pharmacyName)}</b>, ${it.daysLeft}d to expiry`
      : `• <b>${escapeHtml(it.name)}</b> — ${it.qty} units, ${it.daysLeft}d to expiry, ${it.turnover}% turnover/90d`
  );
  const more = items.length > 40 ? `\n…and ${items.length - 40} more.` : "";
  return `${title} (${items.length})\n\n${lines.join("\n")}${more}`;
}

function categoryButtons(digestId, { pickup, stress }, forRepName) {
  const pickupCount = forRepName ? pickup.filter((it) => it.assignedRep === forRepName).length : pickup.length;
  return [
    { text: `📦 Pick up (${pickupCount})`, callback_data: `pickup:${digestId}` },
    { text: `📣 Stress to sell (${stress.length})`, callback_data: `stress:${digestId}` },
  ];
}

async function dispatchDigestToReps(digestId, lists) {
  const reps = await db.getAllRows("Reps");
  for (const rep of reps) {
    if (!rep.telegramChatId) continue;
    const message = formatSummaryMessage(lists, rep.name);
    const replyMarkup = { inline_keyboard: [categoryButtons(digestId, lists, rep.name)] };
    try {
      await telegram.sendMessage(rep.telegramChatId, message, replyMarkup);
    } catch (e) {
      console.error(`failed to send monthly digest to rep ${rep.name}`, e);
    }
  }
}

async function runMonthlyDigest(month) {
  const settings = await db.getSettings();
  const lists = await computeDigestLists(settings);
  const digest = {
    id: `dg${crypto.randomUUID()}`,
    month,
    status: "pending",
    payload: JSON.stringify(lists),
    createdAt: new Date().toISOString(),
  };
  await db.appendRow("MonthlyDigests", digest);

  if (!settings.managerTelegramChatId) {
    console.warn("Monthly digest computed but no manager Telegram is linked yet — nothing sent.");
    return;
  }
  const summary = formatSummaryMessage(lists);
  if (lists.pickup.length === 0 && lists.stress.length === 0) {
    await telegram.sendMessage(settings.managerTelegramChatId, summary);
    await db.updateRowById("MonthlyDigests", digest.id, { status: "skipped" });
    return;
  }
  await telegram.sendMessage(settings.managerTelegramChatId, summary, {
    inline_keyboard: [
      categoryButtons(digest.id, lists),
      [
        { text: "✅ Approve — send to reps", callback_data: `approve:${digest.id}` },
        { text: "Skip this month", callback_data: `skip:${digest.id}` },
      ],
    ],
  });
}

// Looks up who's tapping a button so pick-up drill-downs can be scoped to
// that person: the manager sees every pharmacy, a rep sees only their own.
async function resolveTelegramRequester(chatId) {
  if (!chatId) return null;
  const [reps, settings] = await Promise.all([db.getAllRows("Reps"), db.getSettings()]);
  if (settings.managerTelegramChatId && String(settings.managerTelegramChatId) === String(chatId)) {
    return { role: "manager" };
  }
  const rep = reps.find((r) => String(r.telegramChatId) === String(chatId));
  return rep ? { role: "rep", repName: rep.name } : null;
}

async function handleOrderDeleteCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, orderId] = (data || "").split(":");
  const orders = await db.getAllRows("Orders");
  const order = orders.find((o) => o.id === orderId);
  if (!order) { await telegram.answerCallbackQuery(id, "This order is no longer available."); return; }
  if (order.status !== "deletion_requested") { await telegram.answerCallbackQuery(id, "Already handled."); return; }

  if (action === "orddel") {
    await db.deleteRowById("Orders", order.id);
    await telegram.answerCallbackQuery(id, "Order deleted.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `Deleted the order for ${order.clientName}.`);
  } else if (action === "ordkeep") {
    await db.updateRowById("Orders", order.id, { status: "confirmed" });
    await telegram.answerCallbackQuery(id, "Kept.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `Kept the order for ${order.clientName}.`);
  }
}

async function handleOfferApprovalCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, orderId] = (data || "").split(":");
  const requester = await resolveTelegramRequester(message?.chat?.id);
  const result = await resolveOfferApproval(orderId, action === "offerappr" ? "approve" : "reject", requester?.repName || "Telegram");
  if (result.notFound) { await telegram.answerCallbackQuery(id, "This order is no longer available."); return; }
  if (!result.ok) { await telegram.answerCallbackQuery(id, "Already handled."); return; }

  if (action === "offerappr") {
    await telegram.answerCallbackQuery(id, "Offer approved.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `✅ Approved the offer for ${result.order.clientName}. Order confirmed.`);
  } else if (action === "offerrej") {
    await telegram.answerCallbackQuery(id, "Offer rejected.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `🚫 Rejected the offer for ${result.order.clientName}.`);
  }
}

// The Head of Sales's one-tap confirmation that an order has (or hasn't
// yet) been keyed into the real POS system — his actual workflow, since he
// doesn't use the in-app "Pending POS" list. "Not yet" just acknowledges;
// the order is already in the pending state by default, nothing to change.
async function handlePosEntryCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, orderId] = (data || "").split(":");
  const orders = await db.getAllRows("Orders");
  const order = orders.find((o) => o.id === orderId);
  if (!order) { await telegram.answerCallbackQuery(id, "This order is no longer available."); return; }

  if (action === "posenter") {
    if (order.posEntered === "true") { await telegram.answerCallbackQuery(id, "Already marked as entered."); return; }
    const requester = await resolveTelegramRequester(message?.chat?.id);
    await db.updateRowById("Orders", order.id, {
      posEntered: "true",
      posEnteredAt: new Date().toISOString(),
      posEnteredBy: requester?.repName || "Telegram",
    });
    await telegram.answerCallbackQuery(id, "Marked as entered in POS ✅");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `✅ Order for ${order.clientName} marked as entered in POS.`);
  } else if (action === "posnotyet") {
    await telegram.answerCallbackQuery(id, "Okay — noted as not entered yet.");
  }
}

// A rep visiting a pharmacy assigned to someone else prompts the manager to
// pick a side, right from the Telegram alert, instead of having to open the
// app and use the Pharmacies tab's assign-rep dropdown.
async function handleReassignmentCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, clientId, newRep] = (data || "").split(":");
  const clients = await db.getAllRows("Clients");
  const client = clients.find((c) => c.id === clientId);
  if (!client) { await telegram.answerCallbackQuery(id, "This pharmacy is no longer available."); return; }

  if (action === "keeprep") {
    await telegram.answerCallbackQuery(id, "Kept as-is.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `${client.name} stays assigned to ${client.assignedRep}.`);
    return;
  }
  if (action === "changerep" && newRep) {
    await db.updateRowById("Clients", client.id, { assignedRep: newRep });
    await telegram.answerCallbackQuery(id, "Reassigned.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `${client.name} is now assigned to ${newRep}.`);
  }
}

async function handleDigestCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, digestId] = (data || "").split(":");
  const digests = await db.getAllRows("MonthlyDigests");
  const digest = digests.find((d) => d.id === digestId);
  if (!digest) { await telegram.answerCallbackQuery(id, "This digest is no longer available."); return; }

  const lists = JSON.parse(digest.payload || '{"pickup":[],"stress":[]}');

  if (action === "pickup" || action === "stress") {
    await telegram.answerCallbackQuery(id, "Here's the list");
    const title = action === "pickup" ? "📦 Pick up from pharmacies" : "📣 Stress to sell";
    if (message?.chat?.id) {
      let items = lists[action];
      if (action === "pickup") {
        const requester = await resolveTelegramRequester(message.chat.id);
        if (requester?.role === "rep") items = items.filter((it) => it.assignedRep === requester.repName);
      }
      await telegram.sendMessage(message.chat.id, formatCategoryDetail(items, title, action === "pickup"));
    }
    return;
  }

  if (digest.status !== "pending") { await telegram.answerCallbackQuery(id, `Already ${digest.status}.`); return; }

  if (action === "approve") {
    await dispatchDigestToReps(digest.id, lists);
    await db.updateRowById("MonthlyDigests", digest.id, { status: "approved" });
    await telegram.answerCallbackQuery(id, "Sent to reps!");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, "✅ Approved — sent to all linked reps.");
  } else if (action === "skip") {
    await db.updateRowById("MonthlyDigests", digest.id, { status: "skipped" });
    await telegram.answerCallbackQuery(id, "Skipped this month.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, "Skipped — nothing sent to reps this month.");
  }
}

const MONTHLY_DIGEST_DAY = 1; // runs on the 1st of each month, at most once
async function checkMonthlyDigest() {
  if (!telegram.isConfigured()) return;
  try {
    const now = new Date();
    const { year, month, day } = beirutDateParts(now);
    if (day !== MONTHLY_DIGEST_DAY) return;
    const settings = await db.getSettings();
    const thisMonth = `${year}-${String(month).padStart(2, "0")}`;
    if (settings.lastMonthlyDigestMonth === thisMonth) return;
    await runMonthlyDigest(thisMonth);
    await db.setSettings({ lastMonthlyDigestMonth: thisMonth });
  } catch (e) {
    console.error("checkMonthlyDigest failed", e);
  }
}

const MONTHLY_DIGEST_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// ---------- Daily activity digest (10pm Beirut) --------------------------
// Replaces the old per-change Telegram ping (see the ActivityLog append in
// the generic change-alert middleware above) with one rollup a day, plus a
// same-time summary of that day's sample activity — explicitly requested
// instead of real-time noise, so this never sends more than one message a
// day even when every section below has content. Skips sending (but still
// stamps the date) on a day with nothing to report, same "no news" logic as
// every other digest job in this file.
const DAILY_ACTIVITY_DIGEST_HOUR = 22;
const DAILY_ACTIVITY_DIGEST_KNOWLEDGE_RESOURCES = ["knowledge-contributions", "admin/training-studies"];
async function checkDailyActivityDigest() {
  if (!telegram.isConfigured()) return;
  try {
    const now = new Date();
    if (beirutHour(now) < DAILY_ACTIVITY_DIGEST_HOUR) return;
    const settings = await db.getSettings();
    const todayStr = todayBeirutStr();
    if (settings.lastActivityDigestDate === todayStr) return;
    if (!settings.managerTelegramChatId) {
      await db.setSettings({ lastActivityDigestDate: todayStr });
      return;
    }

    const [activity, samples] = await Promise.all([db.getAllRows("ActivityLog"), db.getAllRows("Samples")]);
    const todaysActivity = activity.filter((a) => a.createdAt && beirutDateStr(new Date(a.createdAt)) === todayStr);
    const todaysSamples = samples.filter((s) => s.date && beirutDateStr(new Date(s.date)) === todayStr);
    const studyRows = todaysActivity.filter((a) => DAILY_ACTIVITY_DIGEST_KNOWLEDGE_RESOURCES.some((r) => a.resource.startsWith(r)));
    const otherRows = todaysActivity.filter((a) => !DAILY_ACTIVITY_DIGEST_KNOWLEDGE_RESOURCES.some((r) => a.resource.startsWith(r)));

    if (studyRows.length === 0 && otherRows.length === 0 && todaysSamples.length === 0) {
      await db.setSettings({ lastActivityDigestDate: todayStr });
      return;
    }

    const byRep = (rows, toLine) => {
      const map = new Map();
      for (const row of rows) {
        if (!map.has(row.repName)) map.set(row.repName, []);
        map.get(row.repName).push(toLine(row));
      }
      return map;
    };

    const lines = [`📅 <b>Daily activity — ${todayStr}</b>`];

    if (studyRows.length) {
      lines.push("", "📚 <b>Studies &amp; Knowledge added</b>");
      for (const a of studyRows) {
        const what = a.resource.startsWith("admin/training-studies") ? "added a study" : "added to Knowledge";
        lines.push(`• ${escapeHtml(a.repName || "Someone")} ${what}${a.detail ? ` — ${escapeHtml(a.detail)}` : ""}`);
      }
    }

    if (otherRows.length) {
      lines.push("", "🔧 <b>Other changes</b>");
      const map = byRep(otherRows, (a) => `${a.verb} something in ${a.resource}${a.detail ? ` — ${a.detail}` : ""}`);
      for (const [rep, items] of map) lines.push(`<b>${escapeHtml(rep || "Someone")}</b>: ${escapeHtml(items.join("; "))}`);
    }

    if (todaysSamples.length) {
      lines.push("", "💊 <b>Samples today</b>");
      const map = byRep(todaysSamples, (s) => {
        const verb = s.status === "gave" ? "gave" : "flagged interest in";
        const type = s.sampleType === "patient" ? "Patient" : "Personal";
        return `${verb} ${s.productName} x${Number(s.qty) || 1} to ${s.doctorName} (${type})`;
      });
      for (const [rep, items] of map) lines.push(`<b>${escapeHtml(rep || "Someone")}</b>: ${escapeHtml(items.join("; "))}`);
    }

    await telegram.sendMessage(settings.managerTelegramChatId, lines.join("\n"));
    await db.setSettings({ lastActivityDigestDate: todayStr });
  } catch (e) {
    console.error("checkDailyActivityDigest failed", e);
  }
}
const DAILY_ACTIVITY_DIGEST_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// Pings every med rep once, on the 1st of each Beirut calendar month, that
// this month's quiz is ready — the whole point of the monthly cadence is
// that nobody has to remember to go check for it themselves. Idempotent via
// Settings.lastQuizReminderMonth, same "already did this period, skip" guard
// checkDailyActivityDigest uses above; runs hourly but only actually does
// anything on day 1, past a sane morning hour, and only if a manager has
// actually set up a quiz for this month (no quiz = no notification, not an
// empty one).
const MONTHLY_QUIZ_REMINDER_HOUR = 9;
async function checkMonthlyQuizReminder() {
  try {
    const now = new Date();
    if (beirutDateParts(now).day !== 1) return;
    if (beirutHour(now) < MONTHLY_QUIZ_REMINDER_HOUR) return;
    const monthKey = currentQuizMonthKey();
    const settings = await db.getSettings();
    if (settings.lastQuizReminderMonth === monthKey) return;

    const quizRows = await db.getAllRows("MonthlyQuizzes");
    const quizRow = quizRows.find((q) => q.monthKey === monthKey);
    if (!quizRow) return; // nothing set up yet this month — stay quiet, check again next hour

    const reps = await db.getAllRows("Reps");
    const medReps = reps.filter(isMedRepRow).map((r) => r.name);
    const subs = await db.getAllRows("PushSubscriptions");
    for (const repName of medReps) {
      await notifyRep(repName, { title: "This month's quiz is ready", body: "A quick refresher on doctor visits and sample timing — open Check-In to take it.", url: "/" }, subs);
    }
    await db.setSettings({ lastQuizReminderMonth: monthKey });
  } catch (e) {
    console.error("checkMonthlyQuizReminder failed", e);
  }
}
const MONTHLY_QUIZ_REMINDER_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// --- Visit follow-ups ---------------------------------------------------
// A rep can schedule a follow-up (2d/3d/1w/2w/1m from now) right after
// logging a visit. When the due date arrives, the owning rep gets a
// Telegram reminder with buttons to reschedule again (same presets) or stop
// entirely. Each rep only ever sees their own follow-ups' reminders — the
// reminder is sent to that rep's own linked Telegram chat, never anyone
// else's — matching the existing per-rep data isolation.

function followUpButtons(followUpId) {
  return [
    [
      { text: "✅ Sign in (visited)", callback_data: `fusignin:${followUpId}` },
      { text: "⏰ Snooze 2 days", callback_data: `fusnooze:${followUpId}` },
    ],
    [
      { text: "📅 Custom…", callback_data: `fucustom:${followUpId}` },
      { text: "🚫 Not interested — stop", callback_data: `fustop:${followUpId}` },
    ],
  ];
}

// The re-ask sent right after "Sign in" — same idea as the original
// scheduling step in the app (a short list of presets), just compact since
// it's a Telegram message rather than a full form. "Custom…" covers
// anything the fixed presets don't (e.g. "in 2 weeks") by asking the rep to
// reply with a day count — see fucustom in handleFollowUpCallback and
// handleFollowUpTextReply.
function rescheduleButtons(followUpId) {
  return [
    [
      { text: "In 2 days", callback_data: `fu2d:${followUpId}` },
      { text: "In 1 week", callback_data: `fu1w:${followUpId}` },
      { text: "In 1 month", callback_data: `fu1m:${followUpId}` },
    ],
    [
      { text: "📅 Custom…", callback_data: `fucustom:${followUpId}` },
      { text: "No follow-up needed", callback_data: `fudone:${followUpId}` },
    ],
  ];
}

// Minimal visit record for the "Sign in" button on a follow-up reminder —
// registers today's visit straight from Telegram so the rep doesn't have to
// separately open the app and re-log something they just confirmed. Order
// and sample details still go through the app's own Check-In flow (Step 3
// there already has the searchable item dropdown and stock-aware order
// builder — rebuilding that inside Telegram's button-only UI isn't
// practical), so this deliberately only covers the visit itself.
async function createVisitFromFollowUp(followUp) {
  const nameLower = followUp.entityName.toLowerCase().trim();
  const [clients, doctors, nutritionists] = await Promise.all([
    db.getAllRows("Clients"), db.getAllRows("Doctors"), db.getAllRows("Nutritionists"),
  ]);
  const matchedClient = clients.find((c) => c.name.toLowerCase().trim() === nameLower);
  const matchedDoctor = doctors.find((d) => d.name.toLowerCase().trim() === nameLower);
  const matchedNutritionist = nutritionists.find((n) => n.name.toLowerCase().trim() === nameLower);
  const visit = {
    id: `v${crypto.randomUUID()}`,
    client: followUp.entityName,
    notes: "",
    coords: null,
    time: new Date().toISOString(),
    repName: followUp.repName,
    mentionedItems: [],
    objectionTag: "",
    specialty: matchedDoctor?.specialty || matchedNutritionist?.specialty || "",
    area: matchedClient?.area || matchedDoctor?.area || matchedNutritionist?.area || "",
  };
  const row = attachVisitSummaryColumns(visitToRow(visit));
  await db.appendRow("Visits", row);
  const reps = await db.getAllRows("Reps");
  const rep = reps.find((r) => r.name === followUp.repName);
  if (rep?.exportSheetId) await db.appendToRepExportSheet(rep.exportSheetId, row);
  if (followUp.entityType !== "doctor" && matchedClient && !matchedClient.assignedRep) {
    await db.updateRowById("Clients", matchedClient.id, { assignedRep: followUp.repName });
  }
  return visit;
}

// A separate, earlier heads-up than checkFollowUpReminders — that one tells
// the REP the visit is due today; this tells the MANAGER a couple of days
// out that a sample needs to be ready, since prep (ordering it in, pulling
// it from stock) can't happen same-day. needsSample/sampleItems are stamped
// automatically from step 1's "Give next visit" tagging when the follow-up
// is scheduled (see POST /api/followups) — the rep is never asked a second
// time. sampleReminded guards against re-sending if the interval catches
// the same follow-up more than once inside its 2-day window.
async function checkSampleReminders() {
  if (!telegram.isConfigured()) return;
  try {
    const settings = await db.getSettings();
    if (!settings.managerTelegramChatId) return;
    const followUps = await db.getAllRows("FollowUps");
    const due = followUps.filter((f) =>
      f.needsSample === "true" &&
      !f.sampleReminded &&
      f.status !== "stopped" && f.status !== "done" &&
      daysUntilFromToday(f.dueDate) <= 2 && daysUntilFromToday(f.dueDate) >= 0
    );
    for (const f of due) {
      let items = [];
      try { items = JSON.parse(f.sampleItems || "[]"); } catch { items = []; }
      const itemsText = items.length ? items.map((it) => (it.qty > 1 ? `${it.name} ×${it.qty}` : it.name)).join(", ") : "a sample";
      try {
        await telegram.sendMessage(
          settings.managerTelegramChatId,
          `🎁 Sample reminder: <b>${escapeHtml(f.repName)}</b> is due to visit <b>${escapeHtml(f.entityName)}</b> on ${f.dueDate} and will need to bring <b>${escapeHtml(itemsText)}</b> — please have it ready.`
        );
        notifyManagers({
          title: "Sample needed soon",
          body: `${f.repName} visits ${f.entityName} on ${f.dueDate} — needs ${itemsText}`,
          url: "/",
        }).catch(() => {});
        await db.updateRowById("FollowUps", f.id, { sampleReminded: "true" });
      } catch (e) {
        console.error(`failed to send sample reminder for ${f.entityName}`, e);
      }
    }
  } catch (e) {
    console.error("checkSampleReminders failed", e);
  }
}

async function checkFollowUpReminders() {
  if (!telegram.isConfigured()) return;
  try {
    const [followUps, reps] = await Promise.all([db.getAllRows("FollowUps"), db.getAllRows("Reps")]);
    const due = followUps.filter((f) => f.status === "pending" && daysUntilFromToday(f.dueDate) <= 0);
    for (const f of due) {
      const rep = reps.find((r) => r.name === f.repName);
      if (!rep?.telegramChatId) continue;
      try {
        const objectiveLine = f.smartiObjective
          ? `\n\n🎯 Your Next SMARTI Objective from last visit:\n${escapeHtml(f.smartiObjective)}`
          : "";
        await telegram.sendMessage(
          rep.telegramChatId,
          `🔔 Reminder to follow up: visit <b>${escapeHtml(f.entityName)}</b> today.${objectiveLine}\n\nAfter your visit, when should the next follow-up be?`,
          { inline_keyboard: followUpButtons(f.id) }
        );
        await db.updateRowById("FollowUps", f.id, { status: "reminded" });
      } catch (e) {
        console.error(`failed to send follow-up reminder for ${f.entityName}`, e);
      }
    }
  } catch (e) {
    console.error("checkFollowUpReminders failed", e);
  }
}

async function handleFollowUpCallback(callbackQuery) {
  const { id, data, message } = callbackQuery;
  const [action, followUpId] = (data || "").split(":");
  const followUps = await db.getAllRows("FollowUps");
  const followUp = followUps.find((f) => f.id === followUpId);
  if (!followUp) { await telegram.answerCallbackQuery(id, "This follow-up is no longer available."); return; }

  if (action === "fustop") {
    await db.updateRowById("FollowUps", followUp.id, { status: "stopped" });
    await telegram.answerCallbackQuery(id, "Got it — no more follow-ups.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `Marked ${followUp.entityName} as no longer interested. No more reminders.`);
    return;
  }

  if (action === "fucustom") {
    // Reached from either keyboard: followUpButtons (this `followUp` is
    // still "reminded" — a snooze of the same row, like fusnooze) or
    // rescheduleButtons right after Sign In (this `followUp` is already
    // "done" — schedule a brand-new next follow-up, like the fu2d/fu1w/fu1m
    // branch below). Its own status at click time is enough to tell which,
    // with no separate callback_data needed.
    await db.updateRowById("FollowUps", followUp.id, { awaitingCustomReply: followUp.status === "done" ? "new" : "snooze" });
    await telegram.answerCallbackQuery(id, "Reply with a number of days.");
    if (message?.chat?.id) {
      await telegram.sendMessage(message.chat.id, `How many days from today? Reply with just the number (1–365) — e.g. 14 for two weeks.`);
    }
    return;
  }

  if (action === "fusnooze") {
    // Shared with the in-app "Reschedule" action (server/index.js, My
    // Schedule routes) — marks this row "rescheduled", never "done", so a
    // snoozed follow-up is never miscounted as completed, and links the new
    // row back via rescheduledFromId.
    await rescheduleFollowUp(followUp, addDaysToTodayStr(2), "");
    await telegram.answerCallbackQuery(id, "Snoozed 2 days.");
    if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `Follow-up with ${followUp.entityName} snoozed — you'll hear again in 2 days.`);
    return;
  }

  if (action === "fusignin") {
    const visit = await createVisitFromFollowUp(followUp);
    await db.updateRowById("FollowUps", followUp.id, { status: "done", completedAt: new Date().toISOString(), visitId: visit.id });
    await telegram.answerCallbackQuery(id, "Visit logged!");
    if (message?.chat?.id) {
      await telegram.sendMessage(
        message.chat.id,
        `✅ Logged today's visit to <b>${escapeHtml(followUp.entityName)}</b> — it's in Today's visits in the app.\n\n` +
          `If an order was placed or a sample was given, add that in the app's Check-In flow (it has the item list and stock check Telegram can't do).\n\n` +
          `Need another follow-up?`,
        { inline_keyboard: rescheduleButtons(followUp.id) }
      );
    }
    return;
  }

  if (action === "fudone") {
    await telegram.answerCallbackQuery(id, "Got it — no follow-up scheduled.");
    return;
  }

  const preset = FOLLOWUP_PRESETS[action.replace(/^fu/, "")];
  if (!preset) { await telegram.answerCallbackQuery(id, "Unknown action."); return; }

  // NOT a reschedule — this button only ever appears after "Sign in" has
  // already marked `followUp` done (see rescheduleButtons above), so this
  // schedules a brand-new NEXT follow-up rather than replacing the
  // just-completed one. Must not touch `followUp`'s own status/completedAt.
  await db.appendRow("FollowUps", {
    id: `fu${crypto.randomUUID()}`,
    entityName: followUp.entityName,
    entityType: followUp.entityType,
    repName: followUp.repName,
    dueDate: addDaysToTodayStr(preset.days),
    status: "pending",
    visitId: followUp.visitId,
    createdAt: new Date().toISOString(),
    type: followUp.type || "FOLLOW_UP",
    purpose: followUp.purpose || "Follow-up",
    reminderEnabled: "true",
    reminderOffset: "1d",
  });
  await telegram.answerCallbackQuery(id, `Follow-up scheduled ${preset.label}.`);
  if (message?.chat?.id) await telegram.sendMessage(message.chat.id, `Follow-up with ${followUp.entityName} scheduled ${preset.label}.`);
}

// Handles a plain-text reply typed after "📅 Custom…" (see fucustom above).
// Only ever looks at messages from a chat already linked to a rep — nothing
// else in this app reads free-text Telegram messages, so this can't
// misinterpret some unrelated reply as a day count. If more than one of a
// rep's follow-ups is somehow awaiting a reply at once (shouldn't normally
// happen — a rep only has one open "Custom…" prompt at a time), the most
// recently created one is treated as the one being answered and every
// awaiting row is cleared, so a stale prompt from days ago can never be
// accidentally triggered by an unrelated later message.
async function handleFollowUpTextReply(message) {
  const chatId = String(message.chat?.id || "");
  const text = String(message.text || "").trim();
  if (!chatId || !text) return;
  const reps = await db.getAllRows("Reps");
  const rep = reps.find((r) => r.telegramChatId === chatId);
  if (!rep) return;
  const followUps = await db.getAllRows("FollowUps");
  const pending = followUps.filter((f) => f.repName === rep.name && f.awaitingCustomReply);
  if (pending.length === 0) return;
  const target = [...pending].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];

  const days = Number(text);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    await telegram.sendMessage(chatId, `That's not a valid number of days — reply with just a whole number between 1 and 365 (e.g. 14 for two weeks), for your follow-up with ${target.entityName}.`);
    return;
  }

  await Promise.all(pending.map((f) => db.updateRowById("FollowUps", f.id, { awaitingCustomReply: "" })));

  const label = `in ${days} day${days === 1 ? "" : "s"}`;
  if (target.awaitingCustomReply === "new") {
    await db.appendRow("FollowUps", {
      id: `fu${crypto.randomUUID()}`,
      entityName: target.entityName,
      entityType: target.entityType,
      repName: target.repName,
      dueDate: addDaysToTodayStr(days),
      status: "pending",
      visitId: target.visitId,
      createdAt: new Date().toISOString(),
      type: target.type || "FOLLOW_UP",
      purpose: target.purpose || "Follow-up",
      reminderEnabled: "true",
      reminderOffset: "1d",
    });
    await telegram.sendMessage(chatId, `Follow-up with ${target.entityName} scheduled ${label}.`);
  } else {
    await rescheduleFollowUp(target, addDaysToTodayStr(days), "");
    await telegram.sendMessage(chatId, `Follow-up with ${target.entityName} snoozed — you'll hear again ${label}.`);
  }
}

const FOLLOWUP_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// --- My Schedule reminders -------------------------------------------------
// Two distinct reminder shapes, confirmed with the manager before building:
// the default "1 day before" offset (every check-in-created follow-up, and
// any meeting left at its own default) batches into ONE "Tomorrow's
// Schedule" Telegram message per rep, exactly matching the spec's own
// example (a follow-up and a meeting together in one message); "2 days
// before"/"1 hour before" (meeting-only options — a check-in follow-up
// never exposes this selector) fire as individual, single-item reminders
// instead, since batching across different lead times doesn't make sense.
// Both reuse `reminderSentAt` as their own idempotency guard — the exact
// same row-level "mark it sent, never re-query it" pattern `sampleReminded`
// already established, so neither job needs separate "did I already run
// today" tracking in Settings.
const SCHEDULE_DIGEST_HOUR = 18; // 6pm Beirut — late enough in the day that "tomorrow" is unambiguous, early enough reps still see it that evening
async function checkTomorrowScheduleDigest() {
  if (!telegram.isConfigured()) return;
  try {
    const now = new Date();
    if (beirutHour(now) < SCHEDULE_DIGEST_HOUR) return;
    const tomorrow = addDaysToTodayStr(1);
    const [rows, reps] = await Promise.all([db.getAllRows("FollowUps"), db.getAllRows("Reps")]);
    const due = rows.filter((f) =>
      (f.status === "pending" || f.status === "reminded") &&
      f.reminderEnabled !== "false" &&
      (f.reminderOffset || "1d") === "1d" &&
      f.dueDate === tomorrow &&
      !f.reminderSentAt
    );
    if (!due.length) return;
    const byRep = new Map();
    due.forEach((f) => {
      if (!byRep.has(f.repName)) byRep.set(f.repName, []);
      byRep.get(f.repName).push(f);
    });
    for (const [repName, items] of byRep) {
      const rep = reps.find((r) => r.name === repName);
      if (!rep?.telegramChatId) continue;
      items.sort((a, b) => (a.dueTime || "99:99").localeCompare(b.dueTime || "99:99"));
      const lines = items
        .map((f) => `• ${f.dueTime || "Any time"} — ${escapeHtml(f.entityName)} — ${escapeHtml(f.type === "MEETING" ? (f.purpose || "Meeting") : "Follow-up")}`)
        .join("\n");
      try {
        await telegram.sendMessage(
          rep.telegramChatId,
          `🔔 <b>Tomorrow's Schedule</b>\n\nYou have ${items.length} scheduled ${items.length === 1 ? "activity" : "activities"} tomorrow:\n\n${lines}\n\nPlease make sure to complete your scheduled visits.`
        );
        for (const f of items) await db.updateRowById("FollowUps", f.id, { reminderSentAt: new Date().toISOString() });
      } catch (e) {
        console.error(`failed to send tomorrow's schedule digest for ${repName}`, e);
      }
    }
  } catch (e) {
    console.error("checkTomorrowScheduleDigest failed", e);
  }
}

const MEETING_REMINDER_OFFSET_MS = { "2d": 2 * 86400000, "1h": 60 * 60 * 1000 };
async function checkUpcomingMeetingReminders() {
  if (!telegram.isConfigured()) return;
  try {
    const [rows, reps] = await Promise.all([db.getAllRows("FollowUps"), db.getAllRows("Reps")]);
    const candidates = rows.filter((f) =>
      (f.status === "pending" || f.status === "reminded") &&
      f.reminderEnabled !== "false" &&
      (f.reminderOffset === "2d" || f.reminderOffset === "1h") &&
      f.dueDate && f.dueTime &&
      !f.reminderSentAt
    );
    if (!candidates.length) return;
    const nowMs = Date.now();
    for (const f of candidates) {
      const triggerMs = beirutWallClockToInstantMs(f.dueDate, f.dueTime) - MEETING_REMINDER_OFFSET_MS[f.reminderOffset];
      if (nowMs < triggerMs) continue;
      const rep = reps.find((r) => r.name === f.repName);
      if (!rep?.telegramChatId) continue;
      try {
        const offsetLabel = f.reminderOffset === "2d" ? "in 2 days" : "in 1 hour";
        await telegram.sendMessage(
          rep.telegramChatId,
          `🔔 Upcoming ${offsetLabel}: <b>${escapeHtml(f.entityName)}</b> — ${escapeHtml(f.purpose || "Meeting")} on ${f.dueDate} at ${f.dueTime}.`
        );
        await db.updateRowById("FollowUps", f.id, { reminderSentAt: new Date().toISOString() });
      } catch (e) {
        console.error(`failed to send upcoming meeting reminder for ${f.entityName}`, e);
      }
    }
  } catch (e) {
    console.error("checkUpcomingMeetingReminders failed", e);
  }
}

// --- Monthly visits + follow-ups summary ---------------------------------
// Separate from the must-sell digest above (different topic, different
// audience emphasis): each rep gets their own activity stats, and the
// manager gets a full team rollup. All the source data is fetched once
// up front and the per-rep stats are computed in-memory, rather than
// looping a Sheets read per rep, to stay well under the fixed 60
// reads/minute quota shared by the whole team.
async function runMonthlyVisitsSummary(month) {
  const [visits, orders, followUps, reps, clients, doctors, settings] = await Promise.all([
    db.getAllRows("Visits"),
    db.getAllRows("Orders"),
    db.getAllRows("FollowUps"),
    db.getAllRows("Reps"),
    db.getAllRows("Clients"),
    db.getAllRows("Doctors"),
    db.getSettings(),
  ]);

  const pharmacyNames = new Set(clients.map((c) => c.name.toLowerCase().trim()));
  const doctorNames = new Set(doctors.map((d) => d.name.toLowerCase().trim()));

  const inMonth = (dateStr) => beirutMonthKeyOfInstant(dateStr) === month;
  // What actually gets collected after the pharmacy's negotiated discount —
  // orders placed before this field existed have no netTotal stored, so
  // their list total is the best available stand-in.
  const netOf = (o) => (o.netTotal !== "" && o.netTotal !== undefined ? Number(o.netTotal) : Number(o.total) || 0);

  const statsByRep = {};
  for (const rep of reps) {
    const repVisits = visits.filter((v) => v.repName === rep.name && inMonth(v.time));
    const pharmacyVisits = repVisits.filter((v) => pharmacyNames.has(v.client.toLowerCase().trim())).length;
    const doctorVisits = repVisits.filter((v) => doctorNames.has(v.client.toLowerCase().trim())).length;
    const repOrders = orders.filter((o) => o.repName === rep.name && inMonth(o.date));
    const repFollowUps = followUps.filter((f) => f.repName === rep.name && inMonth(f.createdAt));
    statsByRep[rep.name] = {
      visits: repVisits.length,
      pharmacyVisits,
      doctorVisits,
      orders: repOrders.length,
      orderValue: repOrders.reduce((sum, o) => sum + netOf(o), 0),
      followUpsScheduled: repFollowUps.length,
      followUpsStopped: followUps.filter((f) => f.repName === rep.name && f.status === "stopped" && inMonth(f.createdAt)).length,
      followUpsPending: followUps.filter((f) => f.repName === rep.name && (f.status === "pending" || f.status === "reminded")).length,
    };
  }

  for (const rep of reps) {
    if (!rep.telegramChatId) continue;
    const s = statsByRep[rep.name];
    const msg =
      `📊 <b>Your ${month} summary</b>\n\n` +
      `Visits logged: <b>${s.visits}</b> (${s.pharmacyVisits} pharmacies, ${s.doctorVisits} doctors)\n` +
      `Orders placed: <b>${s.orders}</b> — sales collected: <b>${s.orderValue.toLocaleString()}</b>\n` +
      `Follow-ups scheduled: <b>${s.followUpsScheduled}</b>\n` +
      `Follow-ups stopped: <b>${s.followUpsStopped}</b>\n` +
      `Follow-ups still pending: <b>${s.followUpsPending}</b>`;
    try {
      await telegram.sendMessage(rep.telegramChatId, msg);
    } catch (e) {
      console.error(`failed to send monthly visits summary to rep ${rep.name}`, e);
    }
  }

  if (settings.managerTelegramChatId) {
    const lines = reps.map((rep) => {
      const s = statsByRep[rep.name];
      return `• <b>${escapeHtml(rep.name)}</b> — ${s.visits} visits (${s.pharmacyVisits} pharmacies, ${s.doctorVisits} doctors), ${s.orders} orders, <b>${s.orderValue.toLocaleString()}</b> collected, ${s.followUpsScheduled} follow-ups (${s.followUpsPending} pending)`;
    });
    const teamTotal = reps.reduce((sum, rep) => sum + statsByRep[rep.name].orderValue, 0);
    const teamMsg = `📊 <b>Team ${month} summary</b>\n\n${lines.join("\n") || "No reps linked yet."}\n\nTeam total collected: <b>${teamTotal.toLocaleString()}</b>`;
    try {
      await telegram.sendMessage(settings.managerTelegramChatId, teamMsg);
    } catch (e) {
      console.error("failed to send monthly team summary to manager", e);
    }
  }
}

const MONTHLY_VISITS_SUMMARY_DAY = 1; // same day as the must-sell digest, separate message
async function checkMonthlyVisitsSummary() {
  if (!telegram.isConfigured()) return;
  try {
    const now = new Date();
    const { year, month, day } = beirutDateParts(now);
    if (day !== MONTHLY_VISITS_SUMMARY_DAY) return;
    const settings = await db.getSettings();
    // Fires on the 1st, so the month that just ended (not the one that just
    // started, which on day 1 has nothing in it yet) is the one to report.
    // Date.UTC rolls a month index of -1 back into December of the prior
    // year automatically, so the Beirut year-boundary case (Jan 1 -> report
    // last December) needs no special-casing here.
    const prev = new Date(Date.UTC(year, month - 2, 1));
    const prevMonth = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
    if (settings.lastMonthlyVisitsSummaryMonth === prevMonth) return;
    await runMonthlyVisitsSummary(prevMonth);
    await db.setSettings({ lastMonthlyVisitsSummaryMonth: prevMonth });
  } catch (e) {
    console.error("checkMonthlyVisitsSummary failed", e);
  }
}

// Weekly manager reminder to re-upload the Stock/Products sheet (qty +
// expiry) — the app has no way to know inventory changed unless a human
// tells it, so this is purely a nudge, not an automated check. Guarded by
// the exact date string (not just "day === Sunday") so it can only ever
// fire once for a given Sunday even though the interval polls hourly.
async function checkInventoryUpdateReminder() {
  if (!telegram.isConfigured()) return;
  try {
    const now = new Date();
    if (beirutWeekday(now) !== 0) return; // Sunday only
    const settings = await db.getSettings();
    if (!settings.managerTelegramChatId) return;
    const today = beirutDateStr(now);
    if (settings.lastInventoryReminderDate === today) return;
    await telegram.sendMessage(
      settings.managerTelegramChatId,
      "📦 <b>Weekly reminder</b>\n\nUpdate the Stock sheet (quantities + expiry dates) in Settings so expiry alerts and slow-mover numbers stay accurate."
    );
    await db.setSettings({ lastInventoryReminderDate: today });
  } catch (e) {
    console.error("checkInventoryUpdateReminder failed", e);
  }
}


// A rep who forgets to punch out leaves an open "in" forever, which quietly
// breaks anything relying on punch state (and just looks like the app is
// stuck). Once a day, past the cutoff hour, close out anyone still open —
// flagged "auto" for the audit trail/manager Telegram note below. This used
// to also require the rep to confirm or correct that time before punching
// in again (a blocking screen in PunchInGate) — removed because it was
// itself becoming a stuck screen for reps: confirmed:"true" from the start
// means the auto-close is just accepted, no gate, no correction step.
const PUNCH_AUTO_CLOSE_HOUR = 21; // 9pm Beirut
const PUNCH_AUTO_CLOSE_CHECK_INTERVAL_MS = 30 * 60 * 1000;
async function checkMissedPunchOuts() {
  try {
    const now = new Date();
    if (beirutHour(now) < PUNCH_AUTO_CLOSE_HOUR) return;
    const todayStr = beirutDateStr(now);
    const settings = await db.getSettings();
    if (settings.lastPunchAutoCloseDate === todayStr) return;
    const [log, reps] = await Promise.all([db.getAllRows("PunchLog"), db.getAllRows("Reps")]);
    for (const rep of reps) {
      const mine = log.filter((p) => p.repName === rep.name).sort((a, b) => new Date(b.time) - new Date(a.time));
      const last = mine[0];
      if (!last || last.type !== "in") continue;
      const entry = {
        id: `pl${crypto.randomUUID()}`,
        repName: rep.name,
        type: "out",
        time: now.toISOString(),
        coordsLat: "",
        coordsLng: "",
        auto: "true",
        confirmed: "true",
      };
      await db.appendRow("PunchLog", entry);
      if (settings.managerTelegramChatId) {
        const timeStr = now.toLocaleTimeString("en-US", { timeZone: "Asia/Beirut", hour: "numeric", minute: "2-digit" });
        telegram.sendMessage(settings.managerTelegramChatId, `⏰ ${rep.name} didn't punch out — auto-closed at ${timeStr}.`)
          .catch((e) => console.error("missed punch-out telegram notify failed", e));
      }
    }
    await db.setSettings({ lastPunchAutoCloseDate: todayStr });
  } catch (e) {
    console.error("checkMissedPunchOuts failed", e);
  }
}
setTimeout(asBackgroundJob(checkMissedPunchOuts), STARTUP_BACKGROUND_JOB_DELAY_MS);
setInterval(asBackgroundJob(checkMissedPunchOuts), PUNCH_AUTO_CLOSE_CHECK_INTERVAL_MS);

if (telegram.isConfigured()) {
  setTimeout(asBackgroundJob(checkMonthlyDigest), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkFollowUpReminders), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkTomorrowScheduleDigest), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkUpcomingMeetingReminders), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkSampleReminders), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkMonthlyVisitsSummary), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkInventoryUpdateReminder), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setTimeout(asBackgroundJob(checkDailyActivityDigest), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setInterval(asBackgroundJob(checkDailyActivityDigest), DAILY_ACTIVITY_DIGEST_CHECK_INTERVAL_MS);
  setTimeout(asBackgroundJob(checkMonthlyQuizReminder), STARTUP_BACKGROUND_JOB_DELAY_MS);
  setInterval(asBackgroundJob(checkMonthlyQuizReminder), MONTHLY_QUIZ_REMINDER_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkMonthlyDigest), MONTHLY_DIGEST_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkFollowUpReminders), FOLLOWUP_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkTomorrowScheduleDigest), FOLLOWUP_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkUpcomingMeetingReminders), FOLLOWUP_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkSampleReminders), FOLLOWUP_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkMonthlyVisitsSummary), MONTHLY_DIGEST_CHECK_INTERVAL_MS);
  setInterval(asBackgroundJob(checkInventoryUpdateReminder), MONTHLY_DIGEST_CHECK_INTERVAL_MS);
  telegram.getMe().then((me) => { telegramBotUsername = me.username; }).catch((e) => console.error("telegram getMe failed", e));
  if (process.env.RENDER_EXTERNAL_URL) {
    telegram.setWebhook(`${process.env.RENDER_EXTERNAL_URL}/api/telegram/webhook`, TELEGRAM_WEBHOOK_SECRET)
      .catch((e) => console.error("telegram setWebhook failed", e));
  }
}

// Render's free tier sleeps after ~15 minutes with no inbound traffic. A self
// request through the public URL (not localhost) counts as real traffic and
// resets that timer, keeping the service warm without any external pinger.
const SELF_PING_URL = process.env.RENDER_EXTERNAL_URL;
if (SELF_PING_URL) {
  setInterval(() => {
    fetch(`${SELF_PING_URL}/api/health`).catch(() => {});
  }, 10 * 60 * 1000);
}

// Multer (Certifications/Rep Q&A document upload) throws its errors into
// Express's error-handling chain rather than returning them normally, so
// without this they'd surface as an unhandled HTML 500 instead of the JSON
// error shape every other route in this app returns.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || /Only PDF or image files/.test(err?.message || "")) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

app.listen(PORT, () => console.log(`KayBee Tracker server listening on port ${PORT}`));
