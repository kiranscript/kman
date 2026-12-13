export type { components, operations, paths } from "./generated.ts";

export interface BrowserSession {
  id: string;
  created_at: string;
  last_used_at: string;
  idle_until: string;
  expires_at: string;
  remembered: boolean;
  elevated_until?: string;
  client: string;
  client_ip: string;
  current?: boolean;
}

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

export interface BrowserSessionList {
  sessions: BrowserSession[];
}

export interface APIErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}
