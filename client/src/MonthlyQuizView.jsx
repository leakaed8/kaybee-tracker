import React, { useState, useEffect } from "react";
import { api } from "./api.js";
import { TrainingQuiz } from "./TrainingView.jsx";
import { todayBeirutStr } from "./helpers.js";

// Kept local (not imported from App.jsx) to avoid a circular import between
// the two files — same convention ScheduleView.jsx/RecallView.jsx already use.
const inputStyle = { width: "100%", padding: "8px 10px", borderRadius: 7, border: "1px solid #E5DFD3", fontSize: 13, background: "#FAF7F2" };

// Monthly Med Rep Quiz — a short refresher on HOW to approach a doctor and
// WHEN to give samples, not product/clinical knowledge (that's what
// Training videos and Product Expert -> Studies already cover). Reuses
// TrainingQuiz as-is (same multiple_choice JSON shape TrainingVideos.quiz
// already established) rather than building a second quiz-taking UI.
//
// Deliberately has NO "remind me later"/dismiss option — the banner only
// ever shows while this month's quiz is genuinely still unanswered, and
// taking it is the only thing that makes it go away. That's the point: a
// dismissible reminder is easy to keep dismissing forever.
export function MonthlyQuizBanner() {
  const [status, setStatus] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api.getMonthlyQuiz().then(setStatus).catch(() => setStatus(null));
  }, []);

  if (!status || !status.quiz || status.quiz.length === 0 || status.completed) return null;

  const submit = async (responses) => {
    setSubmitting(true);
    setError("");
    try {
      await api.submitMonthlyQuiz(responses);
      setShowModal(false);
      setStatus((prev) => ({ ...prev, completed: true }));
    } catch (e) {
      setError(e.message || "Couldn't submit your answers.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div style={{ background: "#FEF6E7", border: "1px solid #E9C98A", borderRadius: 10, padding: "12px 16px", margin: "4px 0 16px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div style={{ fontSize: 12.5, color: "#8A6B3A", fontWeight: 500 }}>
          📝 This month's quiz is ready — {status.quiz.length} question{status.quiz.length === 1 ? "" : "s"}, about 2 minutes.
        </div>
        <button
          onClick={() => setShowModal(true)}
          style={{ padding: "8px 16px", borderRadius: 8, border: "none", background: "#1F2A24", color: "#FAF7F2", fontSize: 12.5, fontWeight: 500, whiteSpace: "nowrap", minHeight: 38 }}
        >
          Take it now
        </button>
      </div>

      {showModal && (
        <div
          style={{ position: "fixed", inset: 0, background: "rgba(31,42,36,0.55)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, overflowY: "auto" }}
          onClick={() => setShowModal(false)}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: 480 }}>
            <TrainingQuiz quiz={status.quiz} onSubmit={submit} submitting={submitting} />
            {error && <div style={{ fontSize: 12, color: "#B33A3A", marginTop: 8 }}>{error}</div>}
          </div>
        </div>
      )}
    </>
  );
}

// Manager-only: author/replace a given month's quiz (same "paste the quiz
// JSON" convention the training-video admin UI already uses — see
// AddTrainingVideoForm/EditTrainingVideoForm in TrainingView.jsx) and see
// who's completed it.
export function MonthlyQuizAdminSection() {
  const [monthKey, setMonthKey] = useState(() => todayBeirutStr().slice(0, 7));
  const [quizText, setQuizText] = useState("");
  const [responses, setResponses] = useState([]);
  const [notYetCompleted, setNotYetCompleted] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  const load = (mk) => {
    setLoading(true);
    setError("");
    setSaved(false);
    api.getMonthlyQuizResults(mk)
      .then((d) => {
        setQuizText(JSON.stringify(d.quiz || [], null, 2));
        setResponses(d.responses || []);
        setNotYetCompleted(d.notYetCompleted || []);
      })
      .catch((e) => setError(e.message || "Couldn't load this month's quiz."))
      .finally(() => setLoading(false));
  };

  useEffect(() => { load(monthKey); }, [monthKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setError("");
    setSaved(false);
    let quiz;
    try {
      const parsed = JSON.parse(quizText);
      quiz = Array.isArray(parsed) ? parsed : parsed.quiz;
      if (!Array.isArray(quiz)) throw new Error("not an array");
    } catch {
      setError("Quiz isn't valid JSON — paste either a JSON array of questions, or the { \"quiz\": [...] } object.");
      return;
    }
    setSaving(true);
    try {
      await api.setMonthlyQuiz(monthKey, quiz);
      setSaved(true);
      load(monthKey);
    } catch (e) {
      setError(e.message || "Couldn't save this month's quiz.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <p style={{ fontSize: 12.5, color: "#8A8272", margin: "0 0 12px" }}>
        A short refresher sent to every med rep at the start of the month — how to approach a doctor, when to give samples, how to grow the relationship. Not product/clinical knowledge (see Product Expert → Studies for that).
      </p>

      <div style={{ marginBottom: 10 }}>
        <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>Month</label>
        <input type="month" value={monthKey} onChange={(e) => setMonthKey(e.target.value)} style={{ ...inputStyle, maxWidth: 200 }} />
      </div>

      {loading ? (
        <div style={{ fontSize: 12.5, color: "#8A8272" }}>Loading…</div>
      ) : (
        <>
          <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>Quiz JSON</label>
          <textarea
            value={quizText}
            onChange={(e) => setQuizText(e.target.value)}
            rows={14}
            style={{ ...inputStyle, resize: "vertical", fontFamily: "'IBM Plex Mono', monospace", fontSize: 12 }}
          />
          {error && <div style={{ fontSize: 12, color: "#B33A3A", marginTop: 6 }}>{error}</div>}
          {saved && <div style={{ fontSize: 12, color: "#4C7A5E", marginTop: 6 }}>Saved.</div>}
          <button
            onClick={save}
            disabled={saving}
            style={{ marginTop: 8, padding: "8px 16px", borderRadius: 8, border: "none", background: saving ? "#D8D2C4" : "#1F2A24", color: "#FAF7F2", fontSize: 13, fontWeight: 500 }}
          >
            {saving ? "Saving…" : "Save this month's quiz"}
          </button>

          <div style={{ marginTop: 20, paddingTop: 16, borderTop: "1px solid #E5DFD3" }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Completion — {monthKey}</div>
            {responses.length === 0 && notYetCompleted.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "#8A8272" }}>No med reps on file yet.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {responses.map((r) => (
                  <div key={r.repName} style={{ fontSize: 12.5, color: "#4C7A5E", display: "flex", justifyContent: "space-between" }}>
                    <span>✓ {r.repName}</span>
                    <span style={{ color: "#8A8272" }}>{new Date(r.completedAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })}</span>
                  </div>
                ))}
                {notYetCompleted.map((name) => (
                  <div key={name} style={{ fontSize: 12.5, color: "#B7AF9E" }}>○ {name} — not yet</div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
