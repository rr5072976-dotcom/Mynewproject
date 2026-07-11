import { useState, useEffect, type FormEvent } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/context/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Mail,
  LogOut,
  Plus,
  Pencil,
  Trash2,
  KeyRound,
  Power,
  ExternalLink,
  Loader2,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";

interface UserRow {
  id: number;
  username: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  createdAt: string;
}

function authHeaders(token: string) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

export function AdminDashboard() {
  const { user, token, logout } = useAuth();
  const [, navigate] = useLocation();
  const { toast } = useToast();

  // Redirect non-admins
  if (user && user.role !== "admin") { navigate("/"); return null; }
  if (!user) { navigate("/login"); return null; }

  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(true);

  // ── Dialogs ──
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<UserRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UserRow | null>(null);
  const [resetTarget, setResetTarget] = useState<UserRow | null>(null);

  // ── Form state ──
  const [formUsername, setFormUsername] = useState("");
  const [formPassword, setFormPassword] = useState("");
  const [formRole, setFormRole] = useState<"admin" | "user">("user");
  const [formError, setFormError] = useState<string | null>(null);
  const [formLoading, setFormLoading] = useState(false);
  const [newPassword, setNewPassword] = useState("");

  const fetchUsers = async () => {
    try {
      const res = await fetch("/api/auth/users", { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error("Failed to fetch users");
      setUsers(await res.json() as UserRow[]);
    } catch (err) {
      toast({ title: "Failed to load users", description: (err as Error).message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void fetchUsers(); }, []);

  // ── Create user ──
  const openCreate = () => {
    setFormUsername(""); setFormPassword(""); setFormRole("user"); setFormError(null);
    setCreateOpen(true);
  };
  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null); setFormLoading(true);
    try {
      const res = await fetch("/api/auth/users", {
        method: "POST",
        headers: authHeaders(token!),
        body: JSON.stringify({ username: formUsername.trim(), password: formPassword, role: formRole }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to create user");
      toast({ title: `User "${formUsername}" created` });
      setCreateOpen(false);
      void fetchUsers();
    } catch (err) { setFormError((err as Error).message); }
    finally { setFormLoading(false); }
  };

  // ── Edit user ──
  const openEdit = (u: UserRow) => {
    setEditTarget(u); setFormUsername(u.username); setFormRole(u.role); setFormError(null);
  };
  const handleEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    setFormError(null); setFormLoading(true);
    try {
      const res = await fetch(`/api/auth/users/${editTarget.id}`, {
        method: "PUT",
        headers: authHeaders(token!),
        body: JSON.stringify({ username: formUsername.trim(), role: formRole }),
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Failed to update user");
      toast({ title: "User updated" });
      setEditTarget(null);
      void fetchUsers();
    } catch (err) { setFormError((err as Error).message); }
    finally { setFormLoading(false); }
  };

  // ── Delete user ──
  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      const res = await fetch(`/api/auth/users/${deleteTarget.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) { const d = await res.json() as { error?: string }; throw new Error(d.error); }
      toast({ title: `User "${deleteTarget.username}" deleted` });
      setDeleteTarget(null);
      void fetchUsers();
    } catch (err) { toast({ title: "Delete failed", description: (err as Error).message, variant: "destructive" }); }
  };

  // ── Reset password ──
  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setFormLoading(true);
    try {
      const res = await fetch(`/api/auth/users/${resetTarget.id}/password`, {
        method: "PUT",
        headers: authHeaders(token!),
        body: JSON.stringify({ password: newPassword }),
      });
      if (!res.ok) { const d = await res.json() as { error?: string }; throw new Error(d.error); }
      toast({ title: `Password reset for "${resetTarget.username}"` });
      setResetTarget(null); setNewPassword("");
    } catch (err) { toast({ title: "Reset failed", description: (err as Error).message, variant: "destructive" }); }
    finally { setFormLoading(false); }
  };

  // ── Toggle status ──
  const handleToggleStatus = async (u: UserRow) => {
    const next = u.status === "active" ? "disabled" : "active";
    try {
      const res = await fetch(`/api/auth/users/${u.id}/status`, {
        method: "PUT",
        headers: authHeaders(token!),
        body: JSON.stringify({ status: next }),
      });
      if (!res.ok) { const d = await res.json() as { error?: string }; throw new Error(d.error); }
      toast({ title: `${u.username} ${next === "active" ? "enabled" : "disabled"}` });
      void fetchUsers();
    } catch (err) { toast({ title: "Failed", description: (err as Error).message, variant: "destructive" }); }
  };

  const handleLogout = () => { logout(); navigate("/login"); };

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      {/* Header */}
      <header className="border-b border-border bg-card px-4 h-12 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2">
          <Mail className="w-4 h-4 text-primary" />
          <span className="font-semibold text-sm">Gmail Sender</span>
          <span className="text-muted-foreground text-xs mx-1">·</span>
          <span className="text-xs text-muted-foreground">Admin Dashboard</span>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" className="h-7 text-xs gap-1.5" onClick={() => navigate("/")}>
            <ExternalLink className="w-3 h-3" /> Open App
          </Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs gap-1.5 text-muted-foreground" onClick={handleLogout}>
            <LogOut className="w-3 h-3" /> Logout
          </Button>
        </div>
      </header>

      {/* Body */}
      <main className="flex-1 p-6 max-w-4xl mx-auto w-full">
        <div className="flex items-center justify-between mb-5">
          <div>
            <h2 className="text-base font-semibold">User Management</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Create and manage application user accounts</p>
          </div>
          <Button size="sm" className="h-8 text-xs gap-1.5" onClick={openCreate}>
            <Plus className="w-3.5 h-3.5" /> New User
          </Button>
        </div>

        {/* Users table */}
        <div className="rounded-lg border border-border overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-muted-foreground">Username</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-muted-foreground">Role</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-muted-foreground">Status</th>
                <th className="text-left px-4 py-2.5 text-xs font-medium text-muted-foreground">Created</th>
                <th className="text-right px-4 py-2.5 text-xs font-medium text-muted-foreground">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {loading ? (
                <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground text-xs">
                  <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                </td></tr>
              ) : users.length === 0 ? (
                <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground text-xs">No users yet</td></tr>
              ) : users.map((u) => (
                <tr key={u.id} className="hover:bg-muted/30 transition-colors">
                  <td className="px-4 py-2.5 font-medium text-foreground">{u.username}</td>
                  <td className="px-4 py-2.5">
                    <Badge variant={u.role === "admin" ? "default" : "secondary"} className="text-[11px] px-1.5 py-0">
                      {u.role}
                    </Badge>
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${u.status === "active" ? "text-green-500" : "text-muted-foreground"}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${u.status === "active" ? "bg-green-500" : "bg-muted-foreground"}`} />
                      {u.status}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">
                    {new Date(u.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center justify-end gap-1">
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => openEdit(u)}>
                        <Pencil className="w-3.5 h-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7" title="Reset password" onClick={() => { setResetTarget(u); setNewPassword(""); }}>
                        <KeyRound className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        size="icon" variant="ghost"
                        className={`h-7 w-7 ${u.status === "active" ? "text-muted-foreground hover:text-destructive" : "text-green-500"}`}
                        title={u.status === "active" ? "Disable" : "Enable"}
                        onClick={() => handleToggleStatus(u)}
                        disabled={u.id === user.id}
                      >
                        <Power className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        size="icon" variant="ghost"
                        className="h-7 w-7 hover:text-destructive"
                        title="Delete"
                        onClick={() => setDeleteTarget(u)}
                        disabled={u.id === user.id}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </main>

      {/* ── Create User Dialog ── */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Create User</DialogTitle></DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <Label>Username</Label>
              <Input value={formUsername} onChange={(e) => setFormUsername(e.target.value)} placeholder="e.g. john_doe" autoFocus />
            </div>
            <div className="space-y-1.5">
              <Label>Password</Label>
              <Input type="password" value={formPassword} onChange={(e) => setFormPassword(e.target.value)} placeholder="Set a password" />
            </div>
            <div className="space-y-1.5">
              <Label>Role</Label>
              <Select value={formRole} onValueChange={(v) => setFormRole(v as "admin" | "user")}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {formError && <p className="text-sm text-destructive">{formError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={formLoading || !formUsername.trim() || !formPassword}>
                {formLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Edit User Dialog ── */}
      <Dialog open={!!editTarget} onOpenChange={(o) => !o && setEditTarget(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Edit User</DialogTitle></DialogHeader>
          <form onSubmit={handleEdit} className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <Label>Username</Label>
              <Input value={formUsername} onChange={(e) => setFormUsername(e.target.value)} autoFocus />
            </div>
            <div className="space-y-1.5">
              <Label>Role</Label>
              <Select value={formRole} onValueChange={(v) => setFormRole(v as "admin" | "user")}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="user">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {formError && <p className="text-sm text-destructive">{formError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setEditTarget(null)}>Cancel</Button>
              <Button type="submit" disabled={formLoading || !formUsername.trim()}>
                {formLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Reset Password Dialog ── */}
      <Dialog open={!!resetTarget} onOpenChange={(o) => !o && setResetTarget(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Reset Password — {resetTarget?.username}</DialogTitle></DialogHeader>
          <form onSubmit={handleResetPassword} className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <Label>New Password</Label>
              <Input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="Enter new password" autoFocus />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>Cancel</Button>
              <Button type="submit" disabled={formLoading || !newPassword}>
                {formLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : "Reset"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Delete Confirm ── */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{deleteTarget?.username}"?</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive hover:bg-destructive/90" onClick={handleDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
