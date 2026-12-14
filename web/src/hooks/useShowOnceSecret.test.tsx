import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { useTransientSecretClear } from "./useShowOnceSecret.ts";

function TransientHarness() {
  const [secret, setSecret] = useState("sk-secret-initial");
  useTransientSecretClear(() => setSecret(""));

  return (
    <div>
      <button type="button" onClick={() => setSecret("sk-secret-retyped")}>
        Refill
      </button>
      <p data-testid="transient-probe">{secret || "EMPTY"}</p>
    </div>
  );
}

describe("useTransientSecretClear", () => {
  it("clears transient secret state on pagehide, beforeunload, and persisted pageshow only", () => {
    render(<TransientHarness />);
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("sk-secret-initial");

    // Non-persisted pageshow should not clear an active form input.
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: false }));
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("sk-secret-initial");

    // Persisted bfcache restore clears transient secret state.
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("EMPTY");

    fireEvent.click(screen.getByRole("button", { name: "Refill" }));
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("sk-secret-retyped");
    fireEvent(window, new Event("pagehide"));
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("EMPTY");

    fireEvent.click(screen.getByRole("button", { name: "Refill" }));
    fireEvent(window, new Event("beforeunload"));
    expect(screen.getByTestId("transient-probe")).toHaveTextContent("EMPTY");
  });
});
