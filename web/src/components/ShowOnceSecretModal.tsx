import { Check, Copy, KeyRound, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import type { KeySnippets } from "../lib/snippets.ts";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

export interface ShowOnceSecretModalProps {
  secret: string | null;
  onClear: () => void;
  title: string;
  description?: string;
  secretLabel?: string;
  snippets?: KeySnippets;
  doneLabel?: string;
}

export function ShowOnceSecretModal({
  secret,
  onClear,
  title,
  description = "Copy this secret now. kman stores only a hash and will never display it again.",
  secretLabel = "Secret",
  snippets,
  doneLabel = "Done",
}: ShowOnceSecretModalProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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

  if (secret === null) {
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
              Shown once in memory only. Closing this dialog or leaving the page wipes the secret.
            </span>
          </div>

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
