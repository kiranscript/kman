import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ShowOnceSecretModal } from "./ShowOnceSecretModal.tsx";
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";

function Harness({ initialSecret }: { initialSecret: string }) {
  const { value, present, clear } = useShowOnceSecret<string>(initialSecret);
  const [savedNotice, setSavedNotice] = useState(false);

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          present("kmn_re_revealed_999");
          setSavedNotice(false);
        }}
      >
        Reveal another
      </button>
      <ShowOnceSecretModal
        secret={value}
        onClear={() => {
          clear();
          setSavedNotice(true);
        }}
        title="Your new virtual key"
        secretLabel="Virtual key"
        description="Save this key now. It cannot be retrieved again."
        snippets={{
          envLines: "export OPENAI_API_KEY='kmn_secret_123'",
          curl: "curl -H 'Authorization: Bearer kmn_secret_123'",
          python: 'client = OpenAI(api_key="kmn_secret_123")',
          node: 'new OpenAI({ apiKey: "kmn_secret_123" })',
        }}
      />
      {savedNotice && <p data-testid="cleared-notice">Secret cleared from memory</p>}
      <p data-testid="state-probe">{value === null ? "NULL" : "PRESENT"}</p>
    </div>
  );
}

describe("ShowOnceSecretModal and useShowOnceSecret", () => {
  it("keeps secret only in state, copies it, and wipes it on modal close", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<Harness initialSecret="kmn_secret_once_abc" />);

    expect(screen.getByText("kmn_secret_once_abc")).toBeInTheDocument();
    expect(screen.getByTestId("state-probe")).toHaveTextContent("PRESENT");
    expect(Object.keys(window.localStorage ?? {})).toHaveLength(0);
    expect(Object.keys(window.sessionStorage ?? {})).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: /copy virtual key/i }));
    expect(writeText).toHaveBeenCalledWith("kmn_secret_once_abc");

    await user.click(screen.getByRole("button", { name: /done/i }));
    expect(screen.queryByText("kmn_secret_once_abc")).not.toBeInTheDocument();
    expect(screen.getByTestId("state-probe")).toHaveTextContent("NULL");
    expect(screen.getByTestId("cleared-notice")).toBeInTheDocument();
  });

  it("wipes secret from state and DOM on pagehide and bfcache pageshow", () => {
    render(<Harness initialSecret="kmn_secret_pagehide_xyz" />);
    expect(screen.getByText("kmn_secret_pagehide_xyz")).toBeInTheDocument();

    fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
    expect(screen.queryByText("kmn_secret_pagehide_xyz")).not.toBeInTheDocument();
    expect(screen.getByTestId("state-probe")).toHaveTextContent("NULL");
  });

  it("wipes secret on persisted bfcache pageshow even if pagehide was missed", async () => {
    const user = userEvent.setup();
    render(<Harness initialSecret="kmn_secret_init" />);
    await user.click(screen.getByRole("button", { name: /done/i }));
    await user.click(screen.getByRole("button", { name: /reveal another/i }));
    expect(screen.getByText("kmn_re_revealed_999")).toBeInTheDocument();

    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    expect(screen.queryByText("kmn_re_revealed_999")).not.toBeInTheDocument();
    expect(screen.getByTestId("state-probe")).toHaveTextContent("NULL");
  });

  it("displays multiple rotated key secrets, copies individually, and wipes all on close and pagehide", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    function MultiHarness() {
      const { value, present, clear } = useShowOnceSecret<
        Array<{ id: string; label: string; secret: string; badge?: string }>
      >([
        { id: "k1", label: "prod-web", secret: "kmn_rot_first_111" },
        { id: "k2", label: "batch-worker", secret: "kmn_rot_second_222", badge: "disabled" },
      ]);

      return (
        <div>
          <button
            type="button"
            onClick={() =>
              present([
                { id: "k1", label: "prod-web", secret: "kmn_rot_third_333" },
              ])
            }
          >
            Present again
          </button>
          <ShowOnceSecretModal
            secrets={value}
            onClear={clear}
            title="New secrets for 2 keys on openai-main"
            description="The old secrets stopped working at once. Save all 2 before closing."
          />
          <p data-testid="multi-probe">{value === null ? "NULL" : `COUNT:${value.length}`}</p>
        </div>
      );
    }

    render(<MultiHarness />);
    expect(screen.getByText("kmn_rot_first_111")).toBeInTheDocument();
    expect(screen.getByText("kmn_rot_second_222")).toBeInTheDocument();
    expect(screen.getByText("disabled")).toBeInTheDocument();

    const values = screen.getAllByTestId("show-once-secret-value");
    expect(values).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: /copy secret for batch-worker/i }));
    expect(writeText).toHaveBeenCalledWith("kmn_rot_second_222");

    await user.click(screen.getByRole("button", { name: /done/i }));
    expect(screen.queryByText("kmn_rot_first_111")).not.toBeInTheDocument();
    expect(screen.queryByText("kmn_rot_second_222")).not.toBeInTheDocument();
    expect(screen.getByTestId("multi-probe")).toHaveTextContent("NULL");

    await user.click(screen.getByRole("button", { name: /present again/i }));
    expect(screen.getByText("kmn_rot_third_333")).toBeInTheDocument();
    fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
    expect(screen.queryByText("kmn_rot_third_333")).not.toBeInTheDocument();
    expect(screen.getByTestId("multi-probe")).toHaveTextContent("NULL");
  });
});
