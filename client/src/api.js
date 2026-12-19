// A stalled request (dropped connection, a slow Render cold-start that never
// comes back, anything) has no natural end — fetch() itself has no timeout,
// so without this an action like Punch In can spin on "Punching in…"
// forever with no way for the rep to know something's wrong or retry.
// Render's own dashboard warns a free-tier instance waking from sleep (or
// right after a fresh deploy) "can delay requests by 50 seconds or more" —
// a shorter timeout than that isn't "fail fast on a real problem," it's
// "kill a cold-start request that would have succeeded," which is exactly
// what was happening at 25s (the very first request after any redeploy
// failed with "Couldn't reach the server" even though the server was fine,
// just still waking up).
const REQUEST_TIMEOUT_MS = 60000;

// `retries` (default 0, opt in per call site) only re-attempts a request
// that never got a response at all (timeout/dropped connection) — never a
// request the server actually answered, even with an error status, since
// that's a real rejection worth surfacing immediately, not a network blip.
// Only wire this up for calls a caller has confirmed are safe to repeat
// (e.g. a read-only preview, or a commit route specifically designed to be
// idempotent) — blindly retrying an arbitrary mutating action (an order, a
// visit) risks a real double-submission if the first attempt actually
// reached the server and only the response was lost in transit.
async function request(path, options, retries = 0) {
  // Airplane mode (or any state with zero network interface up) should fail
  // instantly, not wait out the 60s cold-start allowance above — that's for
  // a request that actually went out and got no answer back, not one that
  // never had anywhere to go. navigator.onLine reflects "no network
  // interface at all," which is exactly airplane mode; a real captive-
  // portal/DNS-is-up-but-server-is-down case still falls through to fetch()
  // and the timeout below, since the browser can't know about that in
  // advance.
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new TypeError("Failed to fetch");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res;
  // A FormData body (Certifications/Rep Q&A document upload) must NOT get a
  // manual Content-Type — the browser sets its own with the multipart
  // boundary, and overriding it here would break multer's parsing.
  const isFormData = options?.body instanceof FormData;
  try {
    res = await fetch(`/api${path}`, {
      headers: isFormData ? {} : { "Content-Type": "application/json" },
      signal: controller.signal,
      ...options,
    });
  } catch (e) {
    if (e.name === "AbortError") {
      if (retries > 0) return request(path, options, retries - 1);
      throw new Error("Couldn't reach the server — check your connection and try again.");
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed: ${res.status}`);
  }
  return res.json();
}

// Builds a query string from a params object, dropping undefined/null/empty
// values so callers can pass a sparse object without worrying about it
// (e.g. { client: "", limit: 5 } becomes just "?limit=5").
function qs(params) {
  const clean = Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (clean.length === 0) return "";
  return `?${new URLSearchParams(clean).toString()}`;
}

// Certifications/Rep Q&A uploads: fields plus an optional `file` (a File
// object from an <input type="file">) go into one multipart FormData body.
function toFormData(fields) {
  const fd = new FormData();
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null) continue;
    fd.append(key, value);
  }
  return fd;
}

export const api = {
  login: (passcode) => request("/login", { method: "POST", body: JSON.stringify({ passcode }) }),
  logout: () => request("/logout", { method: "POST" }),
  getSession: () => request("/session"),
  bootstrap: (opts) => request(opts?.fresh ? "/bootstrap?fresh=true" : "/bootstrap"),
  bootstrapReference: (opts) => request(opts?.fresh ? "/bootstrap/reference?fresh=true" : "/bootstrap/reference"),
  getVisits: (params) => request(`/visits${qs(params)}`),
  getOrders: (params) => request(`/orders${qs(params)}`),
  getSamples: (params) => request(`/samples${qs(params)}`),
  getMedicalPromotionSummary: (params) => request(`/medical-promotion-summary${qs(params)}`),
  getPunchLog: (params) => request(`/punch-log${qs(params)}`),
  getOutreachLogToday: () => request("/outreach-log/today"),
  getCompetitorSightings: (params) => request(`/competitor-sightings${qs(params)}`),
  getCompetitorProducts: (params) => request(`/competitor-products${qs(params)}`),
  exportCompetitorProducts: () => request("/competitor-products/export"),
  getClientVisitStats: (names) => request("/clients/visit-stats", { method: "POST", body: JSON.stringify({ names }) }),
  getVisitCadence: () => request("/visit-cadence"),
  getDoctorVisitStats: (names) => request("/doctors/visit-stats", { method: "POST", body: JSON.stringify({ names }) }),
  // Doctor-visit redesign: one combined read for a single doctor's Pre-Call
  // brief (lastVisit/memory) + full Timeline. Distinct from the batch
  // getDoctorVisitStats above, which is only for DoctorsView's list rows.
  getDoctorProfile: (name) => request(`/doctors/${encodeURIComponent(name)}/profile`),
  getNutritionistVisitStats: (names) => request("/nutritionists/visit-stats", { method: "POST", body: JSON.stringify({ names }) }),
  getNutritionistProfile: (name) => request(`/nutritionists/${encodeURIComponent(name)}/profile`),
  // Pharmacy/supplement-store equivalent (Manager Performance Management
  // redesign) — same shape as getDoctorProfile, used by ClientsView's
  // History-toggle upgrade.
  getClientProfile: (name) => request(`/clients/${encodeURIComponent(name)}/profile`),
  addProduct: (product) => request("/products", { method: "POST", body: JSON.stringify(product) }),
  removeProduct: (id) => request(`/products/${id}`, { method: "DELETE" }),
  addCatalogProduct: (product) => request("/product-catalog", { method: "POST", body: JSON.stringify(product) }),
  updateCatalogProduct: (id, patch) => request(`/product-catalog/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeCatalogProduct: (id) => request(`/product-catalog/${id}`, { method: "DELETE" }),
  importCatalogProductsBulk: (products) => request("/product-catalog/import-bulk", { method: "POST", body: JSON.stringify({ products }) }),
  uploadCatalogProductImages: (id, fields) => request(`/product-catalog/${id}`, { method: "PATCH", body: toFormData(fields) }),
  setCatalogProductImageApproval: (id, status, which) =>
    request(`/product-catalog/${id}/image-approval`, { method: "PATCH", body: JSON.stringify({ status, which }) }),
  getCatalogProductImageUrl: (id, which) => request(`/product-catalog/${id}/image-url?which=${which}`),
  findMissingCatalogImages: (ids) => request("/product-catalog/find-images", { method: "POST", body: JSON.stringify(ids ? { ids } : {}) }),
  getFindImagesStatus: () => request("/product-catalog/find-images/status"),
  getProductCatalogStudies: (id) => request(`/product-catalog/${id}/studies`),
  importSampleInventory: () => request("/products/import-sample", { method: "POST" }),
  importBulkProducts: (products) => request("/products/import-bulk", { method: "POST", body: JSON.stringify({ products }) }),
  exportProductPriceList: () => request("/products/export-price-list"),
  exportClientLocations: (kind) => request(`/clients/export-locations${qs({ kind })}`),
  addVisit: (visit) => request("/visits", { method: "POST", body: JSON.stringify(visit) }),
  updateVisit: (id, patch) => request(`/visits/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeVisit: (id) => request(`/visits/${id}`, { method: "DELETE" }),
  cancelVisit: (id) => request(`/visits/${id}/cancel`, { method: "POST" }),
  punch: (type, coords) => request("/punch", { method: "POST", body: JSON.stringify({ type, coords }) }),
  createOrder: (order) => request("/orders", { method: "POST", body: JSON.stringify(order) }),
  updateOrder: (id, patch) => request(`/orders/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteOrder: (id) => request(`/orders/${id}`, { method: "DELETE" }),
  requestDeleteOrder: (id) => request(`/orders/${id}/request-delete`, { method: "POST" }),
  approveDeleteOrder: (id) => request(`/orders/${id}/approve-delete`, { method: "POST" }),
  denyDeleteOrder: (id) => request(`/orders/${id}/deny-delete`, { method: "POST" }),
  markOrderPosEntered: (id) => request(`/orders/${id}/pos-entered`, { method: "PATCH" }),
  approveOffer: (id) => request(`/orders/${id}/approve-offer`, { method: "POST" }),
  rejectOffer: (id) => request(`/orders/${id}/reject-offer`, { method: "POST" }),
  addOffer: (offer) => request("/offers", { method: "POST", body: JSON.stringify(offer) }),
  updateOffer: (id, patch) => request(`/offers/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeOffer: (id) => request(`/offers/${id}`, { method: "DELETE" }),
  addClient: (client) => request("/clients", { method: "POST", body: JSON.stringify(client) }),
  importClientsBulk: (payload) => request("/clients/import-bulk", { method: "POST", body: JSON.stringify(payload) }),
  // retries: 2 — both routes are read-only-or-idempotent by design (preview
  // never writes anything; commit always re-classifies from scratch and
  // only ever adds a row that's still genuinely new), so silently retrying
  // a request that timed out without a response is safe here, unlike most
  // mutating calls in this file.
  previewClientImport: (rows) => request("/clients/import-preview", { method: "POST", body: JSON.stringify({ rows }) }, 2),
  commitClientImport: (rows) => request("/clients/import-preview/commit", { method: "POST", body: JSON.stringify({ rows }) }, 2),
  getClientImportReview: () => request("/clients/import-review"),
  getZahraaTerritoryFixCandidates: () => request("/clients/fix-zahraa-territory"),
  applyZahraaTerritoryFix: (ids) => request("/clients/fix-zahraa-territory/apply", { method: "POST", body: JSON.stringify({ ids }) }),
  bulkRemoveClients: (ids) => request("/clients/bulk-remove", { method: "POST", body: JSON.stringify({ ids }) }),
  removeClient: (id) => request(`/clients/${id}`, { method: "DELETE" }),
  assignClientRep: (id, assignedRep) => request(`/clients/${id}`, { method: "PATCH", body: JSON.stringify({ assignedRep }) }),
  changeClientDiscount: (id, payload) => request(`/clients/${id}/discount-change`, { method: "POST", body: JSON.stringify(payload) }),
  getClientDiscountHistory: (id) => request(`/clients/${id}/discount-history`),
  updateClientSubTerritory: (id, subTerritory) => request(`/clients/${id}`, { method: "PATCH", body: JSON.stringify({ subTerritory }) }),
  getDahiyehSubTerritorySuggestions: () => request("/clients/dahiyeh-subterritory-suggestions"),
  applyDahiyehSubTerritorySuggestions: (assignments) => request("/clients/dahiyeh-subterritory-suggestions/apply", { method: "POST", body: JSON.stringify({ assignments }) }),
  completeClientInfo: (id, patch) => request(`/clients/${id}/complete-info`, { method: "PATCH", body: JSON.stringify(patch) }),
  completeDoctorInfo: (id, patch) => request(`/doctors/${id}/complete-info`, { method: "PATCH", body: JSON.stringify(patch) }),
  setDoctorSchedule: (id, schedule) => request(`/doctors/${id}/schedule`, { method: "PATCH", body: JSON.stringify({ schedule }) }),
  mergeDoctorSpecialty: (fromValues, toValue) => request("/doctors/merge-specialty", { method: "POST", body: JSON.stringify({ fromValues, toValue }) }),
  addDoctor: (doctor) => request("/doctors", { method: "POST", body: JSON.stringify(doctor) }),
  importDoctorsBulk: (payload) => request("/doctors/import-bulk", { method: "POST", body: JSON.stringify(payload) }),
  removeDoctor: (id) => request(`/doctors/${id}`, { method: "DELETE" }),
  completeNutritionistInfo: (id, patch) => request(`/nutritionists/${id}/complete-info`, { method: "PATCH", body: JSON.stringify(patch) }),
  addNutritionist: (nutritionist) => request("/nutritionists", { method: "POST", body: JSON.stringify(nutritionist) }),
  importNutritionistsBulk: (payload) => request("/nutritionists/import-bulk", { method: "POST", body: JSON.stringify(payload) }),
  removeNutritionist: (id) => request(`/nutritionists/${id}`, { method: "DELETE" }),
  getReps: () => request("/reps"),
  addRep: (rep) => request("/reps", { method: "POST", body: JSON.stringify(rep) }),
  updateRep: (id, patch) => request(`/reps/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeRep: (id) => request(`/reps/${id}`, { method: "DELETE" }),
  createRepExportSheet: (id, email) => request(`/reps/${id}/create-export-sheet`, { method: "POST", body: JSON.stringify({ email }) }),
  getMyExportSheet: () => request("/reps/me/export-sheet"),
  getVapidPublicKey: () => request("/push/vapid-public-key"),
  savePushSubscription: (subscription) => request("/push/subscribe", { method: "POST", body: JSON.stringify({ subscription }) }),
  logOutreach: (entry) => request("/outreach-log", { method: "POST", body: JSON.stringify(entry) }),
  updateSettings: (patch) => request("/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  getStockMovement: (year) => request(`/stock-movement${year ? `?year=${year}` : ""}`),
  saveStockMovement: (payload) => request("/stock-movement", { method: "POST", body: JSON.stringify(payload) }),
  getTelegramStatus: () => request("/telegram/status"),
  sendTelegramDigestNow: () => request("/telegram/send-digest-now", { method: "POST" }),
  getMyTelegramLinkCode: () => request("/reps/me/telegram-link-code", { method: "POST" }),
  getRepTelegramLinkCode: (id) => request(`/reps/${id}/telegram-link-code`, { method: "POST" }),
  getManagerTelegramLinkCode: () => request("/settings/telegram-link-code", { method: "POST" }),
  scheduleFollowUp: (followUp) => request("/followups", { method: "POST", body: JSON.stringify(followUp) }),
  stopFollowUp: (payload) => request("/followups/stop", { method: "POST", body: JSON.stringify(payload) }),
  addSamples: (payload) => request("/samples", { method: "POST", body: JSON.stringify(payload) }),
  getPharmacySalesStatus: () => request("/pharmacy-sales/status"),
  importPharmacySales: (rows) => request("/pharmacy-sales/import", { method: "POST", body: JSON.stringify({ rows }) }),
  getDiscountAuditReasons: () => request("/discount-audit/reasons"),
  saveDiscountAuditReason: (clientName, reason) => request("/discount-audit/reasons", { method: "POST", body: JSON.stringify({ clientName, reason }) }),
  removeDiscountAuditReason: (id) => request(`/discount-audit/reasons/${id}`, { method: "DELETE" }),
  getDiscountAuditResults: () => request("/discount-audit/results"),
  saveDiscountAuditResults: (results) => request("/discount-audit/results", { method: "POST", body: JSON.stringify({ results }) }),
  getPerformanceReviews: (params) => request(`/performance-reviews${qs(params)}`),
  createPerformanceReview: (review) => request("/performance-reviews", { method: "POST", body: JSON.stringify(review) }),
  acknowledgePerformanceReview: (id, repComment) => request(`/performance-reviews/${id}/acknowledge`, { method: "PATCH", body: JSON.stringify({ repComment }) }),
  getSalesContests: () => request("/sales-contests"),
  createSalesContest: (contest) => request("/sales-contests", { method: "POST", body: JSON.stringify(contest) }),
  getContestLeaderboard: (id) => request(`/sales-contests/${id}/leaderboard`),
  closeSalesContest: (id) => request(`/sales-contests/${id}/close`, { method: "PATCH" }),
  getCompensationPlans: () => request("/compensation-plans"),
  saveCompensationPlan: (plan) => request("/compensation-plans", { method: "POST", body: JSON.stringify(plan) }),
  getCompensationSummary: (params) => request(`/compensation/summary${qs(params)}`),
  getKnowledgeContributions: () => request("/knowledge-contributions"),
  addKnowledgeContribution: (contribution) => request("/knowledge-contributions", { method: "POST", body: JSON.stringify(contribution) }),
  removeKnowledgeContribution: (id) => request(`/knowledge-contributions/${id}`, { method: "DELETE" }),
  getKnowledgeSubspecialties: () => request("/knowledge-subspecialties"),
  addKnowledgeSubspecialty: (payload) => request("/knowledge-subspecialties", { method: "POST", body: JSON.stringify(payload) }),
  addCompetitor: (competitor) => request("/competitors", { method: "POST", body: JSON.stringify(competitor) }),
  updateCompetitor: (id, patch) => request(`/competitors/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeCompetitor: (id) => request(`/competitors/${id}`, { method: "DELETE" }),
  addCompetitorProduct: (product) => request("/competitor-products", { method: "POST", body: JSON.stringify(product) }),
  importCompetitorProductsBulk: (products) => request("/competitor-products/import-bulk", { method: "POST", body: JSON.stringify({ products }) }),
  updateCompetitorProduct: (id, patch) => request(`/competitor-products/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeCompetitorProduct: (id) => request(`/competitor-products/${id}`, { method: "DELETE" }),
  addVisitComment: (visitId, text) => request(`/visits/${visitId}/comments`, { method: "POST", body: JSON.stringify({ text }) }),
  getTrainingVideos: () => request("/training-videos"),
  getTrainingVideo: (id) => request(`/training-videos/${id}`),
  addTrainingVideo: (payload) => request("/admin/training-videos", { method: "POST", body: JSON.stringify(payload) }),
  updateTrainingVideo: (id, patch) => request(`/admin/training-videos/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeTrainingVideo: (id) => request(`/admin/training-videos/${id}`, { method: "DELETE" }),
  getTrainingPlaybackUrl: (id) => request(`/training-videos/${id}/playback-url`),
  completeTrainingVideo: (id, quizResponses) => request(`/training-videos/${id}/complete`, { method: "POST", body: JSON.stringify({ quizResponses }) }),
  getTrainingProgress: () => request("/training-progress"),
  getMonthlyQuiz: () => request("/monthly-quiz"),
  submitMonthlyQuiz: (responses) => request("/monthly-quiz/responses", { method: "POST", body: JSON.stringify({ responses }) }),
  setMonthlyQuiz: (monthKey, quiz) => request("/admin/monthly-quiz", { method: "POST", body: JSON.stringify({ monthKey, quiz }) }),
  getMonthlyQuizResults: (monthKey) => request(`/admin/monthly-quiz/${monthKey}`),
  getTrainingStudies: () => request("/training-studies"),
  addTrainingStudy: (payload) => request("/admin/training-studies", { method: "POST", body: JSON.stringify(payload) }),
  updateTrainingStudy: (id, patch) => request(`/admin/training-studies/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeTrainingStudy: (id) => request(`/admin/training-studies/${id}`, { method: "DELETE" }),
  markTrainingStudyViewed: (id) => request(`/training-studies/${id}/viewed`, { method: "POST" }),
  tagTrainingStudyNutrient: (id, nutrient) => request(`/training-studies/${id}/nutrient`, { method: "PATCH", body: JSON.stringify({ nutrient }) }),
  getTrainingStudyIngredientOptions: () => request("/training-studies/ingredient-options"),
  linkTrainingStudyToIngredient: (id, ingredientId) => request(`/training-studies/${id}/ingredient`, { method: "PATCH", body: JSON.stringify({ ingredientId }) }),
  getRecallCategories: () => request("/recall/categories"),
  getRecallCategory: (id) => request(`/recall/categories/${id}`),
  getRecallAssignments: (repName) => request(`/recall/assignments?repName=${encodeURIComponent(repName)}`),
  saveRecallAssignments: (repName, categoryIds) => request("/recall/assignments", { method: "POST", body: JSON.stringify({ repName, categoryIds }) }),
  getRecallDosageForms: () => request("/recall/dosage-forms"),
  updateRecallCompetitorResearch: (id, patch) => request(`/recall/competitor-research/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  updateRecallOurProduct: (linkId, patch) => request(`/recall/our-products/${linkId}`, { method: "PATCH", body: JSON.stringify(patch) }),
  addRecallProductLink: (payload) => request("/recall/product-links", { method: "POST", body: JSON.stringify(payload) }),
  removeRecallProductLink: (linkId) => request(`/recall/product-links/${linkId}`, { method: "DELETE" }),
  addRecallRetailerListing: (listing) => request("/recall/retailer-listings", { method: "POST", body: JSON.stringify(listing) }),
  updateRecallRetailerListing: (id, patch) => request(`/recall/retailer-listings/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  resolveRecallFieldConflict: (id, resolution) => request(`/recall/field-conflicts/${id}/resolve`, { method: "PATCH", body: JSON.stringify({ resolution }) }),
  getRecallLinkableProducts: () => request("/recall/linkable-products"),
  getRecallCompetitorRelationships: () => request("/recall/competitor-relationships"),
  addRecallCompetitorRelationship: (payload) => request("/recall/competitor-relationships", { method: "POST", body: JSON.stringify(payload) }),
  removeRecallCompetitorRelationship: (id) => request(`/recall/competitor-relationships/${id}`, { method: "DELETE" }),

  // ---------- Product Expert: Why Our Products? ----------
  addRecallFeature: (fields) => request("/recall/features", { method: "POST", body: toFormData(fields) }),
  updateRecallFeature: (id, fields) => request(`/recall/features/${id}`, { method: "PATCH", body: toFormData(fields) }),
  removeRecallFeature: (id) => request(`/recall/features/${id}`, { method: "DELETE" }),
  setRecallFeatureDifferentiator: (id, isKeyDifferentiator) =>
    request(`/recall/features/${id}/differentiator`, { method: "PATCH", body: JSON.stringify({ isKeyDifferentiator }) }),
  getRecallFeatureImageUrl: (id) => request(`/recall/features/${id}/image-url`),
  addRecallBenefit: (payload) => request("/recall/benefits", { method: "POST", body: JSON.stringify(payload) }),
  updateRecallBenefit: (id, patch) => request(`/recall/benefits/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeRecallBenefit: (id) => request(`/recall/benefits/${id}`, { method: "DELETE" }),
  setRecallBenefitDifferentiator: (id, isKeyDifferentiator) =>
    request(`/recall/benefits/${id}/differentiator`, { method: "PATCH", body: JSON.stringify({ isKeyDifferentiator }) }),
  saveRecallCategoryUsp: (categoryId, text) => request(`/recall/categories/${categoryId}/usp`, { method: "PUT", body: JSON.stringify({ text }) }),
  approveRecallCategoryUsp: (categoryId, text) => request(`/recall/categories/${categoryId}/usp/approve`, { method: "PATCH", body: JSON.stringify({ text }) }),
  addRecallAdvantage: (payload) => request("/recall/advantages", { method: "POST", body: JSON.stringify(payload) }),
  updateRecallAdvantage: (id, patch) => request(`/recall/advantages/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeRecallAdvantage: (id) => request(`/recall/advantages/${id}`, { method: "DELETE" }),

  // ---------- Manager Performance Management redesign ----------
  correctInteractionType: (visitId, interactionType, reason) =>
    request(`/visits/${visitId}/interaction-type`, { method: "PATCH", body: JSON.stringify({ interactionType, reason }) }),
  getAuditLog: (params) => request(`/audit-log${qs(params)}`),
  getRepTargets: () => request("/rep-targets"),
  saveRepTarget: (repName, patch) => request(`/rep-targets/${encodeURIComponent(repName)}`, { method: "PUT", body: JSON.stringify(patch) }),
  assignDoctorRep: (id, assignedRep) => request(`/doctors/${id}`, { method: "PATCH", body: JSON.stringify({ assignedRep }) }),
  assignNutritionistRep: (id, assignedRep) => request(`/nutritionists/${id}`, { method: "PATCH", body: JSON.stringify({ assignedRep }) }),
  updateNutritionistDiscount: (id, discountRate) => request(`/nutritionists/${id}`, { method: "PATCH", body: JSON.stringify({ discountRate }) }),
  getFollowUps: (params) => request(`/followups${qs(params)}`),
  updateFollowUp: (id, patch) => request(`/followups/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),

  // ---------- Sample tracking ----------
  getSampleFulfillments: () => request("/sample-fulfillments"),
  updateSampleFulfillment: (followUpId, productId, patch) =>
    request(`/sample-fulfillments/${followUpId}/${productId}`, { method: "PATCH", body: JSON.stringify(patch) }),
  clearExpiredSampleFulfillments: () => request("/sample-fulfillments/clear-expired", { method: "POST" }),
  getSamplePrepStock: () => request("/sample-prep-stock"),
  restockSamplePrep: (payload) => request("/sample-prep-stock/restock", { method: "POST", body: JSON.stringify(payload) }),
  updateSamplePrepStock: (id, patch) => request(`/sample-prep-stock/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeSamplePrepStock: (id) => request(`/sample-prep-stock/${id}`, { method: "DELETE" }),

  // ---------- My Schedule ----------
  // getSchedule reuses GET /followups (same tab holds both check-in-driven
  // follow-ups and manual meetings) with an optional from/to month range.
  getSchedule: (params) => request(`/followups${qs(params)}`),
  createMeeting: (payload) => request("/schedule/meetings", { method: "POST", body: JSON.stringify(payload) }),
  completeActivity: (id) => request(`/schedule/${id}/complete`, { method: "PATCH" }),
  rescheduleActivity: (id, payload) => request(`/schedule/${id}/reschedule`, { method: "PATCH", body: JSON.stringify(payload) }),
  cancelActivity: (id) => request(`/schedule/${id}/cancel`, { method: "PATCH" }),
  getManagerNotes: (repName) => request(`/manager-notes${qs({ repName })}`),
  addManagerNote: (note) => request("/manager-notes", { method: "POST", body: JSON.stringify(note) }),

  // ---------- Product Expert: Certifications + Rep Q&A ----------
  getCertifications: () => request("/certifications"),
  addCertification: (fields) => request("/admin/certifications", { method: "POST", body: toFormData(fields) }),
  updateCertification: (id, fields) => request(`/admin/certifications/${id}`, { method: "PATCH", body: toFormData(fields) }),
  removeCertification: (id) => request(`/admin/certifications/${id}`, { method: "DELETE" }),
  getCertificationViewUrl: (id) => request(`/certifications/${id}/view-url`),
  getRepQuestions: () => request("/rep-questions"),
  addRepQuestion: (payload) => request("/rep-questions", { method: "POST", body: JSON.stringify(payload) }),
  answerRepQuestion: (id, fields) => request(`/admin/rep-questions/${id}/answer`, { method: "PATCH", body: toFormData(fields) }),
  getRepQuestionAnswerViewUrl: (id) => request(`/rep-questions/${id}/answer-document/view-url`),
};
