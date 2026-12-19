import { useEffect, useState } from "react";
import { ApiError, api, type Me } from "./api";
import { Shell } from "./components/Shell";
import { useRoute } from "./router";
import { Practice } from "./screens/Practice";
import { SessionDetailView } from "./screens/SessionDetail";
import { Sessions } from "./screens/Sessions";
import { Settings } from "./screens/Settings";
import { Trends } from "./screens/Trends";

export function App() {
  const route = useRoute();
  const [me, setMe] = useState<Me | null>(null);
  const [gate, setGate] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api.me().then(setMe).catch((err: unknown) => {
      if (err instanceof ApiError && (err.code === "sign_in_required" || err.status === 401)) setGate(true);
      else setError(err instanceof Error ? err.message : "Could not open Stillwater.");
    });
  }, []);

  useEffect(() => {
    const titles: Record<string, string> = {
      practice: "Practice",
      sessions: "Sessions",
      session: "Session",
      trends: "Trends",
      settings: "Settings",
    };
    document.title = `${titles[route.name]} · Stillwater`;
  }, [route]);

  if (gate) {
    return (
      <div className="gate">
        <div className="gate-card stack">
          <p className="brand-name">Stillwater</p>
          <h1>Sign in with Grok</h1>
          <p className="muted">This practice log is private. Heart rate, HRV, and sessions open only for the signed-in owner.</p>
        </div>
      </div>
    );
  }
  if (error) return <div className="gate"><p className="error">{error}</p></div>;
  if (!me) return <div className="splash"><p className="muted">Opening Stillwater…</p></div>;

  return (
    <Shell route={route} me={me}>
      {route.name === "practice" ? <Practice /> : null}
      {route.name === "sessions" ? <Sessions /> : null}
      {route.name === "session" ? <SessionDetailView id={route.id} /> : null}
      {route.name === "trends" ? <Trends /> : null}
      {route.name === "settings" ? <Settings me={me} onToken={(ingestToken) => setMe({ ...me, ingestToken })} /> : null}
    </Shell>
  );
}
