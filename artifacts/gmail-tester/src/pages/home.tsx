import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/context/auth-context";

import {
  useGetAuthStatus,
  useUploadCredentials,
  useStartAuth,
  useLogout,
  useGetTokenInfo,
  useTestConnection,

  getGetAuthStatusQueryKey,
  getStartAuthQueryKey,
  getGetTokenInfoQueryKey,
  getTestConnectionQueryKey,
} from "@workspace/api-client-react";
import { type LogEntry, LogPanel } from "@/components/log-panel";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import {
  Mail,
  ShieldCheck,
  PowerOff,
  ClipboardPaste,
  UploadCloud,
  Copy,
  ChevronDown,
  Settings2,
  Tag,
  FileText,
  Paperclip,
  Send,
  Plus,
  TerminalSquare,
  Zap,
  KeyRound,
  Eye,
  X,
  LogOut,
} from "lucide-react";

// Helper to extract logs from any API response or error
function extractLogs(result: any): LogEntry[] {
  if (!result) return [];
  if (Array.isArray(result.logs)) return result.logs;
  if (result.response?.data?.logs && Array.isArray(result.response.data.logs)) {
    return result.response.data.logs;
  }
  return [];
}

interface ComposeFormState {
  senderDisplayName: string;
  to: string;
  subject: string;
  body: string;
  pdfHtml: string;
}

function defaultCompose(): ComposeFormState {
  return { senderDisplayName: "", to: "", subject: "", body: "", pdfHtml: "" };
}

interface Workspace {
  id: number;
  name: string;
}

const TEMPLATE_TAGS = ["NAME", "INVOICE", "NUMBER", "EMAIL", "AMOUNT"];

function parseRecipients(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRecipientEntry(entry: string): { name?: string; email: string } {
  const m = entry.match(/^(.*?)<(.+)>$/);
  if (m) {
    const name = m[1].trim().replace(/^"|"$/g, "");
    return { name: name || undefined, email: m[2].trim() };
  }
  return { email: entry.trim() };
}

function capitalize(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}

function applyTags(text: string, vars: Record<string, string>): string {
  let out = text;
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`#${k}#`).join(v);
  }
  return out;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** e.g. 45586-KYLA-3568 — 5 digits, 4 random uppercase letters, 4 digits */
function randomInvoice(): string {
  const digits = (n: number) => String(randomInt(0, Math.pow(10, n) - 1)).padStart(n, "0");
  const letters = Array.from({ length: 4 }, () => LETTERS[randomInt(0, LETTERS.length - 1)]).join("");
  return `${digits(5)}-${letters}-${digits(4)}`;
}

/** Random number with a digit length between 12 and 15 (inclusive), e.g. 529458294727 */
function randomNumberTag(): string {
  const length = randomInt(12, 15);
  const first = String(randomInt(1, 9));
  const rest = Array.from({ length: length - 1 }, () => String(randomInt(0, 9))).join("");
  return first + rest;
}

/** Random amount between 200 and 899, with 2 decimal places e.g. 467.74 */
function randomAmount(): string {
  const whole = randomInt(200, 899);
  const cents = randomInt(0, 99);
  return `${whole}.${String(cents).padStart(2, "0")}`;
}



