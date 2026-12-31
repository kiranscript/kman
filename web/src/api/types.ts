export type { BrowserSession, BrowserSessionList, components, operations, paths } from "../../../server/src/adminapi/types.ts";
import type { BrowserSession } from "../../../server/src/adminapi/types.ts";

export interface AuthStatusResponse {
  needs_setup: boolean;
  authenticated: boolean;
  demo?: boolean;
  session?: BrowserSession;
}

export interface SetupTokenInfo {
  id: string;
  purpose: "setup" | "reset";
  created_at: string;
  expires_at: string;
}

export interface CreatedBrowserSession {
  session: BrowserSession;
}

export interface APIErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}
