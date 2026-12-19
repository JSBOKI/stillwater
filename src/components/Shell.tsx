import type { ReactNode } from "react";
import type { Me } from "../api";
import { onLink, type Route } from "../router";

const TABS = [
  { href: "/", name: "practice", label: "Practice" },
  { href: "/sessions", name: "sessions", label: "Sessions" },
  { href: "/trends", name: "trends", label: "Trends" },
  { href: "/settings", name: "settings", label: "Settings" },
] as const;

export function Shell({ route, me, children }: { route: Route; me: Me; children: ReactNode }) {
  const active = route.name === "session" ? "sessions" : route.name;
  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="/" onClick={onLink("/")}>
          <span className="mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="5" fill="none" stroke="#d7f25a" strokeWidth="1.6"/><circle cx="9" cy="9" r="1.6" fill="#ff6a45"/></svg>
          </span>
          <span>
            <p className="brand-name">Stillwater</p>
            <p className="brand-sub">Breathwork & apnea</p>
          </span>
        </a>
        <p className="who">{me.simulated ? "Private" : "Signed in"}<strong>{me.name || "You"}</strong></p>
      </header>
      <nav className="tabbar" aria-label="Primary">
        <a className="side-brand" href="/" onClick={onLink("/")}>
          <p className="brand-name">Stillwater</p>
          <p className="brand-sub">Breathwork & apnea</p>
        </a>
        {TABS.map((tab) => (
          <a key={tab.href} className={active === tab.name ? "tab active" : "tab"} href={tab.href} onClick={onLink(tab.href)}>
            <Icon name={tab.name} />
            {tab.label}
          </a>
        ))}
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}

function Icon({ name }: { name: string }) {
  if (name === "sessions") {
    return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M8 6h11M8 12h11M8 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/></svg>;
  }
  if (name === "trends") {
    return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 16l5-5 3 3 7-8"/><path d="M4 20h16"/></svg>;
  }
  if (name === "settings") {
    return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="3"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/></svg>;
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/></svg>;
}
