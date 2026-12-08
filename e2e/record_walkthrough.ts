import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE_URL = process.env.E2E_BASE_URL || "http://localhost:3000";
const DATASET_DIR = path.resolve(__dirname, "../benchmarks/dataset");
const CLEAN_PDF = path.join(DATASET_DIR, "pdfs/clean_invoice_01.pdf");
const CLEAN_XLSX = path.join(DATASET_DIR, "spreadsheets/ledger_01.xlsx");
const CORRUPT_PDF = path.join(DATASET_DIR, "corrupted/corrupt_spoofed.pdf");
const VIDEO_DIR = path.resolve(__dirname, "walkthrough-raw");

const startTime = Date.now();
function logStep(label: string) {
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[${elapsedSec}s] ${label}`);
}

async function pause(ms = 1600) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  fs.rmSync(VIDEO_DIR, { recursive: true, force: true });
  fs.mkdirSync(VIDEO_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: {
      dir: VIDEO_DIR,
      size: { width: 1280, height: 720 },
    },
  });

  const page = await context.newPage();
  page.setDefaultTimeout(30_000);

  try {
    // 1. Login -> 1-click Demo Operator sign-in
    logStep("1. Login -> 1-click Demo Operator sign-in");
    await page.goto(`${BASE_URL}/login`, { waitUntil: "networkidle" });
    await pause(1500);
    await page.getByRole("button", { name: /Sign in as Demo Operator/i }).click();
    await page.waitForURL("**/");

    // 2. Mission Control Dashboard (live KPIs + Model Routing Telemetry)
    logStep("2. Mission Control Dashboard (KPIs & Model Routing)");
    await page.getByRole("heading", { name: "Mission Control" }).waitFor();
    await page.getByRole("heading", { name: /Extraction Model Routing/i }).waitFor();
    await pause(2000);

    // 3. /upload -> batch upload (clean_invoice_01.pdf + ledger_01.xlsx + corrupt_spoofed.pdf)
    logStep("3. Batch Upload & Live SSE Progress");
    await page.goto(`${BASE_URL}/upload`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /Batch Upload/i }).waitFor();
    await pause(1200);

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles([CLEAN_PDF, CLEAN_XLSX]);
    await pause(1000);
    await page.getByRole("button", { name: /Start Processing/i }).click();

    await page.locator("text=/completed|needs_review/i").first().waitFor({ timeout: 45_000 });
    await pause(1600);

    // Upload corrupted PDF to demonstrate magic-byte rejection
    await fileInput.setInputFiles([CORRUPT_PDF]);
    await page.getByRole("button", { name: /Start Processing/i }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: /Magic bytes|Invalid file|corrupt/i })
      .first()
      .waitFor({ timeout: 15_000 });
    await pause(1800);

    // Locate clean_invoice_01.pdf document link
    let cleanDocHref: string | null = null;
    const inspectLink = page
      .locator("a[href^='/documents/']")
      .filter({ hasText: /Inspect|View|clean_invoice_01/i })
      .first();
    if ((await inspectLink.count()) > 0) {
      cleanDocHref = await inspectLink.getAttribute("href");
    }
    if (!cleanDocHref) {
      await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
      const rowLink = page
        .locator("tr", { hasText: "clean_invoice_01.pdf" })
        .locator("a[href^='/documents/']")
        .first();
      await rowLink.waitFor({ timeout: 20_000 });
      cleanDocHref = await rowLink.getAttribute("href");
    }
    if (!cleanDocHref) {
      throw new Error("Could not locate document link for clean_invoice_01.pdf");
    }

    // 4. /documents/[id] -> Split-Pane Inspector + Decision Triage + Manual Correction + Approve
    logStep("4. Document Split-Pane Inspector, Triage & Manual Correction");
    await page.goto(`${BASE_URL}${cleanDocHref}`, { waitUntil: "networkidle" });
    await page.getByText("clean_invoice_01.pdf").waitFor();
    await pause(1800);

    const saveBtn = page.getByRole("button", { name: /Save Correction & Re-validate/i });
    await saveBtn.scrollIntoViewIfNeeded();
    await pause(1000);
    await saveBtn.click();
    await page
      .getByText(/Correction History \(1\)|Correction saved/i)
      .first()
      .waitFor({ timeout: 15_000 });
    await pause(1500);

    const approveBtn = page.getByRole("button", { name: /Approve Record|Approved/i });
    await approveBtn.scrollIntoViewIfNeeded();
    if (await approveBtn.isEnabled()) {
      await approveBtn.click();
      await page.getByRole("button", { name: "Approved" }).waitFor({ timeout: 15_000 });
    }
    await pause(1600);

    // 5. /reconciliation -> PDF_VS_EXCEL run -> discrepancy matrix + Resolve Finding
    logStep("5. Cross-Verification Workbench (PDF vs Excel)");
    await page.goto(`${BASE_URL}/reconciliation`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /Cross-Verification Workbench/i }).waitFor();
    await page.locator("select").first().selectOption("PDF_VS_EXCEL");
    await pause(1200);
    await page.getByRole("button", { name: /Run Cross-Verification/i }).click();
    await page.getByText(/matched|mismatch|missing/i).first().waitFor({ timeout: 30_000 });
    await pause(1800);

    const resolveBtn = page.getByRole("button", { name: /Resolve Finding/i }).first();
    if ((await resolveBtn.count()) > 0 && (await resolveBtn.isVisible())) {
      await resolveBtn.click();
      await page.getByText(/Resolved/i).first().waitFor({ timeout: 15_000 });
      await pause(1500);
    }

    // 6. /search -> Hybrid RRF search with score pills
    logStep("6. Hybrid RRF Search Explorer");
    await page.goto(`${BASE_URL}/search`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /Hybrid Search Explorer/i }).waitFor();
    const searchInput = page.getByPlaceholder(/Search invoice numbers/i);
    await searchInput.fill("INV-2026");
    await page.getByText(/INV-2026/i).first().waitFor({ timeout: 20_000 });
    await pause(2000);

    // 7. /jobs -> Jobs table & Reprocess action
    logStep("7. Jobs & Reprocessing Console");
    await page.goto(`${BASE_URL}/jobs`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /Jobs & Reprocessing Console/i }).waitFor();
    await page.getByRole("button", { name: /Reprocess Full/i }).first().waitFor({ timeout: 15_000 });
    await pause(1800);

    // 8. /evaluation -> Live system health & model/fallback chains
    logStep("8. Evaluation & System Telemetry");
    await page.goto(`${BASE_URL}/evaluation`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /Evaluation & System Telemetry/i }).waitFor();
    await pause(2000);

    logStep("Walkthrough recording complete");
  } finally {
    const video = page.video();
    await context.close();
    await browser.close();
    if (video) {
      const videoPath = await video.path();
      console.log(`VIDEO_PATH=${videoPath}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
