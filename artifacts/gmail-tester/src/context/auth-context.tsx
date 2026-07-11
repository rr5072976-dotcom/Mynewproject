import { createContext, useContext, useState, useCallback, type ReactNode } from "react";

export interface AuthUser {
  id: number;
  username: string;
  role: "admin" | "user";
}

interface AuthState {
  token: string | null;
  user: AuthUser | null;
}

interface AuthContextValue extends AuthState {
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
  isAuthenticated: boolean;
}

function parseJwt(token: string): AuthUser | null {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]));
    return { id: payload.id, username: payload.username, role: payload.role };
  } catch {
    return null;
  }
}

function loadInitialState(): AuthState {
  const token = localStorage.getItem("app_token");
  if (!token) return { token: null, user: null };
  const user = parseJwt(token);
  if (!user) { localStorage.removeItem("app_token"); return { token: null, user: null }; }
  return { token, user };
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(loadInitialState);

  const login = useCallback(async (username: string, password: string) => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error ?? "Login failed");
    }
    const { token } = (await res.json()) as { token: string };
    const user = parseJwt(token);
    if (!user) throw new Error("Invalid server response");
    localStorage.setItem("app_token", token);
    setState({ token, user });
  }, []);

  const logout = useCallback(() => {
    localStorage.removeItem("app_token");
    setState({ token: null, user: null });
  }, []);

  return (
    <AuthContext.Provider value={{ ...state, login, logout, isAuthenticated: !!state.token }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
