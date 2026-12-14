import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { useEffect, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { sanitizeUntrustedText } from "../components/overview/overviewLogic.ts";
import { Alert } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import {
  validateCredentialInput,
  type Credential,
  type KeyItem,
  type Upstream,
} from "./upstreamsHelpers.ts";

function useClearSecretOnUnload(setSecret: Dispatch<SetStateAction<string>>) {
  useEffect(() => {
    const clear = () => setSecret("");
    window.addEventListener("pagehide", clear);
    window.addEventListener("beforeunload", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("beforeunload", clear);
    };
  }, [setSecret]);
}

export interface AddCredentialDialogProps {
  upstream: Upstream | null;
  onClose: () => void;
  onSuccess: (created: Credential) => void;
}

export function AddCredentialDialog({
  upstream,
  onClose,
  onSuccess,
}: AddCredentialDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; secret?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);

  useClearSecretOnUnload(setSecret);

  useEffect(() => {
    setName("");
    setSecret("");
    setFieldErrors({});
    setFormError(null);
  }, [upstream]);

  const addMutation = useMutation({
    mutationFn: (body: components["schemas"]["AddCredentialRequest"]) =>
      api.v1.post("/admin/v1/credentials", { body }),
    onSuccess: async (created: Credential) => {
      setSecret("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(created);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Could not add credential.");
    },
  });

  const handleClose = () => {
    setSecret("");
    setFieldErrors({});
    setFormError(null);
    onClose();
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!upstream) return;
    setFormError(null);
    const errs = validateCredentialInput(name, secret, upstream.auth, {
      requireName: true,
      requireSecret: true,
    });
    setFieldErrors(errs);
    if (errs.name || errs.secret) {
      return;
    }
    addMutation.mutate({
      upstream: upstream.id,
      name: name.trim(),
      secret,
    });
  };

  return (
    <Dialog
      open={upstream !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) handleClose();
      }}
    >
      <DialogContent
        data-testid="add-credential-dialog"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Add credential to {upstream ? sanitizeUntrustedText(upstream.name) : ""}
          </DialogTitle>
          <DialogDescription>
            kman seals this provider secret with AES-GCM at rest and never displays it again.
          </DialogDescription>
        </DialogHeader>

        {upstream && (
          <form noValidate onSubmit={handleSubmit} className="mt-4 space-y-4">
            {formError && <Alert variant="danger">{formError}</Alert>}

            <div className="space-y-1.5">
              <Label htmlFor="add-cred-name">Credential name</Label>
              <Input
                id="add-cred-name"
                placeholder="openai-prod"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: undefined }));
                }}
              />
              {fieldErrors.name && (
                <p className="text-xs text-[var(--danger)]">{fieldErrors.name}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="add-cred-secret">Credential secret</Label>
              <Input
                id="add-cred-secret"
                type="password"
                autoComplete="off"
                placeholder={
                  upstream.auth.style === "basic" && !upstream.auth.basic_username
                    ? "user:password"
                    : "Provider secret…"
                }
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  if (fieldErrors.secret) setFieldErrors((p) => ({ ...p, secret: undefined }));
                }}
              />
              {fieldErrors.secret && (
                <p className="text-xs text-[var(--danger)]">{fieldErrors.secret}</p>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={addMutation.isPending}>
                {addMutation.isPending ? "Saving…" : "Save credential"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface CredentialTarget {
  upstream: Upstream;
  credential: Credential;
}

export interface EditCredentialDialogProps {
  target: CredentialTarget | null;
  onClose: () => void;
  onSuccess: (updated: Credential) => void;
}

export function EditCredentialDialog({
  target,
  onClose,
  onSuccess,
}: EditCredentialDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; secret?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);

  useClearSecretOnUnload(setSecret);

  useEffect(() => {
    if (!target) {
      setSecret("");
      return;
    }
    setName(target.credential.name);
    setSecret("");
    setFieldErrors({});
    setFormError(null);
  }, [target]);

  const updateMutation = useMutation({
    mutationFn: ({
      ref,
      body,
    }: {
      ref: string;
      body: components["schemas"]["CredentialUpdate"];
    }) => api.v1.patch("/admin/v1/credentials/{ref}", { path: { ref }, body }),
    onSuccess: async (updated: Credential) => {
      setSecret("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(updated);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Could not update credential.");
    },
  });

  const handleClose = () => {
    setSecret("");
    setFieldErrors({});
    setFormError(null);
    onClose();
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!target) return;
    setFormError(null);

    const trimmedName = name.trim();
    const errs = validateCredentialInput(name, secret, target.upstream.auth, {
      requireName: true,
      requireSecret: false,
    });
    setFieldErrors(errs);
    if (errs.name || errs.secret) {
      return;
    }

    const nameChanged = trimmedName !== target.credential.name;
    const hasSecret = secret !== "";
    if (!nameChanged && !hasSecret) {
      setFormError("Enter a new name or a replacement secret.");
      return;
    }

    updateMutation.mutate({
      ref: target.credential.id,
      body: {
        ...(nameChanged ? { name: trimmedName } : {}),
        ...(hasSecret ? { secret } : {}),
      },
    });
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) handleClose();
      }}
    >
      <DialogContent
        data-testid="edit-credential-dialog"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Rename or replace credential{" "}
            {target ? sanitizeUntrustedText(target.credential.name) : ""}
          </DialogTitle>
          <DialogDescription>
            Update this credential&apos;s name or replace its provider secret in place. Existing
            virtual keys keep working without rotation. Requires step-up password confirmation.
          </DialogDescription>
        </DialogHeader>

        {target && (
          <form noValidate onSubmit={handleSubmit} className="mt-4 space-y-4">
            {formError && <Alert variant="danger">{formError}</Alert>}

            <div className="space-y-1.5">
              <Label htmlFor="edit-cred-name">Credential name</Label>
              <Input
                id="edit-cred-name"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: undefined }));
                  if (formError) setFormError(null);
                }}
              />
              {fieldErrors.name && (
                <p className="text-xs text-[var(--danger)]">{fieldErrors.name}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="edit-cred-secret">Replacement secret (optional)</Label>
              <Input
                id="edit-cred-secret"
                type="password"
                autoComplete="off"
                placeholder="Leave blank to keep current secret"
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  if (fieldErrors.secret) setFieldErrors((p) => ({ ...p, secret: undefined }));
                  if (formError) setFormError(null);
                }}
              />
              {fieldErrors.secret && (
                <p className="text-xs text-[var(--danger)]">{fieldErrors.secret}</p>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface RemoveCredentialDialogProps {
  target: CredentialTarget | null;
  dependentKeys: KeyItem[];
  onClose: () => void;
  onSuccess: (removed: Credential) => void;
}

export function RemoveCredentialDialog({
  target,
  dependentKeys,
  onClose,
  onSuccess,
}: RemoveCredentialDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [target]);

  const removeMutation = useMutation({
    mutationFn: (ref: string) =>
      api.v1.del("/admin/v1/credentials/{ref}", { path: { ref } }),
    onSuccess: async (removed: Credential) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["exposure"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(removed);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Could not remove credential.");
    },
  });

  const depNames = dependentKeys
    .slice(0, 5)
    .map((k) => sanitizeUntrustedText(k.name || k.id))
    .join(", ");

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) onClose();
      }}
    >
      <DialogContent
        data-testid="remove-credential-dialog"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Remove credential {target ? sanitizeUntrustedText(target.credential.name) : ""}?
          </DialogTitle>
          <DialogDescription>
            This permanently deletes the credential on{" "}
            {target ? sanitizeUntrustedText(target.upstream.name) : ""} and wipes its sealed secret.
            Requires step-up password confirmation.
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="mt-4 space-y-4">
            {error && (
              <Alert variant="danger" className="text-xs space-y-1.5">
                <p>{error}</p>
                <p>
                  <Link to="/keys" className="font-medium underline" onClick={onClose}>
                    Open Virtual Keys to revoke dependent keys
                  </Link>
                </p>
              </Alert>
            )}

            {dependentKeys.length > 0 ? (
              <Alert variant="warn" className="text-xs flex items-start gap-2">
                <AlertTriangle
                  className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p>
                    {dependentKeys.length}{" "}
                    {dependentKeys.length === 1
                      ? "dependent virtual key"
                      : "dependent virtual keys"}{" "}
                    ({depNames}
                    {dependentKeys.length > 5 ? ", …" : ""}) currently use this credential. Removal
                    will be refused until those keys are revoked.
                  </p>
                  {!error && (
                    <Link
                      to="/keys"
                      className="inline-block font-medium text-[var(--accent)] hover:underline"
                      onClick={onClose}
                    >
                      Manage Virtual Keys
                    </Link>
                  )}
                </div>
              </Alert>
            ) : (
              <Alert variant="info" className="text-xs">
                No non-revoked virtual keys depend on this credential. Removing it wipes its sealed
                secret immediately.
              </Alert>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={removeMutation.isPending}
                onClick={() => {
                  setError(null);
                  removeMutation.mutate(target.credential.id);
                }}
              >
                {removeMutation.isPending ? "Removing…" : "Remove credential"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export type CompromisedCredential = components["schemas"]["CompromisedCredential"];

export interface CompromiseCredentialDialogProps {
  target: CredentialTarget | null;
  dependentKeys: KeyItem[];
  onClose: () => void;
  onSuccess: (result: CompromisedCredential) => void;
}

export function CompromiseCredentialDialog({
  target,
  dependentKeys,
  onClose,
  onSuccess,
}: CompromiseCredentialDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [secret, setSecret] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const [secretError, setSecretError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useClearSecretOnUnload(setSecret);

  useEffect(() => {
    setSecret("");
    setConfirmName("");
    setSecretError(null);
    setFormError(null);
  }, [target]);

  const compromiseMutation = useMutation({
    mutationFn: ({ ref, nextSecret }: { ref: string; nextSecret: string }) =>
      api.v1.post("/admin/v1/credentials/{ref}/compromise", {
        path: { ref },
        body: { secret: nextSecret },
      }),
    onSuccess: async (res: CompromisedCredential) => {
      setSecret("");
      setConfirmName("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["incidents"] }),
        queryClient.invalidateQueries({ queryKey: ["exposure"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(res);
    },
    onError: (err) => {
      setFormError(
        err instanceof ApiError ? err.message : "Could not replace compromised credential.",
      );
    },
  });

  const handleClose = () => {
    setSecret("");
    setConfirmName("");
    setSecretError(null);
    setFormError(null);
    onClose();
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!target || confirmName !== target.credential.name) {
      return;
    }
    setFormError(null);
    const errs = validateCredentialInput(target.credential.name, secret, target.upstream.auth, {
      requireName: false,
      requireSecret: true,
    });
    if (errs.secret) {
      setSecretError(errs.secret);
      return;
    }
    compromiseMutation.mutate({
      ref: target.credential.id,
      nextSecret: secret,
    });
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) handleClose();
      }}
    >
      <DialogContent
        data-testid="compromise-credential-dialog"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Replace compromised credential{" "}
            {target ? sanitizeUntrustedText(target.credential.name) : ""}?
          </DialogTitle>
          <DialogDescription>
            Revoke the leaked secret at your provider first, generate a replacement there, and
            paste the new provider key below.
          </DialogDescription>
        </DialogHeader>

        {target && (
          <form noValidate onSubmit={handleSubmit} className="mt-4 space-y-4">
            {formError && <Alert variant="danger">{formError}</Alert>}

            <Alert variant="warn" className="text-xs space-y-1">
              <p className="font-medium flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {dependentKeys.length === 0
                    ? "No non-revoked virtual keys currently use this credential."
                    : `This immediately rotates ${dependentKeys.length} virtual ${dependentKeys.length === 1 ? "key" : "keys"} with no grace period:`}
                </span>
              </p>
              {dependentKeys.length > 0 && (
                <p>
                  {dependentKeys
                    .map((k) => {
                      const label = sanitizeUntrustedText(k.name || k.id);
                      return k.status === "disabled" ? `${label} (disabled)` : label;
                    })
                    .join(", ")}
                </p>
              )}
            </Alert>

            <div className="space-y-1.5">
              <Label htmlFor="compromise-cred-secret">New provider secret</Label>
              <Input
                id="compromise-cred-secret"
                type="password"
                autoComplete="off"
                placeholder={
                  target.upstream.auth.style === "basic" && !target.upstream.auth.basic_username
                    ? "user:password"
                    : "Paste replacement provider key…"
                }
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  if (secretError) setSecretError(null);
                }}
              />
              {secretError && <p className="text-xs text-[var(--danger)]">{secretError}</p>}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="compromise-cred-confirm">
                Type <code>{sanitizeUntrustedText(target.credential.name)}</code> to confirm
              </Label>
              <Input
                id="compromise-cred-confirm"
                autoComplete="off"
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={handleClose}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="danger"
                disabled={
                  compromiseMutation.isPending ||
                  confirmName !== target.credential.name ||
                  secret.length === 0
                }
              >
                {compromiseMutation.isPending
                  ? "Replacing…"
                  : dependentKeys.length > 0
                    ? `Replace & rotate ${dependentKeys.length} ${dependentKeys.length === 1 ? "key" : "keys"}`
                    : "Replace credential"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
