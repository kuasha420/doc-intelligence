import path from "node:path";
import { expect, test } from "@playwright/test";

const DATASET_DIR = path.resolve(__dirname, "../../benchmarks/dataset");
const CLEAN_PDF = path.join(DATASET_DIR, "pdfs/clean_invoice_01.pdf");
const CLEAN_XLSX = path.join(DATASET_DIR, "spreadsheets/ledger_01.xlsx");
const CORRUPT_PDF = path.join(DATASET_DIR, "corrupted/corrupt_spoofed.pdf");

test.describe("DocIntel End-to-End Flow", () => {
  test("full operator workflow: login -> upload -> inspect/correct/approve -> reconcile -> search -> jobs", async ({
    page,
  }) => {
    // 1. Sign in via 1-click "Sign in as Demo Operator" -> Dashboard renders live KPIs & Model Routing Telemetry
    await page.goto("/login");
    await page.getByRole("button", { name: /Sign in as Demo Operator/i }).click();
    await page.waitForURL("**/");

    await expect(page.getByRole("heading", { name: "Mission Control" })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /Extraction Model Routing/i }),
    ).toBeVisible();
    await expect(page.getByText(/Total Documents/i)).toBeVisible();

    // 2. Navigate to /upload, upload a clean invoice PDF + Excel, then a corrupted .pdf
    await page.goto("/upload");
    await expect(
      page.getByRole("heading", { name: /Batch Upload/i }),
    ).toBeVisible();

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles([CLEAN_PDF, CLEAN_XLSX]);

    const startBtn = page.getByRole("button", { name: /Start Processing/i });
    await expect(startBtn).toBeEnabled();
    await startBtn.click();

    await expect(page.getByText("clean_invoice_01.pdf").first()).toBeVisible();
    await expect(page.getByText("ledger_01.xlsx").first()).toBeVisible();

    // Wait for completion/needs_review badges (SSE)
    await expect(
      page.locator("text=/completed|needs_review/i").first(),
    ).toBeVisible({ timeout: 45_000 });

    // Upload corrupted .pdf and verify graceful rejection / failed state
    await fileInput.setInputFiles([CORRUPT_PDF]);
    await expect(startBtn).toBeEnabled();
    await startBtn.click();
    await expect(
      page.getByRole("alert").filter({ hasText: /Magic bytes|Invalid file|corrupt/i }).first(),
    ).toBeVisible({ timeout: 15_000 });

    // Grab the document link for clean_invoice_01.pdf from the tracked upload list or dashboard
    const inspectLink = page
      .locator("a[href^='/documents/']")
      .filter({ hasText: /Inspect|View|clean_invoice_01/i })
      .first();

    let cleanDocHref: string | null = null;
    if ((await inspectLink.count()) > 0) {
      cleanDocHref = await inspectLink.getAttribute("href");
    }

    if (!cleanDocHref) {
      await page.goto("/");
      const rowLink = page
        .locator("tr", { hasText: "clean_invoice_01.pdf" })
        .locator("a[href^='/documents/']")
        .first();
      await expect(rowLink).toBeVisible({ timeout: 20_000 });
      cleanDocHref = await rowLink.getAttribute("href");
    }

    expect(cleanDocHref).toBeTruthy();

    // 3. Open /documents/[id] -> verify Split-Pane Inspector, triage card, Manual Correction & Approve
    await page.goto(cleanDocHref!);
    await expect(page.getByText("clean_invoice_01.pdf")).toBeVisible();
    await expect(
      page.getByText(/gemini-decision-1|Decision Triage|Triage/i).first(),
    ).toBeVisible();

    // Submit an inline Manual Correction (e.g. update customer/supplier or notes if present)
    const supplierInput = page
      .locator("form input")
      .filter({ hasNotText: "" })
      .first();
    await expect(supplierInput).toBeVisible();
    const saveBtn = page.getByRole("button", {
      name: /Save Correction & Re-validate/i,
    });
    await expect(saveBtn).toBeVisible();
    await saveBtn.click();
    await expect(
      page.getByText(/Correction History \(1\)|Correction saved/i).first(),
    ).toBeVisible({ timeout: 15_000 });

    const approveBtn = page.getByRole("button", {
      name: /Approve Record|Approved/i,
    });
    await expect(approveBtn).toBeVisible();
    if (await approveBtn.isEnabled()) {
      await approveBtn.click();
      await expect(
        page.getByRole("button", { name: "Approved" }),
      ).toBeVisible({ timeout: 15_000 });
    }

    // 4. Navigate to /reconciliation -> run PDF_VS_EXCEL reconciliation -> verify findings & Resolve
    await page.goto("/reconciliation");
    await expect(
      page.getByRole("heading", { name: /Cross-Verification Workbench/i }),
    ).toBeVisible();

    const modeSelect = page.locator("select").first();
    await modeSelect.selectOption("PDF_VS_EXCEL");

    const runBtn = page.getByRole("button", { name: /Run Cross-Verification/i });
    await expect(runBtn).toBeEnabled();
    await runBtn.click();

    // Wait for findings table or summary to render
    await expect(
      page.getByText(/matched|mismatch|missing/i).first(),
    ).toBeVisible({ timeout: 30_000 });

    const resolveBtn = page
      .getByRole("button", { name: /Resolve Finding/i })
      .first();
    if ((await resolveBtn.count()) > 0 && (await resolveBtn.isVisible())) {
      await resolveBtn.click();
      await expect(page.getByText(/Resolved/i).first()).toBeVisible({
        timeout: 15_000,
      });
    }

    // 5. Navigate to /search -> run Hybrid search -> verify uploaded invoice appears
    await page.goto("/search");
    await expect(
      page.getByRole("heading", { name: /Hybrid Search Explorer/i }),
    ).toBeVisible();
    const searchInput = page.getByPlaceholder(/Search invoice numbers/i);
    await searchInput.fill("INV-2026");
    await expect(page.getByText(/INV-2026/i).first()).toBeVisible({
      timeout: 20_000,
    });

    // 6. Navigate to /jobs -> verify job history & Reprocess button
    await page.goto("/jobs");
    await expect(
      page.getByRole("heading", { name: /Jobs & Reprocessing Console/i }),
    ).toBeVisible();
    const reprocessBtn = page
      .getByRole("button", { name: /Reprocess Full/i })
      .first();
    await expect(reprocessBtn).toBeVisible({ timeout: 15_000 });
  });
});
