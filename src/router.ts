import { useEffect, useState } from "react";

export type Route =
  | { name: "practice" }
  | { name: "sessions" }
  | { name: "session"; id: string }
  | { name: "trends" }
  | { name: "settings" };

export function parseRoute(pathname: string): Route {
  if (pathname.startsWith("/sessions/")) {
    const id = decodeURIComponent(pathname.slice("/sessions/".length));
    return id ? { name: "session", id } : { name: "sessions" };
  }
  if (pathname === "/sessions") return { name: "sessions" };
  if (pathname === "/trends") return { name: "trends" };
  if (pathname === "/settings") return { name: "settings" };
  return { name: "practice" };
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return route;
}

export function navigate(href: string) {
  if (window.location.pathname === href) return;
  window.history.pushState(null, "", href);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function onLink(href: string) {
  return (event: { metaKey: boolean; ctrlKey: boolean; button: number; preventDefault: () => void }) => {
    if (event.metaKey || event.ctrlKey || event.button !== 0) return;
    event.preventDefault();
    navigate(href);
  };
}
