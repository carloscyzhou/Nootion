// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary, isChunkLoadError } from "../src/components/ErrorBoundary";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(node: React.ReactNode) {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root!.render(node);
  });
  return container;
}

function Boom({ fail, message = "Boom!" }: { fail: boolean; message?: string }) {
  if (fail) throw new Error(message);
  return <div data-ok>Recovered</div>;
}

describe("ErrorBoundary", () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it("shows an error fallback instead of a white screen and recovers on retry", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFail = true;
    function ToggleBoom() {
      if (shouldFail) throw new Error("Home widget crashed");
      return <div data-ok>OK</div>;
    }

    const host = mount(
      <ErrorBoundary scope="route" resetKey="/">
        <ToggleBoom />
      </ErrorBoundary>,
    );

    const alert = host.querySelector("[role='alert']");
    expect(alert?.textContent).toContain("Home widget crashed");
    const retry = host.querySelector<HTMLButtonElement>("[data-error-retry]");
    expect(retry).toBeTruthy();

    shouldFail = false;
    act(() => {
      retry!.click();
    });
    expect(host.querySelector("[data-ok]")?.textContent).toBe("OK");
  });

  it("resets automatically when resetKey changes (route navigation)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = mount(
      <ErrorBoundary scope="route" resetKey="/">
        <Boom fail={true} message="Broken route" />
      </ErrorBoundary>,
    );
    expect(host.querySelector("[role='alert']")?.textContent).toContain("Broken route");

    mount(
      <ErrorBoundary scope="route" resetKey="/agents">
        <Boom fail={false} />
      </ErrorBoundary>,
    );
    expect(host.querySelector("[data-ok]")?.textContent).toBe("Recovered");
  });

  it("recognizes dynamic import chunk load errors", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: /assets/HomePage-abc.js"))).toBe(true);
    expect(isChunkLoadError(new Error("Normal error"))).toBe(false);

    const host = mount(
      <ErrorBoundary scope="app">
        <Boom fail={true} message="Failed to fetch dynamically imported module: /assets/HomePage-old.js" />
      </ErrorBoundary>,
    );
    expect(host.querySelector("[data-error-reload]")).toBeTruthy();
    expect(host.querySelector("[data-error-retry]")).toBeNull();
  });
});
