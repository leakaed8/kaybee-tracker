import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";

// Registered unconditionally (not just when a rep opts into push
// notifications, which PushNotificationSetup also registers the same file
// for — registering twice is harmless, the browser just returns the
// existing registration) — this is what lets the app OPEN at all with no
// connection at all, not just what lets it receive push notifications. See
// public/sw.js for what it actually caches and why.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // No service worker this session — the app still works online, it
      // just won't survive a fully offline reload. Nothing to surface to
      // the rep; nothing actionable on their end either way.
    });
  });
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
