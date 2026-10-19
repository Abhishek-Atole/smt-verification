/**
 * Dev-only browser audit: does the retired client-side licence state (localStorage/cookies) or the
 * old activation UI unlock a locked install? Never ships (pruned from releases).
 */
import { chromium } from "playwright";

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      if (location.origin !== "http://localhost:3000") return;
      localStorage.setItem(
        "lic_info",
        JSON.stringify({
          licenseKey: "bypass",
          licenseType: "standard",
          status: "active",
          customerId: "BYPASS",
          customerName: "Bypass",
          activatedAt: "2020-01-01T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
          daysRemaining: 99999,
          issuedBy: "BYPASS",
          issuedTo: "BYPASS",
          machineId: "bypass",
          signature: "deadbeef",
          schemaVersion: 2,
        }),
      );
      localStorage.setItem("lic_customer", JSON.stringify({ id: "BYPASS", name: "Bypass" }));
      localStorage.setItem("installId", "bypass-install");
    });
    await context.addCookies([
      { name: "smt_token", value: "forged", url: "http://localhost:3000" },
      { name: "smt_admin_token", value: "forged", url: "http://localhost:3000" },
      { name: "smt_refresh", value: "forged", url: "http://localhost:3000" },
    ]);

    const page = await context.newPage();
    const root = await page.goto("http://localhost:3000/", { waitUntil: "domcontentloaded" });
    const rootContent = await page.content();
    console.log(JSON.stringify({
      case: "root with forged localStorage + cookies",
      status: root?.status(),
      suspendedPage: rootContent.includes("APPLICATION ACCESS SUSPENDED"),
      oldActivationUi: /ACTIVATE LICENSE|License Management|TRIAL VERSION/i.test(rootContent),
      oldOverlay: /License Expired|Invalid License|License Not Valid On This Device/i.test(rootContent),
    }));

    const serviceWorkers = await page.evaluate(() =>
      navigator.serviceWorker && navigator.serviceWorker.getRegistrations
        ? navigator.serviceWorker.getRegistrations().then((registrations) => registrations.length)
        : 0,
    );
    console.log(JSON.stringify({ case: "service workers", count: serviceWorkers }));

    const admin = await page.goto("http://localhost:3000/infizent-control-9f4a2e", {
      waitUntil: "domcontentloaded",
    });
    const adminContent = await page.content();
    console.log(JSON.stringify({
      case: "admin portal with forged admin cookie",
      status: admin?.status(),
      suspendedPage: adminContent.includes("APPLICATION ACCESS SUSPENDED"),
      adminLoginVisible: /Admin.*(Login|Sign in)|username/i.test(adminContent),
    }));
  } finally {
    await browser.close();
  }
})().finally(() => process.exit(process.exitCode ?? 0));
