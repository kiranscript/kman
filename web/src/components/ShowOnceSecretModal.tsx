import { Check, Copy, KeyRound, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useOptionalAuth } from "../auth/AuthProvider.tsx";
import type { KeySnippets } from "../lib/snippets.ts";
import { Badge } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

export interface ShowOnceSecretEntry {
  id?: string;
  label: string;
  secret: string;
  badge?: string;
  meta?: Array<{ label: string; value: string }>;
}

export interface ShowOnceSecretModalProps {
  secret?: string | null;
  secrets?: ShowOnceSecretEntry[] | null;
  onClear: () => void;
  title: string;
  description?: string;
  secretLabel?: string;
  snippets?: KeySnippets;
  extraNotes?: Array<{ label: string; value: string }>;
  doneLabel?: string;
}

export function ShowOnceSecretModal({
  secret = null,
  secrets = null,
  onClear,
  title,
  description = "Copy this secret now. kman stores only a hash and will never display it again.",
  secretLabel = "Secret",
  snippets,
  extraNotes,
  doneLabel = "Done",
}: ShowOnceSecretModalProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const auth = useOptionalAuth();
  const reauthOpen = auth?.reauthOpen ?? false;
  const hasMultiSecrets = Array.isArray(secrets) && secrets.length > 0;
  const hasActiveSecret = secret !== null || hasMultiSecrets;

  useEffect(() => {
    if (!reauthOpen || !hasActiveSecret) return;
    setCopiedKey(null);
    onClear();
  }, [reauthOpen, hasActiveSecret, onClear]);

  useEffect(() => {
    const clearAll = () => {
      setCopiedKey(null);
      onClear();
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        clearAll();
      }
    };
    window.addEventListener("pagehide", clearAll);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("beforeunload", clearAll);
    return () => {
      window.removeEventListener("pagehide", clearAll);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("beforeunload", clearAll);
    };
  }, [onClear]);

  const copyValue = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
    } catch {
      setCopiedKey(null);
    }
  };

  if (!hasActiveSecret) {
    return null;
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          setCopiedKey(null);
          onClear();
        }
      }}
    >
      <DialogContent data-testid="show-once-secret-modal">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          <div className="rounded-lg border border-[var(--warn)]/40 bg-[var(--warn-bg)] px-3 py-2 text-xs text-[var(--fg)] flex items-start gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
            <span>
              Shown once in memory only. Closing this dialog or leaving the page wipes{" "}
              {hasMultiSecrets && secrets.length > 1 ? "these secrets" : "the secret"}.
            </span>
          </div>

          {hasMultiSecrets ? (
            <div className="space-y-3">
              {secrets.map((entry, idx) => {
                const copyKey = `multi-${entry.id ?? idx}`;
                return (
                  <div
                    key={entry.id ?? `${entry.label}-${idx}`}
                    className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-sm font-medium truncate">{entry.label}</span>
                        {entry.badge && <Badge variant="warn">{entry.badge}</Badge>}
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        aria-label={`Copy secret for ${entry.label}`}
                        onClick={() => void copyValue(copyKey, entry.secret)}
                      >
                        {copiedKey === copyKey ? (
                          <>
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            Copy secret
                          </>
                        )}
                      </Button>
                    </div>
                    <pre
                      data-testid="show-once-secret-value"
                      className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 py-2 text-xs font-mono select-all"
                    >
                      {entry.secret}
                    </pre>
                    {entry.meta && entry.meta.length > 0 && (
                      <dl className="grid gap-1 text-xs text-[var(--muted-fg)]">
                        {entry.meta.map((item) => (
                          <div key={item.label} className="flex flex-wrap gap-1.5">
                            <dt className="font-medium text-[var(--fg)]">{item.label}:</dt>
                            <dd>{item.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            secret !== null && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium uppercase tracking-wide text-[var(--muted-fg)]">
                    {secretLabel}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void copyValue("secret", secret)}
                  >
                    {copiedKey === "secret" ? (
                      <>
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        Copy {secretLabel.toLowerCase()}
                      </>
                    )}
                  </Button>
                </div>
                <pre
                  data-testid="show-once-secret-value"
                  className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--muted)] px-3 py-2.5 text-xs font-mono select-all"
                >
                  {secret}
                </pre>
              </div>
            )
          )}

          {extraNotes && extraNotes.length > 0 && (
            <dl className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 p-3 space-y-1.5 text-xs">
              {extraNotes.map((note) => (
                <div key={note.label} className="flex flex-wrap gap-1.5">
                  <dt className="font-medium text-[var(--fg)]">{note.label}:</dt>
                  <dd className="text-[var(--muted-fg)]">{note.value}</dd>
                </div>
              ))}
            </dl>
          )}

          {snippets && (
            <div className="space-y-2">
              <span className="text-xs font-medium uppercase tracking-wide text-[var(--muted-fg)]">
                SDK quickstart snippets
              </span>
              <Tabs defaultValue="curl">
                <TabsList>
                  <TabsTrigger value="curl">curl</TabsTrigger>
                  <TabsTrigger value="python">Python</TabsTrigger>
                  <TabsTrigger value="node">Node.js</TabsTrigger>
                  <TabsTrigger value="env">Env</TabsTrigger>
                </TabsList>
                {(
                  [
                    ["curl", "curl snippet", snippets.curl],
                    ["python", "Python snippet", snippets.python],
                    ["node", "Node.js snippet", snippets.node],
                    ["env", "Environment variables", snippets.envLines],
                  ] as const
                ).map(([tabKey, label, code]) => (
                  <TabsContent key={tabKey} value={tabKey}>
                    <div className="space-y-2">
                      <div className="flex justify-end">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void copyValue(tabKey, code)}
                        >
                          {copiedKey === tabKey ? (
                            <>
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              Copy {label}
                            </>
                          )}
                        </Button>
                      </div>
                      <pre className="overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--muted)] p-3 text-xs font-mono">
                        {code}
                      </pre>
                    </div>
                  </TabsContent>
                ))}
              </Tabs>
            </div>
          )}

          <div className="flex justify-end pt-2">
            <Button
              variant="primary"
              onClick={() => {
                setCopiedKey(null);
                onClear();
              }}
            >
              {doneLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
