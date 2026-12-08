import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusBadge } from "./StatusBadge";

describe("StatusBadge", () => {
  it("renders human-readable label for known status", () => {
    render(<StatusBadge value="needs_review" />);
    expect(screen.getByText("Needs Review")).toBeInTheDocument();
  });

  it("supports custom label and explicit tone", () => {
    render(
      <StatusBadge value="custom" tone="teal" label="0 output tokens" />,
    );
    const badge = screen.getByText("0 output tokens");
    expect(badge).toBeInTheDocument();
    expect(badge.className).toContain("bg-cyan-50");
  });
});
