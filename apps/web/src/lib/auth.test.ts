import { beforeEach, describe, expect, it } from "vitest";
import {
  clearAuthStorage,
  DEMO_CREDENTIALS,
  getStoredUser,
  getToken,
  setStoredUser,
  setToken,
} from "./auth";

describe("auth storage helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.cookie = "docintel_jwt=; path=/; max-age=0";
  });

  it("exposes seeded demo operator credentials", () => {
    expect(DEMO_CREDENTIALS.email).toBe("demo@docintel.local");
    expect(DEMO_CREDENTIALS.password).toBe("DemoPass123!");
  });

  it("persists and clears JWT token and user profile", () => {
    expect(getToken()).toBeNull();
    setToken("jwt-abc-123");
    expect(getToken()).toBe("jwt-abc-123");
    expect(document.cookie).toContain("docintel_jwt=jwt-abc-123");

    setStoredUser({ id: "u-1", email: "demo@docintel.local", role: "operator" });
    expect(getStoredUser()?.email).toBe("demo@docintel.local");

    clearAuthStorage();
    expect(getToken()).toBeNull();
    expect(getStoredUser()).toBeNull();
  });
});
