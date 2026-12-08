import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "./AuthContext";
import { LoginPanel } from "./LoginPanel";
import { api } from "@/lib/api";

describe("LoginPanel", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("renders 1-click Demo Operator sign-in button and authenticates on click", async () => {
    const loginSpy = vi.spyOn(api, "login").mockResolvedValue({
      access_token: "demo-token",
      user: { id: "u-demo", email: "demo@docintel.local", role: "operator" },
    });
    const onSuccess = vi.fn();

    render(
      <AuthProvider>
        <LoginPanel onSuccess={onSuccess} />
      </AuthProvider>,
    );

    const demoBtn = screen.getByRole("button", {
      name: /Sign in as Demo Operator/i,
    });
    fireEvent.click(demoBtn);

    await waitFor(() => {
      expect(loginSpy).toHaveBeenCalledWith("demo@docintel.local", "DemoPass123!");
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
  });
});
