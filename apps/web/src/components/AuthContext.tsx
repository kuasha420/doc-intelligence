"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { api } from "@/lib/api";
import {
  clearAuthStorage,
  DEMO_CREDENTIALS,
  getStoredUser,
  getToken,
  setStoredUser,
  setToken,
} from "@/lib/auth";
import type { UserProfile } from "@/lib/types";

interface AuthContextValue {
  user: UserProfile | null;
  token: string | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string) => Promise<void>;
  signInAsDemo: () => Promise<void>;
  signOut: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [token, setTokenState] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const existingToken = getToken();
    const cachedUser = getStoredUser();

    if (!existingToken) {
      setLoading(false);
      return;
    }

    setTokenState(existingToken);
    if (cachedUser) {
      setUser(cachedUser);
    }

    api
      .getMe()
      .then((profile) => {
        if (!active) return;
        setUser(profile);
        setStoredUser(profile);
      })
      .catch(() => {
        if (!active) return;
        clearAuthStorage();
        setTokenState(null);
        setUser(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    setToken(res.access_token);
    setStoredUser(res.user);
    setTokenState(res.access_token);
    setUser(res.user);
  }, []);

  const signUp = useCallback(async (email: string, password: string) => {
    const res = await api.register(email, password);
    setToken(res.access_token);
    setStoredUser(res.user);
    setTokenState(res.access_token);
    setUser(res.user);
  }, []);

  const signInAsDemo = useCallback(async () => {
    await signIn(DEMO_CREDENTIALS.email, DEMO_CREDENTIALS.password);
  }, [signIn]);

  const signOut = useCallback(() => {
    clearAuthStorage();
    setTokenState(null);
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({
      user,
      token,
      loading,
      signIn,
      signUp,
      signInAsDemo,
      signOut,
    }),
    [user, token, loading, signIn, signUp, signInAsDemo, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
