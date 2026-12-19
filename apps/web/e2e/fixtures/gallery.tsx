import { I18nProvider } from "@lingui/react";
import { Button, buttonVariants, SectionHeading } from "@rakazo/ui-web";
import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import type { ResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { applyResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { queryClient } from "../../src/lib/query/query";
import "../../src/styles.css";
import { chatScenarios } from "./gallery-chat";
import { projectsScenarios } from "./gallery-projects";
import { FixtureTranscript } from "./thread-fixture";

// Every chat surface and Projects state over fake data, so consistency can be checked without a
// backend. State lives in the URL (?scenario=&theme=&width=&tools=) so any view can be linked.
// A chat scenario is a message list; a Projects scenario is a whole page, so it fills the window.

const IMAGE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#d4d4d4"/><circle cx="160" cy="150" r="70" fill="#a3a3a3"/><rect x="250" y="90" width="150" height="120" rx="12" fill="#737373"/></svg>`;

/** A browser on a sign-in page, as a computer card's still of the screen. */
const SCREEN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" font-family="Helvetica,Arial,sans-serif"><rect width="1280" height="800" fill="#f5f5f7"/><rect width="1280" height="40" fill="#dfe1e5"/><rect x="12" y="8" width="240" height="32" rx="8" fill="#fff"/><text x="28" y="29" font-size="14" fill="#333">Sign in - Harbor Bookings</text><rect y="40" width="1280" height="48" fill="#fff"/><rect x="96" y="50" width="1088" height="28" rx="14" fill="#f1f3f4"/><text x="116" y="69" font-size="14" fill="#444">bookings.example.test/login</text><rect x="450" y="210" width="380" height="380" rx="16" fill="#fff" stroke="#e3e3e8"/><text x="482" y="262" font-size="26" font-weight="700" fill="#111">Welcome back</text><text x="482" y="290" font-size="15" fill="#666">Sign in to manage your reservations.</text><text x="482" y="334" font-size="13" fill="#444">Email</text><rect x="482" y="344" width="316" height="40" rx="8" fill="#fff" stroke="#ccc"/><text x="482" y="414" font-size="13" fill="#444">Password</text><rect x="482" y="424" width="316" height="40" rx="8" fill="#fff" stroke="#ccc"/><rect x="482" y="500" width="316" height="44" rx="8" fill="#2457f5"/><text x="640" y="528" font-size="15" font-weight="700" fill="#fff" text-anchor="middle">Sign in</text><rect y="764" width="1280" height="36" fill="#1f2023"/><text x="1250" y="787" font-size="13" fill="#ccc" text-anchor="end">4:19 PM</text></svg>`;

const params = new URLSearchParams(location.search);
/** The phone preview loads the page again in a 390px iframe, so breakpoints match a real phone. */
const embedded = params.has("embed");
const pageScenario = projectsScenarios.find((item) => item.id === params.get("scenario"));

// The page has no API; answer the reads made on mount with fake data.
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (pageScenario && url.pathname.startsWith("/rpc/")) {
    const answer = pageScenario.answer(url.pathname);
    if (answer) return answer;
    // A read with no fake would picture the wrong screen, so it has to surface as a page error.
    queueMicrotask(() => {
      throw new Error(`The gallery has no answer for ${url.pathname}`);
    });
  }
  if (url.pathname.startsWith("/api/artifacts/"))
    return new Response(IMAGE_SVG, { headers: { "content-type": "image/svg+xml" } });
  if (url.pathname === "/rpc/computer/preview")
    return Response.json({ json: { image: `data:image/svg+xml;base64,${btoa(SCREEN_SVG)}` } });
  if (url.pathname.startsWith("/rpc/"))
    return Response.json({ json: { message: "Not available in the gallery" } }, { status: 503 });
  return realFetch(input, init);
};

type Width = "desktop" | "phone";
type View = { scenario: string; theme: ResolvedAppearance; width: Width; tools: boolean };

function readView(): View {
  return {
    scenario: params.get("scenario") ?? chatScenarios[0]!.id,
    theme: params.get("theme") === "light" ? "light" : "dark",
    width: params.get("width") === "phone" ? "phone" : "desktop",
    tools: params.get("tools") !== "off",
  };
}

function viewQuery(view: View) {
  return new URLSearchParams({
    scenario: view.scenario,
    theme: view.theme,
    width: view.width,
    tools: view.tools ? "on" : "off",
  }).toString();
}

function ScenarioTranscript({ view }: { view: View }) {
  const scenario = chatScenarios.find((item) => item.id === view.scenario) ?? chatScenarios[0]!;
  const answerable = new Set(
    scenario.messages
      .filter((item) => !scenario.inactiveAsks?.includes(item.id))
      .map((item) => item.id),
  );
  return (
    <FixtureTranscript
      key={scenario.id}
      messages={scenario.messages}
      running={scenario.running ?? false}
      showToolActivity={view.tools}
      answerableAskIds={answerable}
      bots={scenario.bots}
    />
  );
}

function Gallery() {
  const [view, setView] = useState(readView);

  useEffect(() => {
    applyResolvedAppearance(view.theme);
    if (!embedded) history.replaceState(null, "", `?${viewQuery(view)}`);
  }, [view]);

  if (pageScenario) return pageScenario.render();
  if (embedded) return <ScenarioTranscript view={view} />;

  const update = (next: Partial<View>) => setView((current) => ({ ...current, ...next }));
  const toggle = (label: string, pressed: boolean, onClick: () => void) => (
    <Button
      size="sm"
      variant={pressed ? "secondary" : "ghost"}
      aria-pressed={pressed}
      onClick={onClick}
    >
      {label}
    </Button>
  );

  return (
    <div className="flex h-dvh bg-background text-foreground">
      <nav className="flex w-48 shrink-0 flex-col gap-0.5 border-r border-border p-2">
        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
          {chatScenarios.map((item) => (
            <Button
              key={item.id}
              variant={item.id === view.scenario ? "secondary" : "ghost"}
              className="justify-start"
              aria-current={item.id === view.scenario ? "page" : undefined}
              onClick={() => update({ scenario: item.id })}
            >
              {item.label}
            </Button>
          ))}
          <SectionHeading variant="label" className="px-2.5 pt-3 pb-1">
            Projects
          </SectionHeading>
          {projectsScenarios.map((item) => (
            <a
              key={item.id}
              href={`?${viewQuery({ ...view, scenario: item.id })}`}
              className={buttonVariants({ variant: "ghost", className: "justify-start" })}
            >
              {item.label}
            </a>
          ))}
        </div>
        <div className="flex flex-col gap-0.5 pt-2">
          {toggle("Dark", view.theme === "dark", () =>
            update({ theme: view.theme === "dark" ? "light" : "dark" }),
          )}
          {toggle("Phone width", view.width === "phone", () =>
            update({ width: view.width === "phone" ? "desktop" : "phone" }),
          )}
          {toggle("Tool activity", view.tools, () => update({ tools: !view.tools }))}
        </div>
      </nav>
      <div data-testid="gallery-frame" className="flex min-w-0 flex-1 justify-center">
        {view.width === "phone" ? (
          <iframe
            key={viewQuery(view)}
            title="Phone preview"
            src={`?${viewQuery(view)}&embed`}
            className="box-content h-full w-[390px] border-x border-border"
          />
        ) : (
          <div className="min-w-0 flex-1">
            <ScenarioTranscript view={view} />
          </div>
        )}
      </div>
    </div>
  );
}

await bootstrapI18n("en");
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <QueryClientProvider client={queryClient}>
      <Gallery />
    </QueryClientProvider>
  </I18nProvider>,
);
