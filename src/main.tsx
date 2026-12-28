import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createHashRouter, RouterProvider } from "react-router-dom";
// Self-hosted fonts (offline-friendly, no CDN): Inter for body/UI, Space Grotesk
// for headings + the big numbers → a modern fintech feel.
import "@fontsource-variable/inter";
import "@fontsource-variable/space-grotesk";
// Terminal skin face (lib/skin.ts). @font-face files only download when used.
import "@fontsource-variable/jetbrains-mono";
// Paper skin headings/numbers and retro skin headings/numbers.
import "@fontsource-variable/newsreader";
import "@fontsource/pixelify-sans/400.css";
import "@fontsource/pixelify-sans/600.css";
import "@fontsource/pixelify-sans/700.css";
import "./index.css";

// Card spotlight (see .card::after in index.css): one passive listener feeds the
// pointer position, relative to the hovered card, into two CSS variables.
window.addEventListener(
  "pointermove",
  (e) => {
    if (e.pointerType !== "mouse") return;
    const card = (e.target as Element | null)?.closest?.(".card");
    if (!(card instanceof HTMLElement)) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
    card.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
  },
  { passive: true },
);
import App from "./App";
import { HorizontError, HorizontLoading } from "./horizont/fallback";
import Dashboard from "./pages/Dashboard";
import Accounts from "./pages/Accounts";
import AccountDetail from "./pages/AccountDetail";
import Import from "./pages/Import";
import Income from "./pages/Income";
import Cashflow from "./pages/Cashflow";
import Calendar from "./pages/Calendar";
import Forecast from "./pages/Forecast";
import Goals from "./pages/Goals";
import Alerts from "./pages/Alerts";
import Ai from "./pages/Ai";
import News from "./pages/News";
import Settings from "./pages/Settings";

const router = createHashRouter([
  {
    path: "/",
    element: <App />,
    children: [
      { index: true, element: <Dashboard /> },
      { path: "accounts", element: <Accounts /> },
      { path: "accounts/:id", element: <AccountDetail /> },
      { path: "income", element: <Income /> },
      { path: "cashflow", element: <Cashflow /> },
      { path: "calendar", element: <Calendar /> },
      { path: "forecast", element: <Forecast /> },
      { path: "goals", element: <Goals /> },
      { path: "alerts", element: <Alerts /> },
      { path: "hirek", element: <News /> },
      { path: "ai", element: <Ai /> },
      { path: "import", element: <Import /> },
      { path: "settings", element: <Settings /> },
    ],
  },
  // The experimental second interface over the same data (#/horizont). Its own
  // chunk, so the original app does not load any of it.
  {
    path: "/horizont",
    lazy: async () => ({ Component: (await import("./horizont/Horizont")).default }),
    hydrateFallbackElement: <HorizontLoading />,
    errorElement: <HorizontError />,
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