export function Home() {
  const { toast } = useToast();
  const { user: appUser, logout: appLogout } = useAuth();
  const [, navigateTo] = useLocation();

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isPolling, setIsPolling] = useState(false);
  const [authEmailByWorkspace, setAuthEmailByWorkspace] = useState<Record<number, string | null>>({});

  const appendLogs = useCallback((newLogs: LogEntry[]) => {
    if (newLogs.length > 0) {
      setLogs((prev) => [...newLogs, ...prev]);
    }
  }, []);

  // ---------------------------------------------------------------------
  // Workspaces (each holds its own compose form + per-recipient overrides)
  // ---------------------------------------------------------------------
  const [workspaces, setWorkspaces] = useState<Workspace[]>([{ id: 1, name: "Workspace 1" }]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState(1);
  const [composeByWorkspace, setComposeByWorkspace] = useState<Record<number, ComposeFormState>>({
    1: defaultCompose(),
  });
  const [perRecipientByWorkspace, setPerRecipientByWorkspace] = useState<Record<number, Record<string, string>>>({
    1: {},
  });
  const [bodyLinesByWorkspace, setBodyLinesByWorkspace] = useState<Record<number, string[] | null>>({ 1: null });

  const compose = composeByWorkspace[activeWorkspaceId] ?? defaultCompose();
  const perRecipientBody = perRecipientByWorkspace[activeWorkspaceId] ?? {};

  const updateCompose = (field: keyof ComposeFormState, value: string) => {
    setComposeByWorkspace((prev) => ({
      ...prev,
      [activeWorkspaceId]: { ...(prev[activeWorkspaceId] ?? defaultCompose()), [field]: value },
    }));
  };

  const nextWorkspaceIdRef = useRef(2);

  const addWorkspace = () => {
    if (workspaces.length >= 5) {
      toast({ title: "Maximum 5 workspaces allowed", variant: "destructive" });
      return;
    }
    const nextId = nextWorkspaceIdRef.current++;
    setWorkspaces((prev) => [...prev, { id: nextId, name: `Workspace ${nextId}` }]);
    setComposeByWorkspace((prev) => ({ ...prev, [nextId]: defaultCompose() }));
    setPerRecipientByWorkspace((prev) => ({ ...prev, [nextId]: {} }));
    setBodyLinesByWorkspace((prev) => ({ ...prev, [nextId]: null }));
    setAuthEmailByWorkspace((prev) => ({ ...prev, [nextId]: null }));
    setActiveWorkspaceId(nextId);
  };

  const closeWorkspace = (id: number) => {
    if (workspaces.length <= 1) {
      toast({ title: "Can't close the last workspace", variant: "destructive" });
      return;
    }
    const remaining = workspaces.filter((w) => w.id !== id);
    setWorkspaces(remaining);
    setComposeByWorkspace((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPerRecipientByWorkspace((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setBodyLinesByWorkspace((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAuthEmailByWorkspace((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (activeWorkspaceId === id) {
      setActiveWorkspaceId(remaining[remaining.length - 1].id);
    }
  };

  // ---------------------------------------------------------------------
  // Auth status
  // ---------------------------------------------------------------------
  const workspaceId = String(activeWorkspaceId);
  const authEmail = authEmailByWorkspace[activeWorkspaceId] ?? null;
  const setAuthEmail = (email: string | null) => {
    setAuthEmailByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: email }));
  };

  const { data: authStatus, refetch: refetchAuth } = useGetAuthStatus(
    { workspaceId },
    {
      query: {
        enabled: true,
        refetchInterval: isPolling ? 3000 : false,
        queryKey: getGetAuthStatusQueryKey({ workspaceId }),
      },
    },
  );

  useEffect(() => {
    if (isPolling && authStatus?.authenticated) {
      setIsPolling(false);
      toast({ title: "Authentication successful", variant: "default" });
    }
  }, [authStatus?.authenticated, isPolling, toast]);

  const isAuth = !!authStatus?.authenticated;
  const hasCreds = !!authStatus?.hasCredentials;

  // Fetch the authenticated email once signed in
  const { refetch: getTokenInfo, isFetching: isGettingToken } = useGetTokenInfo(
    { workspaceId },
    { query: { enabled: false, queryKey: getGetTokenInfoQueryKey({ workspaceId }) } },
  );

  useEffect(() => {
    if (isAuth && !authEmail) {
      getTokenInfo().then((res) => {
        if (res.data) {
          appendLogs(res.data.logs);
          setAuthEmail(res.data.email);
        }
      });
    }
    if (!isAuth) setAuthEmail(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuth, activeWorkspaceId]);

  // ---------------------------------------------------------------------
  // Credentials upload (drag & drop / click to browse)
  // ---------------------------------------------------------------------
  const [isDragOver, setIsDragOver] = useState(false);
  const credentialsFileInputRef = useRef<HTMLInputElement>(null);

  const uploadCreds = useUploadCredentials({
    mutation: {
      onSuccess: (data) => {
        appendLogs(data.logs);
        toast({ title: "Credentials Uploaded" });
        refetchAuth();
        setSetupOpen(false);
      },
      onError: (err: any) => {
        appendLogs(extractLogs(err));
        toast({
          title: "Upload Failed",
          variant: "destructive",
          description: err.response?.data?.error || "Unknown error",
        });
      },
    },
  });

  const readCredentialsFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result as string);
        uploadCreds.mutate({ data: { workspaceId, credentials: parsed } });
      } catch {
        toast({ title: "Invalid JSON file", variant: "destructive" });
        appendLogs([
          { level: "error", message: `Failed to parse ${file.name} as JSON.`, timestamp: new Date().toISOString() },
        ]);
      }
    };
    reader.readAsText(file);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) readCredentialsFile(file);
  };

  // ---------------------------------------------------------------------
  // Sign in / out
  // ---------------------------------------------------------------------
  const { refetch: startAuth, isFetching: isStartingAuth } = useStartAuth(
    { workspaceId },
    { query: { enabled: false, queryKey: getStartAuthQueryKey({ workspaceId }) } },
  );

  const handleSignIn = async () => {
    try {
      const res = await startAuth();
      if (res.data) {
        appendLogs(res.data.logs);
        if (res.data.authUrl) {
          window.open(res.data.authUrl, "_blank");
          setIsPolling(true);
          toast({ title: "Opened Auth URL in new tab" });
        }
      } else if (res.error) {
        appendLogs(extractLogs(res.error));
        toast({ title: "Failed to start auth", variant: "destructive" });
      }
    } catch (e: any) {
      appendLogs(extractLogs(e));
    }
  };

  const logout = useLogout({
    mutation: {
      onSuccess: (data) => {
        appendLogs(data.logs);
        toast({ title: "Logged out" });
        refetchAuth();
      },
      onError: (err: any) => {
        appendLogs(extractLogs(err));
        toast({ title: "Logout failed", variant: "destructive" });
      },
    },
  });

  // Diagnostics
  const { refetch: testConn, isFetching: isTesting } = useTestConnection(
    { workspaceId },
    { query: { enabled: false, queryKey: getTestConnectionQueryKey({ workspaceId }) } },
  );

  const handleTestConnection = async () => {
    try {
      const res = await testConn();
      if (res.data) {
        appendLogs(res.data.logs);
        toast(
          res.data.success
            ? { title: "Connection Successful" }
            : { title: "Connection Failed", description: res.data.message, variant: "destructive" },
        );
      } else if (res.error) {
        appendLogs(extractLogs(res.error));
        toast({ title: "Connection Error", variant: "destructive" });
      }
    } catch (e: any) {
      appendLogs(extractLogs(e));
    }
  };

  // ---------------------------------------------------------------------
  // Manual code exchange fallback
  // ---------------------------------------------------------------------
  const [manualUrl, setManualUrl] = useState("");
  const [isManualExchanging, setIsManualExchanging] = useState(false);

  const handleManualExchange = async () => {
    let code = manualUrl.trim();
    try {
      const parsed = new URL(code);
      const fromUrl = parsed.searchParams.get("code");
      if (fromUrl) code = fromUrl;
    } catch {
      const qs = code.startsWith("?") ? code.slice(1) : code;
      const params = new URLSearchParams(qs);
      const fromQs = params.get("code");
      if (fromQs) code = fromQs;
    }

    if (!code) {
      toast({ title: "No code found", description: "Paste the full redirect URL or the code= value.", variant: "destructive" });
      return;
    }

    setIsManualExchanging(true);
    appendLogs([
      { level: "info", message: `Manual exchange: submitting code ${code.slice(0, 20)}...`, timestamp: new Date().toISOString() },
    ]);

    try {
      const res = await fetch("/api/gmail/auth/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, workspaceId }),
      });
      const data = (await res.json()) as { success?: boolean; error?: string; logs?: LogEntry[] };
      if (data.logs) appendLogs(data.logs);
      if (data.success) {
        toast({ title: "Authentication successful!" });
        setManualUrl("");
        setIsPolling(false);
        refetchAuth();
      } else {
        toast({ title: "Exchange failed", description: data.error, variant: "destructive" });
      }
    } catch (e: any) {
      toast({ title: "Network error", description: e.message, variant: "destructive" });
    } finally {
      setIsManualExchanging(false);
    }
  };

  // ---------------------------------------------------------------------
  // Template tag insertion (tracks last-focused field)
  // ---------------------------------------------------------------------
  type FocusTarget = "senderDisplayName" | "subject" | "body";
  const lastFocusRef = useRef<FocusTarget>("body");
  const senderNameInputRef = useRef<HTMLInputElement>(null);
  const subjectInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);

  const insertTagAtCursor = (tag: string) => {
    const target = lastFocusRef.current;
    const tagText = `#${tag}#`;
    const el: HTMLInputElement | HTMLTextAreaElement | null =
      target === "senderDisplayName"
        ? senderNameInputRef.current
        : target === "subject"
          ? subjectInputRef.current
          : bodyTextareaRef.current;
    const current = compose[target];

    if (el && typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd ?? start;
      const next = current.slice(0, start) + tagText + current.slice(end);
      updateCompose(target, next);
      requestAnimationFrame(() => {
        el.focus();
        el.selectionStart = el.selectionEnd = start + tagText.length;
      });
    } else {
      updateCompose(target, current + tagText);
    }
  };

  // ---------------------------------------------------------------------
  // Import TXT — body, and per-recipient overrides
  // ---------------------------------------------------------------------
  const bodyFileInputRef = useRef<HTMLInputElement>(null);
  const perRecipientFileInputRef = useRef<HTMLInputElement>(null);

  const handleImportTxt = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = reader.result as string;
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);

      if (lines.length > 1) {
        setBodyLinesByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: lines }));
        updateCompose("body", lines[0]);
        appendLogs([
          {
            level: "info",
            message: `Loaded ${lines.length} body lines from ${file.name} — each recipient gets the next line, cycling back to line 1 after the last.`,
            timestamp: new Date().toISOString(),
          },
        ]);
      } else {
        setBodyLinesByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: null }));
        updateCompose("body", text);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const handleImportPerRecipientTxt = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    files.forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const key = file.name.replace(/\.txt$/i, "").toLowerCase();
        setPerRecipientByWorkspace((prev) => ({
          ...prev,
          [activeWorkspaceId]: { ...(prev[activeWorkspaceId] ?? {}), [key]: reader.result as string },
        }));
        appendLogs([
          { level: "info", message: `Loaded custom body for "${key}" from ${file.name}`, timestamp: new Date().toISOString() },
        ]);
      };
      reader.readAsText(file);
    });
    e.target.value = "";
  };

  // ---------------------------------------------------------------------
  // Campaign — two-stage: prepare all PDFs, then send all emails
  // ---------------------------------------------------------------------
  type CampaignStage = "idle" | "preparing" | "sending" | "done";
  const [campaignStage, setCampaignStage] = useState<CampaignStage>("idle");
  const [prepProgress, setPrepProgress] = useState<{ done: number; failed: number; total: number } | null>(null);
  const [sendProgress, setSendProgress] = useState<{ done: number; failed: number; total: number } | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const recipients = parseRecipients(compose.to);

  // Clean up SSE on unmount
  useEffect(() => () => { eventSourceRef.current?.close(); }, []);

  const handleStartCampaign = async () => {
    if (!authEmail) {
      toast({ title: "Sign in first", variant: "destructive" });
      return;
    }
    if (recipients.length === 0) {
      toast({ title: "Enter at least one recipient", variant: "destructive" });
      return;
    }

    const parsedRecipients = recipients.map((raw) => {
      const { name, email } = parseRecipientEntry(raw);
      return { email, name };
    });

    const bodyLines = bodyLinesByWorkspace[activeWorkspaceId] ?? null;

    setCampaignStage("preparing");
    setPrepProgress({ done: 0, failed: 0, total: recipients.length });
    setSendProgress({ done: 0, failed: 0, total: recipients.length });

    try {
      const appToken = localStorage.getItem("app_token");
      const res = await fetch("/api/gmail/campaign/start", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(appToken ? { Authorization: `Bearer ${appToken}` } : {}),
        },
        body: JSON.stringify({
          workspaceId,
          from: authEmail,
          senderDisplayName: compose.senderDisplayName || undefined,
          subject: compose.subject,
          body: compose.body,
          bodyLines: bodyLines ?? undefined,
          perRecipientBody: Object.keys(perRecipientBody).length > 0 ? perRecipientBody : undefined,
          pdfHtml: compose.pdfHtml || undefined,
          recipients: parsedRecipients,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as { error?: string }).error ?? `HTTP ${res.status}`);
      }

      const { campaignId } = (await res.json()) as { campaignId: string };

      // Close any stale SSE connection before opening a new one
      eventSourceRef.current?.close();

      const sseToken = localStorage.getItem("app_token") ?? "";
      const es = new EventSource(`/api/gmail/campaign/${campaignId}/stream?token=${encodeURIComponent(sseToken)}`);
      eventSourceRef.current = es;

      es.onmessage = (e) => {
        const event = JSON.parse(e.data as string) as Record<string, unknown>;
        switch (event.type) {
          case "state":
            setCampaignStage(event.stage as CampaignStage);
            setPrepProgress({ done: Number(event.prepDone), failed: Number(event.prepFailed), total: Number(event.total) });
            setSendProgress({ done: Number(event.sendDone), failed: Number(event.sendFailed), total: Number(event.total) });
            break;
          case "stage":
            setCampaignStage(event.stage as CampaignStage);
            break;
          case "prep_progress":
            setPrepProgress({ done: Number(event.done), failed: Number(event.failed), total: Number(event.total) });
            break;
          case "send_progress":
            setSendProgress({ done: Number(event.done), failed: Number(event.failed), total: Number(event.total) });
            break;
          case "log":
            appendLogs([{ level: event.level as LogEntry["level"], message: event.message as string, timestamp: event.timestamp as string }]);
            break;
          case "done": {
            setCampaignStage("done");
            es.close();
            const sd = Number(event.sendDone);
            const tot = Number(event.total);
            toast({
              title: `Campaign complete — ${sd} / ${tot} sent`,
              variant: sd === tot ? "default" : "destructive",
            });
            break;
          }
        }
      };

      es.onerror = () => {
        // SSE may briefly drop and reconnect; only flag if campaign isn't done
        setCampaignStage((s) => {
          if (s !== "done") {
            appendLogs([{ level: "warning", message: "Live connection interrupted — reconnecting…", timestamp: new Date().toISOString() }]);
          }
          return s;
        });
      };
    } catch (err) {
      const msg = (err as Error).message;
      appendLogs([{ level: "error", message: `Failed to start campaign: ${msg}`, timestamp: new Date().toISOString() }]);
      toast({ title: "Failed to start campaign", description: msg, variant: "destructive" });
      setCampaignStage("idle");
    }
  };

  // ---------------------------------------------------------------------
  // Collapsible section state
  // ---------------------------------------------------------------------
  const [setupOpen, setSetupOpen] = useState(!hasCreds);
  const [logsOpen, setLogsOpen] = useState(false);

  useEffect(() => {
    if (hasCreds) setSetupOpen(false);
  }, [hasCreds]);

  // ---------------------------------------------------------------------
  // PDF HTML preview (sample tag values so you can eyeball the render)
  // ---------------------------------------------------------------------
  const [pdfPreviewOpen, setPdfPreviewOpen] = useState(false);
  const [previewRecipientIndex, setPreviewRecipientIndex] = useState(0);

  useEffect(() => {
    if (pdfPreviewOpen) setPreviewRecipientIndex(0);
  }, [pdfPreviewOpen]);

  const previewRecipient = recipients[previewRecipientIndex];
  const isRealPreviewRecipient = Boolean(previewRecipient);

  const previewPdfVars = useMemo(() => {
    const parsed = previewRecipient ? parseRecipientEntry(previewRecipient) : null;
    const email = parsed?.email ?? "jane.doe@example.com";
    const name = parsed?.name ?? capitalize(email.split("@")[0] ?? "Jane");
    return {
      EMAIL: email,
      NAME: name,
      INVOICE: randomInvoice(),
      NUMBER: randomNumberTag(),
      AMOUNT: randomAmount(),
    };
    // Regenerate only when the dialog opens or the selected recipient changes, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfPreviewOpen, previewRecipientIndex, previewRecipient]);

  const pdfPreviewHtml = applyTags(compose.pdfHtml, previewPdfVars);

  const redirectUri = `${window.location.origin}/callback`;
  const handleCopyRedirect = () => {
    navigator.clipboard.writeText(redirectUri);
    toast({ title: "Copied to clipboard" });
  };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col font-sans">
      <header className="h-14 border-b border-border bg-card px-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-md bg-primary/15 flex items-center justify-center">
            <Mail className="w-4 h-4 text-primary" />
          </div>
          <div>
            <h1 className="font-semibold text-sm leading-none text-foreground">Gmail API Tester</h1>
            <p className="text-[11px] text-muted-foreground leading-none mt-1">devtool/sender</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isAuth && (
            <>
              <Button size="icon" variant="ghost" onClick={handleTestConnection} disabled={isTesting} title="Test connection" className="h-8 w-8">
                <Zap className="w-4 h-4" />
              </Button>
              <Button size="icon" variant="ghost" onClick={() => getTokenInfo()} disabled={isGettingToken} title="View token info" className="h-8 w-8">
                <KeyRound className="w-4 h-4" />
              </Button>
            </>
          )}
          <Badge
            variant="outline"
            className={
              isAuth
                ? "border-green-500/30 text-green-400 bg-green-500/10"
                : "border-border text-muted-foreground bg-muted/30"
            }
          >
            {isAuth ? `Signed in${authEmail ? ` as ${authEmail}` : ""}` : "Not signed in"}
          </Badge>
          <Button size="sm" onClick={handleSignIn} disabled={!hasCreds || isAuth || isStartingAuth || isPolling}>
            <ShieldCheck className="w-3.5 h-3.5 mr-1.5" />
            {isPolling ? "Waiting for Auth..." : "Sign In with Google"}
          </Button>
          {isAuth && (
            <Button size="icon" variant="ghost" onClick={() => logout.mutate({ params: { workspaceId } })} disabled={logout.isPending} title="Sign out from Google" className="h-8 w-8">
              <PowerOff className="w-4 h-4" />
            </Button>
          )}
          {appUser?.role === "admin" && (
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={() => navigateTo("/admin")}>
              Admin
            </Button>
          )}
          <Button size="icon" variant="ghost" className="h-8 w-8 text-muted-foreground hover:text-foreground" title="Sign out of app" onClick={() => { appLogout(); navigateTo("/login"); }}>
            <LogOut className="w-4 h-4" />
          </Button>
        </div>
      </header>

      <div className="border-b border-border bg-card/60 px-4 flex items-center gap-1 h-9 shrink-0 overflow-x-auto">
        {workspaces.map((w) => (
          <div
            key={w.id}
            className={`group flex items-center gap-1 pl-3 pr-1.5 h-7 text-xs rounded-t-md border-b-2 transition-colors ${
              w.id === activeWorkspaceId
                ? "border-primary text-foreground bg-background"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <button onClick={() => setActiveWorkspaceId(w.id)} className="whitespace-nowrap">
              {w.name}
            </button>
            {workspaces.length > 1 && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  closeWorkspace(w.id);
                }}
                title={`Close ${w.name}`}
                className="rounded-sm p-0.5 text-muted-foreground/60 opacity-0 group-hover:opacity-100 hover:text-foreground hover:bg-muted transition-opacity"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        ))}
        {workspaces.length < 5 && (
          <button onClick={addWorkspace} className="px-2 h-7 text-xs text-muted-foreground hover:text-foreground flex items-center gap-1">
            <Plus className="w-3 h-3" /> Add Tab
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto p-4 space-y-4">
          <Collapsible open={setupOpen} onOpenChange={setSetupOpen}>
            <div className="rounded-lg border border-border bg-card">
              <CollapsibleTrigger asChild>
                <button className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-foreground">
                  <span className="flex items-center gap-2">
                    <Settings2 className="w-4 h-4 text-muted-foreground" /> Setup Guide &amp; Credentials
                  </span>
                  <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform ${setupOpen ? "rotate-180" : ""}`} />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="px-4 pb-4 space-y-4 text-sm">
                <div>
                  <p className="font-medium text-foreground mb-1">1. Create OAuth Credentials</p>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    Go to the Google Cloud Console, create a project, configure the OAuth consent screen, then create OAuth 2.0
                    Client IDs for a Web Application.
                  </p>
                </div>

                <div>
                  <p className="font-medium text-foreground mb-1">2. Add Authorized Redirect URI</p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-muted/60 border border-border rounded px-2 py-1.5 overflow-x-auto whitespace-nowrap text-foreground/90">
                      {redirectUri}
                    </code>
                    <Button size="icon" variant="outline" onClick={handleCopyRedirect} className="shrink-0">
                      <Copy className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>

                <div>
                  <p className="font-medium text-foreground mb-1">3. Upload Credentials JSON</p>
                  <p className="text-muted-foreground text-xs mb-2">
                    Download the JSON file from Google Cloud Console and drop it below. The file is read once and stored
                    securely on the server — its contents are never displayed.
                  </p>
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragOver(true);
                    }}
                    onDragLeave={() => setIsDragOver(false)}
                    onDrop={handleDrop}
                    onClick={() => credentialsFileInputRef.current?.click()}
                    className={`rounded-lg border-2 border-dashed flex flex-col items-center justify-center py-8 cursor-pointer transition-colors ${
                      isDragOver ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground/40"
                    }`}
                  >
                    <UploadCloud className="w-6 h-6 text-muted-foreground mb-2" />
                    <p className="text-sm text-foreground">Drop credentials.json here</p>
                    <p className="text-xs text-muted-foreground mt-1">or click to browse</p>
                    <input
                      ref={credentialsFileInputRef}
                      type="file"
                      accept="application/json"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) readCredentialsFile(f);
                        e.target.value = "";
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between mt-2">
                    <Badge variant={hasCreds ? "default" : "secondary"} className="text-[11px]">
                      {hasCreds ? "Credentials loaded" : "No credentials loaded"}
                    </Badge>
                    {uploadCreds.isPending && <span className="text-xs text-muted-foreground">Uploading…</span>}
                  </div>
                </div>

                {!isAuth && hasCreds && (
                  <div className="pt-2 border-t border-border/60">
                    <p className="text-xs text-muted-foreground mb-2 flex items-center gap-1">
                      <ClipboardPaste className="w-3 h-3" />
                      <span>Redirect didn't reach this device? Paste the URL or code here:</span>
                    </p>
                    <div className="flex gap-2">
                      <Input
                        className="text-xs font-mono flex-1"
                        placeholder="https://…/callback?code=4/0A… or just the code"
                        value={manualUrl}
                        onChange={(e) => setManualUrl(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && handleManualExchange()}
                      />
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={handleManualExchange}
                        disabled={!manualUrl.trim() || isManualExchanging}
                      >
                        {isManualExchanging ? "Exchanging…" : "Submit"}
                      </Button>
                    </div>
                  </div>
                )}
              </CollapsibleContent>
            </div>
          </Collapsible>

          <div className="rounded-lg border border-border bg-card p-4 space-y-4">
            <h2 className="text-sm font-medium text-foreground flex items-center gap-2">
              <Mail className="w-4 h-4 text-muted-foreground" /> Compose &amp; Send
            </h2>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">From (Gmail account)</label>
              <Input readOnly value={authEmail ?? ""} placeholder={isAuth ? "Loading…" : "Sign in to see your address"} className="bg-muted/40 text-sm" />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">
                Sender Display Name <span className="text-muted-foreground/70 font-normal">(optional — tags like #NAME# work here too)</span>
              </label>
              <Input
                ref={senderNameInputRef}
                value={compose.senderDisplayName}
                onFocus={() => (lastFocusRef.current = "senderDisplayName")}
                onChange={(e) => updateCompose("senderDisplayName", e.target.value)}
                placeholder="e.g. Acme Support"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">To (recipients)</label>
              <Textarea
                value={compose.to}
                onChange={(e) => updateCompose("to", e.target.value)}
                placeholder={"email1@example.com\nemail2@example.com"}
                className="h-20 text-sm font-mono"
              />
              <p className="text-[11px] text-muted-foreground">Newline, comma, or semicolon separated.</p>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[11px] font-medium text-muted-foreground uppercase tracking-wide flex items-center gap-1">
                <Tag className="w-3 h-3" /> Template Tags:
              </span>
              {TEMPLATE_TAGS.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => insertTagAtCursor(tag)}
                  className="text-[11px] font-mono px-2 py-0.5 rounded border border-border bg-muted/50 text-foreground/80 hover:bg-muted transition-colors"
                >
                  #{tag}#
                </button>
              ))}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">Subject</label>
              <Input
                ref={subjectInputRef}
                value={compose.subject}
                onFocus={() => (lastFocusRef.current = "subject")}
                onChange={(e) => updateCompose("subject", e.target.value)}
                placeholder="Test Subject"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground">Body</label>
                <Button type="button" size="sm" variant="outline" onClick={() => bodyFileInputRef.current?.click()} className="h-7 text-xs">
                  <FileText className="w-3.5 h-3.5 mr-1.5" /> Import TXT
                </Button>
                <input ref={bodyFileInputRef} type="file" accept=".txt,text/plain" className="hidden" onChange={handleImportTxt} />
              </div>
              <Textarea
                ref={bodyTextareaRef}
                value={compose.body}
                onFocus={() => (lastFocusRef.current = "body")}
                onChange={(e) => updateCompose("body", e.target.value)}
                placeholder="Hello #NAME#,..."
                className="h-32 text-sm"
              />
              {bodyLinesByWorkspace[activeWorkspaceId] && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Badge variant="secondary" className="text-[11px]">
                      {bodyLinesByWorkspace[activeWorkspaceId]!.length} body lines loaded — sent 1 per recipient, cycling back to line 1
                    </Badge>
                    <button
                      type="button"
                      onClick={() => setBodyLinesByWorkspace((prev) => ({ ...prev, [activeWorkspaceId]: null }))}
                      className="text-[11px] text-muted-foreground underline hover:text-foreground"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">
                Or{" "}
                <button type="button" onClick={() => perRecipientFileInputRef.current?.click()} className="underline hover:text-foreground">
                  import a .txt file
                </button>{" "}
                to send a different body to each recipient (name the file after the recipient's email).
              </p>
              <input
                ref={perRecipientFileInputRef}
                type="file"
                accept=".txt,text/plain"
                multiple
                className="hidden"
                onChange={handleImportPerRecipientTxt}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                  <Paperclip className="w-3.5 h-3.5" /> PDF Attachment <span className="text-muted-foreground/70 font-normal">(optional)</span>
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setPdfPreviewOpen(true)}
                  disabled={!compose.pdfHtml.trim()}
                  className="h-7 text-xs"
                >
                  <Eye className="w-3.5 h-3.5 mr-1.5" /> Preview
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Paste HTML below. Tags like #NAME# are replaced per recipient before rendering. Attached as{" "}
                <span className="font-mono">document.pdf</span>.
              </p>
              <Textarea
                value={compose.pdfHtml}
                onChange={(e) => updateCompose("pdfHtml", e.target.value)}
                placeholder={"<!DOCTYPE html>\n<html>\n<body>\n  <h1>Hello!</h1>\n</body>\n</html>"}
                className="h-28 text-xs font-mono"
              />
            </div>

            {campaignStage !== "idle" && (
              <div className="rounded-md border border-border bg-muted/40 px-3 py-3 space-y-3">
                {/* Stage label */}
                <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                  {campaignStage === "preparing" && (
                    <><span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse shrink-0" />Preparing Attachments…</>
                  )}
                  {campaignStage === "sending" && (
                    <><span className="w-2 h-2 rounded-full bg-primary animate-pulse shrink-0" />Attachments Ready — Sending…</>
                  )}
                  {campaignStage === "done" && (
                    <><span className="w-2 h-2 rounded-full bg-green-500 shrink-0" />Completed</>
                  )}
                </div>

                {/* Attachment Preparation bar */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-foreground font-medium">Attachment Preparation</span>
                    <span className="tabular-nums text-muted-foreground">
                      Preparing {prepProgress?.done ?? 0} / {prepProgress?.total ?? 0}
                      {(prepProgress?.failed ?? 0) > 0 && ` · ${prepProgress!.failed} failed`}
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-border overflow-hidden flex">
                    {(prepProgress?.done ?? 0) > 0 && (
                      <div
                        className="h-full bg-blue-500 transition-all duration-300"
                        style={{ width: `${((prepProgress!.done) / prepProgress!.total) * 100}%` }}
                      />
                    )}
                    {(prepProgress?.failed ?? 0) > 0 && (
                      <div
                        className="h-full bg-destructive transition-all duration-300"
                        style={{ width: `${(prepProgress!.failed / prepProgress!.total) * 100}%` }}
                      />
                    )}
                  </div>
                </div>

                {/* Email Sending bar */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-muted-foreground font-medium">Email Sending</span>
                    <span className="tabular-nums text-muted-foreground">
                      Sent {sendProgress?.done ?? 0} / {sendProgress?.total ?? 0}
                      {(sendProgress?.failed ?? 0) > 0 && ` · ${sendProgress!.failed} failed`}
                    </span>
                  </div>
                  <div className="w-full h-1.5 rounded-full bg-border overflow-hidden flex">
                    {(sendProgress?.done ?? 0) > 0 && (
                      <div
                        className="h-full bg-green-500 transition-all duration-300"
                        style={{ width: `${(sendProgress!.done / sendProgress!.total) * 100}%` }}
                      />
                    )}
                    {(sendProgress?.failed ?? 0) > 0 && (
                      <div
                        className="h-full bg-destructive transition-all duration-300"
                        style={{ width: `${(sendProgress!.failed / sendProgress!.total) * 100}%` }}
                      />
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <p className="text-[11px] text-muted-foreground">
                {campaignStage === "preparing" && prepProgress
                  ? `Preparing attachment ${prepProgress.done + prepProgress.failed} of ${prepProgress.total}`
                  : campaignStage === "sending" && sendProgress
                  ? `Sending ${sendProgress.done + sendProgress.failed} of ${sendProgress.total}`
                  : recipients.length === 0
                  ? "Enter recipients above"
                  : `${recipients.length} recipient(s) ready`}
              </p>
              <Button
                onClick={handleStartCampaign}
                disabled={!isAuth || campaignStage === "preparing" || campaignStage === "sending" || recipients.length === 0}
              >
                <Send className="w-4 h-4 mr-2" />
                {campaignStage === "preparing" && prepProgress
                  ? `Preparing ${prepProgress.done + prepProgress.failed} / ${prepProgress.total}`
                  : campaignStage === "sending" && sendProgress
                  ? `Sending ${sendProgress.done + sendProgress.failed} / ${sendProgress.total}`
                  : "Start Sending"}
              </Button>
            </div>
          </div>

          <Collapsible open={logsOpen} onOpenChange={setLogsOpen}>
            <div className="rounded-lg border border-border bg-card">
              <CollapsibleTrigger asChild>
                <button className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-foreground">
                  <span className="flex items-center gap-2">
                    <TerminalSquare className="w-4 h-4 text-muted-foreground" /> System Logs
                  </span>
                  <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform ${logsOpen ? "rotate-180" : ""}`} />
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="px-4 pb-4">
                <div className="h-72">
                  <LogPanel logs={logs} />
                </div>
              </CollapsibleContent>
            </div>
          </Collapsible>
        </div>
      </div>

      <Dialog open={pdfPreviewOpen} onOpenChange={setPdfPreviewOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>PDF Attachment Preview</DialogTitle>
          </DialogHeader>
          {recipients.length > 0 ? (
            <div className="flex items-center gap-2 -mt-2">
              <label className="text-xs text-muted-foreground shrink-0">Previewing for:</label>
              <select
                value={previewRecipientIndex}
                onChange={(e) => setPreviewRecipientIndex(Number(e.target.value))}
                className="flex-1 h-8 text-xs rounded-md border border-border bg-background px-2"
              >
                {recipients.map((r, i) => (
                  <option key={`${r}-${i}`} value={i}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground -mt-2">
              No recipients entered yet — showing a sample preview. Add recipients above to preview their actual PDF.
            </p>
          )}
          <p className="text-[11px] text-muted-foreground">
            {isRealPreviewRecipient
              ? `Showing this recipient's actual NAME/EMAIL, with a fresh INVOICE/NUMBER/AMOUNT (regenerated per send).`
              : `Rendered with sample values (Name: Jane Doe). Actual NAME/EMAIL will come from each recipient.`}
          </p>
          <div className="rounded-md border border-border overflow-hidden bg-white">
            {compose.pdfHtml.trim() ? (
              <iframe
                title="PDF HTML preview"
                srcDoc={pdfPreviewHtml}
                sandbox=""
                className="w-full h-[60vh] bg-white"
              />
            ) : (
              <div className="h-40 flex items-center justify-center text-sm text-muted-foreground">
                No HTML to preview yet.
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
