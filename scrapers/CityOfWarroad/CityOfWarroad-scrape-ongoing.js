require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofwarroad');
const db = require("../../data/dw-config")
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const fs = require("fs").promises;
const path = require("path");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    waitForFileToStabilize,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Config ──────────────────────────────────────────────────────────────────

const BILLING_HISTORY_URL = "https://www.paymentservicenetwork.com/MyProfile/StatementHistory.aspx";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    __requiresStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 0,
    headless: false,
};

let loginDetails = {
    loginUrl: "https://www.paymentservicenetwork.com/Login.aspx",
    usernameSelector: "#ctl00_cphBody_rtbLoginID",
    passwordSelector: "#ctl00_cphBody_rtbPassword",
    loginButtonSelector: "#ctl00_cphBody_cmdLogin",
    // After successful login PSN redirects to /MyProfile/Payments.aspx;
    // the account name LI is reliably present in the top nav on all post-login pages.
    loginSuccessSelector: "#ctl00_liAccountName",
    // PSN error elements are always present on the login page (just empty),
    // so we cannot reliably detect bad-credentials with a selector.  A dummy
    // value means login failure surfaces as a navigation timeout instead.
    badCredentialsSelector: "#notarealselector",
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(1465, {dateThreshold: 30});

    for (const account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);

        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: loginDetails.online_access_username,
        };

        try {

            await browserHelper.getPage()
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            })
            await browserHelper.logIn(loginDetails);
            const page = browserHelper.page;

            // Navigate to billing history once per login session
            await page.goto(BILLING_HISTORY_URL, { waitUntil: "networkidle0", timeout: 90000 });
            await page.waitForSelector("table.rgMasterTable", { visible: true, timeout: 30000 });
            await randomSleepDuration(debug, 1, 3);

            await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

            for (const acctNum of account.acct_nums) {
                debug(`[${acctNum}]: Starting...`);
                try {
                    await selectAccount(page, acctNum);
                    await randomSleepDuration(debug, 1, 3);
                    await downloadLatestBill(page, acctNum);
                } catch (err) {
                    debug(`[${acctNum}]: Error:`, err.message);
                    await savePuppeteerError({ ...baseError }, err);
                }
            }
        } catch (err) {
            debug(`Error scraping account (${loginDetails.online_access_username}):`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Account Selector ─────────────────────────────────────────────────────────

/**
 * Selects the given account in the Telerik RadDropDownList at the top of the
 * Billing History page.  The dropdown items contain the account number as a
 * digit-only string, e.g. "(ID: 0200005100004)".  We match by stripping all
 * non-digit characters from the stored account number.
 *
 * Selecting an account fires an ASP.NET partial postback (UpdatePanel) that
 * reloads the billing-history grid for that account — we wait for the POST
 * response before continuing.
 */
async function selectAccount(page, acctNum) {
    // Strip dashes/non-digits: "02-00005100-00-4" → "0200005100004"
    const digits = acctNum.replace(/\D/g, "");

    // Check if this account is already showing (avoid a redundant postback)
    const currentSelected = await page.evaluate(() => {
        const selected = document.querySelector(
            "#ctl00_rddSelectedCustomer .rddlItemSelected"
        );
        return selected ? selected.innerText.trim() : "";
    });

    if (currentSelected.includes(digits)) {
        debug(`[${acctNum}]: Account already selected — skipping switch`);
        return;
    }

    debug(`[${acctNum}]: Selecting account in dropdown (digits: ${digits})...`);

    // Set up listener for the partial-postback response BEFORE opening dropdown
    const gridUpdatePromise = page.waitForResponse(
        (resp) =>
            resp.url().includes("StatementHistory.aspx") &&
            resp.request().method() === "POST",
        { timeout: 30000 }
    );

    // Telerik RadDropDownList moves its slide panel (#ctl00_rddSelectedCustomer_DropDown)
    // to the document body for z-index management — it is NOT a child of the container.
    //
    // IMPORTANT: after the View Statement AJAX postback the slide can be mid-animation:
    // style.display is already "block" but offsetHeight is momentarily 0 and the
    // .rddlItem elements may not be populated yet.  Checking only display/height causes
    // isAlreadyOpen to return false, the click then CLOSES the still-opening dropdown,
    // and waitForFunction times out.  We therefore use item count as the canonical
    // "truly open and ready" signal, and give a short settle pause first.
    await sleep(400); // let any in-progress Telerik animation complete

    const isAlreadyOpen = await page.evaluate(() => {
        const slide = document.querySelector("#ctl00_rddSelectedCustomer_DropDown");
        if (!slide) return false;
        return slide.offsetHeight > 0 && slide.querySelectorAll(".rddlItem").length > 0;
    });

    if (!isAlreadyOpen) {
        // Open the Telerik RadDropDownList
        await browserHelper.elementClickUsingEvaluate("#ctl00_rddSelectedCustomer");
        await page.waitForFunction(
            () => {
                const slide = document.querySelector("#ctl00_rddSelectedCustomer_DropDown");
                return (
                    slide &&
                    slide.offsetHeight > 0 &&
                    slide.querySelectorAll(".rddlItem").length > 0
                );
            },
            { timeout: 30000 }
        );
    }

    // Query items directly from the slide element (Telerik appends it to body)
    const found = await page.evaluate((digits) => {
        const slide = document.querySelector("#ctl00_rddSelectedCustomer_DropDown");
        if (!slide) return false;
        const items = slide.querySelectorAll(".rddlItem");
        const target = Array.from(items).find((li) =>
            li.textContent.includes(digits)
        );
        if (!target) return false;
        target.click();
        return true;
    }, digits);

    if (!found) {
        // Dismiss dropdown and throw
        await browserHelper.elementClickUsingEvaluate("#ctl00_rddSelectedCustomer");
        throw new Error(
            `Account ${acctNum} (digits: ${digits}) not found in dropdown`
        );
    }

    // Wait for the grid to finish updating via the partial postback
    await gridUpdatePromise;
    await randomSleepDuration(debug, 1, 2);
    debug(`[${acctNum}]: Account selected — grid updated`);
}

// ─── Bill Downloader ──────────────────────────────────────────────────────────

/**
 * Downloads the most recent bill for the currently-selected account.
 *
 * Flow:
 *  1. Read the Due Date from the first (most recent) row of the billing grid.
 *  2. Intercept window.open() to capture the PDF URL without spawning a popup.
 *  3. Click "View Statement" on the first row — triggers an ASP.NET postback
 *     that calls window.open(pdfUrl, "Test", "…").
 *  4. Navigate a fresh page (same browser context, so session cookies are
 *     shared) to the captured URL and intercept the response buffer.
 *  5. Save as  CityOfWarroad_{acctNum}_{YYYYMMDD}.pdf
 */
async function downloadLatestBill(page, acctNum) {
    // ── 1. Due date ────────────────────────────────────────────────────────────
    const dueDateText = await page
        .$eval(
            "table.rgMasterTable tbody tr:first-child td:first-child",
            (el) => el.innerText.trim()
        )
        .catch(() => null);

    if (!dueDateText) {
        debug(`[${acctNum}]: No due date in billing grid — skipping`);
        return;
    }

    // Parse "M/D/YYYY" → "YYYYMMDD"
    const dateParts = dueDateText.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!dateParts) {
        debug(`[${acctNum}]: Unexpected due date format "${dueDateText}" — skipping`);
        return;
    }
    const [, m, d, y] = dateParts;
    const formattedDate = `${y}${m.padStart(2, "0")}${d.padStart(2, "0")}`;
    debug(`[${acctNum}]: Most recent due date: ${dueDateText} → ${formattedDate}`);

    // ── 2. Intercept window.open ───────────────────────────────────────────────
    await page.evaluate(() => {
        window._psnPdfUrl = null;
        const orig = window.open;
        window.open = function (url, target, features) {
            window._psnPdfUrl = url;
            window.open = orig; // restore immediately
            // Return a minimal fake window object so caller code doesn't throw
            return { closed: false, focus: function () {}, close: function () {} };
        };
    });

    // ── 3. Click "View Statement" (first / most recent row) ───────────────────
    const viewStatementSelector =
        "table.rgMasterTable tbody tr:first-child a[id*='statementButton']";

    await browserHelper.elementClickUsingEvaluate(viewStatementSelector);

    // Wait for the postback to complete and window.open to have been called
    await page.waitForFunction(() => window._psnPdfUrl !== null, {
        timeout: 30000,
    });

    const pdfUrl = await page.evaluate(() => window._psnPdfUrl);
    debug(`[${acctNum}]: Captured PDF URL (path): ${new URL(pdfUrl).pathname}`);

    // ── 4. Download binary PDF ─────────────────────────────────────────────────
    // How the server works (confirmed via network inspection):
    //   a) GenerateReport.aspx fires an ASP.NET UpdatePanel postback that kicks
    //      off server-side PDF generation.
    //   b) The page JS polls GET /Downloads/{filenm}.pdf — 503 while generating,
    //      200 with the binary PDF once ready.
    //
    // Strategy: navigate to GenerateReport.aspx to trigger generation, then
    // poll /Downloads/{filenm}.pdf ourselves using same-origin fetch from within
    // pdfPage (it's on reports.paymentservicenetwork.com after goto).  We verify
    // the PDF magic bytes (%PDF) before accepting the buffer.
    const filenm = new URL(pdfUrl).searchParams.get("filenm");
    const downloadUrl =
        `https://reports.paymentservicenetwork.com/Downloads/${filenm}.pdf`;
    debug(`[${acctNum}]: Triggering generation, will poll: /Downloads/${filenm}.pdf`);

    const pdfPage = await page.browserContext().newPage();

    try {
        await pdfPage.goto(pdfUrl, { waitUntil: "load", timeout: 60000 });
    } catch (navErr) {
        debug(`[${acctNum}]: GenerateReport nav error:`, navErr.message);
        await pdfPage.close();
        throw navErr;
    }

    // Poll the download URL from within pdfPage (same-origin — no CORS).
    // Each tick: fetch the URL, check HTTP status, verify %PDF magic bytes.
    debug(`[${acctNum}]: Polling for PDF binary (up to 120s)...`);
    let pdfBuffer = null;
    for (let attempt = 1; attempt <= 60 && !pdfBuffer; attempt++) {
        await sleep(2000);
        const result = await pdfPage
            .evaluate(async (url) => {
                try {
                    const res = await fetch(url, { credentials: "include" });
                    if (res.status !== 200) return { status: res.status };
                    const ab = await res.arrayBuffer();
                    const bytes = new Uint8Array(ab);
                    // Reject if not a real PDF (%PDF magic = 0x25 0x50 0x44 0x46)
                    if (
                        bytes.length < 4 ||
                        bytes[0] !== 0x25 ||
                        bytes[1] !== 0x50 ||
                        bytes[2] !== 0x44 ||
                        bytes[3] !== 0x46
                    ) {
                        return {
                            status: res.status,
                            size: bytes.length,
                            notPdf: true,
                        };
                    }
                    const chunkSize = 8192;
                    let binary = "";
                    for (let i = 0; i < bytes.length; i += chunkSize)
                        binary += String.fromCharCode(
                            ...bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
                        );
                    return { status: 200, size: bytes.length, data: btoa(binary) };
                } catch (e) {
                    return { error: e.message };
                }
            }, downloadUrl)
            .catch((e) => ({ error: e.message }));

        if (result.data) {
            pdfBuffer = Buffer.from(result.data, "base64");
            debug(
                `[${acctNum}]: Binary PDF fetched — ${pdfBuffer.length} bytes` +
                ` (attempt ${attempt})`
            );
        } else {
            debug(
                `[${acctNum}]: Poll ${attempt}: ` +
                `status=${result.status ?? "?"} ` +
                `size=${result.size ?? "?"} ` +
                `notPdf=${result.notPdf ?? false} ` +
                `err=${result.error ?? "none"}`
            );
        }
    }

    await pdfPage.close();

    if (!pdfBuffer || pdfBuffer.length < 1000) {
        throw new Error(
            `Could not obtain PDF for ${acctNum} — buffer size: ${pdfBuffer?.length ?? 0} bytes`
        );
    }

    // ── 5. Save ────────────────────────────────────────────────────────────────
    const fileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, fileName);
    await fs.writeFile(filePath, pdfBuffer);
    debug(`[${acctNum}]: Saved ${fileName} (${pdfBuffer.length} bytes)`);
}

main();
