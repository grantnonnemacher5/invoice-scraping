require("dotenv").config();
const debug = require('debug')('ep-scraper:villageofnorthbrook');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-03-29 ────────────────────────────
//
// Platform: BS&A Online (bsaonline.com) — Village of Northbrook utility billing
// Auth: No login required. Accounts are located by account number via public search.
//
// Search flow:
//   URL: https://bsaonline.com/SiteSearch/UtilityBillingRecordSearch
//   → Redirects to /SiteSearch/AdvancedRecordSearch?...&applicationType=UtilityBilling&uid=2464
//   1. Type account number into input[type="search"]  (masked: _-____-___-____-____-___)
//   2. Click button[type="Submit"] (search icon)
//   3. "1 results" row appears; click "Go to Record" button
//   4. Navigates to /SiteSearch/PropertyDetails?uid=2464&RecordKey=...
//
// Bill download flow (on PropertyDetails page):
//   1. Find the "Download Original Bill" link:
//      <a onclick="DisplayUBReportImagePopup(accountID, 'locationID', 'accountNumber',
//                  'priorBill', 'priorBillPostingDate', 'priorBillHistoryId')">
//   2. POST-equivalent: GET /UB_SiteSearch/ViewUBBillImage?accountID=...&locationID=...
//      Response JSON: { success: true, reportGUIDArg: "guid", ... }
//   3. Poll GET /Reporting/GetReportStatus?reportGUID=... until statusData[0] === 2
//      (0=unknown/pending, 1=processing, 2=complete)
//   4. Fetch PNG: GET /Reporting/ReturnReportImage/?reportGUID=...&uid=2464
//      → image/png binary
//   5. Wrap PNG in a headless HTML page → page.pdf() → save as PDF
//
// File naming: VillageOfNorthbrook_{accountNumber}_{YYYYMMDD}.pdf
//   Date parsed from priorBillPostingDate: "12/29/2025 12:00:00 AM" → "20251229"
//
// utility_company_id: 501  (from VillageOfNorthbrook_account_data.csv)

const UTILITY_COMPANY_ID = 501;
// Visiting HOME_URL first is required to set the municipality session cookie (uid=2464).
// Without it, navigating directly to SEARCH_URL redirects to MunicipalDirectory and
// the site shows an "Invalid municipality selected" alert box.
const HOME_URL   = 'https://bsaonline.com/?uid=2464';
const SEARCH_URL = 'https://bsaonline.com/SiteSearch/UtilityBillingRecordSearch';
const BSA_UID = '2464';

// ─── Browser setup ─────────────────────────────────────────────────────────────
// Stealth mode: avoids webdriver/headless signals that BSA rate-limiting may check.
// __clickUsingEvaluate: all clicks go through element.click() in page context.
const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ──────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${uniqueAccounts.length} account(s) to process`);

    for (const account of uniqueAccounts) {
        const acctNum = account.online_access_username;
        debug(`\n\nSTART: ===== ${vendor} | ${acctNum} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });
            await scrapeAccount(browserHelper.page, acctNum);
        } catch (err) {
            debug(`[${acctNum}] Fatal error: ${err.message}`);
            debug(err.stack);
            await savePuppeteerError({ online_access_username: acctNum }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${acctNum} =====`);
        await randomSleepDuration(debug, 4, 10);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Scrape one account ────────────────────────────────────────────────────────
async function scrapeAccount(page, acctNum) {
    // Step 1: Seed the municipality session cookie by visiting the home page.
    // BSA Online uses a server-side session keyed to uid=2464. Navigating to
    // SEARCH_URL without this cookie causes a redirect to MunicipalDirectory
    // and an "Invalid municipality selected" alert. One home-page visit per
    // browser context is enough to set the cookie for all subsequent requests.
    await page.goto(HOME_URL, { waitUntil: 'networkidle2' });
    await randomSleepDuration(debug, 1, 2);

    // Step 2: Navigate to the Utility Billing Record Search.
    // Now that the uid cookie is set this redirects correctly to AdvancedRecordSearch.
    await page.goto(SEARCH_URL, { waitUntil: 'networkidle2' });
    await page.waitForSelector('input[type="search"]', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 3);

    // Step 3: Type account number into the masked input field.
    // Using page.type() so each keystroke fires input events the Angular/mask
    // handler expects — direct .value assignment is ignored by the input mask.
    await page.focus('input[type="search"]');
    await page.type('input[type="search"]', acctNum, { delay: 40 });
    await randomSleepDuration(debug, 0.5, 1.5);

    // Step 4: Click the search (submit) button via evaluate (project convention).
    await page.evaluate(() => {
        const btn = document.querySelector('button[type="Submit"]');
        if (btn) btn.click();
    });

    // Wait for results — the record-count container appears after the AJAX call.
    await page.waitForSelector('[class*="record-count"]', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Check result count
    const resultCount = await page.$eval('[class*="record-count"]', el => el.textContent.trim()).catch(() => '');
    debug(`[${acctNum}] Search results: "${resultCount}"`);
    if (resultCount.includes('0 result')) {
        debug(`[${acctNum}] No results found — skipping`);
        return;
    }

    // Step 5: Click "Go to Record" and wait for full page navigation.
    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 });
    await page.evaluate(() => {
        // Button text is "Go to Record for <ADDRESS>" — match by prefix.
        const btn = Array.from(document.querySelectorAll('button'))
            .find(b => b.textContent.trim().startsWith('Go to Record'));
        if (!btn) throw new Error('"Go to Record" button not found');
        btn.click();
    });
    await navPromise;
    debug(`[${acctNum}] On property details page: ${page.url()}`);

    // Wait for the "Download Original Bill" link to be rendered.
    // This link is inside the "Current Bill" accordion section.
    await page.waitForSelector('a[onclick*="DisplayUBReportImagePopup"]', { timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Step 6: Extract the onclick parameters from the "Download Original Bill" link.
    // onclick format:
    //   DisplayUBReportImagePopup(accountID, 'locationID', 'accountNumber',
    //                             'priorBill', 'priorBillPostingDate', 'priorBillHistoryId')
    const billParams = await page.evaluate(() => {
        const link = Array.from(document.querySelectorAll('a'))
            .find(a => a.textContent.trim() === 'Download Original Bill');
        if (!link) return null;
        const onclick = link.getAttribute('onclick') || '';
        const m = onclick.match(
            /DisplayUBReportImagePopup\(\s*(\d+)\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*,\s*'([^']*)'\s*\)/
        );
        if (!m) return null;
        return {
            accountID:            m[1],
            locationID:           m[2],
            accountNumber:        m[3],
            priorBill:            m[4],
            priorBillPostingDate: m[5],
            priorBillHistoryId:   m[6],
        };
    });

    if (!billParams) {
        debug(`[${acctNum}] "Download Original Bill" link not found or unparseable — skipping`);
        return;
    }
    debug(`[${acctNum}] Bill params: accountID=${billParams.accountID}, date="${billParams.priorBillPostingDate}", historyId=${billParams.priorBillHistoryId}`);

    // Step 7: Build target filename and skip if already downloaded.
    const billDate = parseBillDate(billParams.priorBillPostingDate);
    const safeAcctNum = acctNum.replace(/[^a-zA-Z0-9\-]/g, '_');
    const fileName = `${vendor}_${safeAcctNum}_${billDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, fileName);

    const alreadyExists = await fs.access(filePath).then(() => true).catch(() => false);
    if (alreadyExists) {
        debug(`[${acctNum}] Already downloaded: ${fileName} — skipping`);
        return;
    }

    // Step 8: Trigger server-side bill report generation via ViewUBBillImage.
    //   Returns: { success: true, reportGUIDArg: "guid", ... }
    const viewUrl = buildViewUrl(billParams);
    debug(`[${acctNum}] Calling ViewUBBillImage...`);

    const viewResponse = await page.evaluate(async (url) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`ViewUBBillImage HTTP ${res.status}`);
        return await res.json();
    }, viewUrl);

    if (!viewResponse.success || !viewResponse.reportGUIDArg) {
        debug(`[${acctNum}] ViewUBBillImage failed: ${JSON.stringify(viewResponse)}`);
        return;
    }
    const reportGUID = viewResponse.reportGUIDArg;
    debug(`[${acctNum}] reportGUID: ${reportGUID}`);

    // Step 9: Poll GetReportStatus until statusData[0] === 2 (complete).
    await waitForReportReady(page, reportGUID, acctNum);

    // Step 10: Fetch the bill as a PNG image using the session cookies.
    //   ReturnReportImage returns image/png binary.
    const pngBase64 = await page.evaluate(async (guid, uid) => {
        const res = await fetch(`/Reporting/ReturnReportImage/?reportGUID=${guid}&uid=${uid}`);
        if (!res.ok) throw new Error(`ReturnReportImage HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let binary = '';
        const chunk = 8192;
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
        }
        return btoa(binary);
    }, reportGUID, BSA_UID);

    if (!pngBase64 || pngBase64.length < 100) {
        debug(`[${acctNum}] PNG response too small — skipping`);
        return;
    }
    debug(`[${acctNum}] PNG received (base64 length: ${pngBase64.length})`);

    // Step 11: Render the PNG in a blank page and export to PDF via page.pdf().
    //   Using a new browser context page so we don't interrupt the main page session.
    const pdfBuffer = await renderPngAsPdf(page, pngBase64, acctNum);
    if (!pdfBuffer || pdfBuffer.length < 1000) {
        debug(`[${acctNum}] PDF too small (${pdfBuffer?.length} bytes) — skipping`);
        return;
    }

    await fs.writeFile(filePath, pdfBuffer);
    debug(`[${acctNum}] ✓ Saved: ${fileName} (${pdfBuffer.length} bytes)`);
}

// ─── Build ViewUBBillImage API URL ─────────────────────────────────────────────
function buildViewUrl(params) {
    const q = new URLSearchParams({
        accountID:            params.accountID,
        locationID:           params.locationID,
        accountNumber:        params.accountNumber,
        priorBill:            params.priorBill,
        priorBillPostingDate: params.priorBillPostingDate,
        priorBillHistoryId:   params.priorBillHistoryId,
    });
    return `https://bsaonline.com/UB_SiteSearch/ViewUBBillImage?${q.toString()}`;
}

// ─── Poll GetReportStatus until complete ────────────────────────────────────────
// statusData[0] codes observed: 2 = complete.
// We poll every 2 seconds for up to 60 seconds.
async function waitForReportReady(page, reportGUID, acctNum) {
    const maxAttempts = 30;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const status = await page.evaluate(async (guid) => {
            const res = await fetch(`/Reporting/GetReportStatus?reportGUID=${guid}`);
            return await res.json();
        }, reportGUID);

        const code = status && status.statusData && status.statusData[0];
        debug(`[${acctNum}] Report status (attempt ${attempt}/${maxAttempts}): ${JSON.stringify(status)}`);

        if (code === 2) {
            debug(`[${acctNum}] Report ready.`);
            return;
        }
        if (code === 3) {
            throw new Error(`Report generation failed (statusData[0]=3) for GUID ${reportGUID}`);
        }

        if (attempt < maxAttempts) {
            await sleep(2000);
        }
    }
    throw new Error(`Report never became ready after ${maxAttempts * 2}s for GUID ${reportGUID}`);
}

// ─── Render a PNG (base64) as a PDF using page.pdf() ───────────────────────────
// Opens a sibling page (same browser, new tab), sets content to the image,
// calls pdf(), then closes the tab. The main page session is unaffected.
async function renderPngAsPdf(mainPage, pngBase64, acctNum) {
    const browser = mainPage.browser();
    const pdfPage = await browser.newPage();
    try {
        // Full-bleed layout: image fills the page width at its natural aspect ratio.
        const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: #fff; }
  img { display: block; width: 100%; height: auto; }
</style>
</head>
<body>
  <img src="data:image/png;base64,${pngBase64}">
</body>
</html>`;

        await pdfPage.setContent(html, { waitUntil: 'networkidle0' });

        // Get the natural image dimensions so the PDF page matches the image aspect ratio.
        const dims = await pdfPage.evaluate(() => {
            const img = document.querySelector('img');
            return { w: img.naturalWidth, h: img.naturalHeight };
        });
        debug(`[${acctNum}] PNG dims: ${dims.w}x${dims.h}`);

        // Scale to Letter width (8.5 in = 816px at 96dpi) and compute PDF height.
        const scale = 816 / (dims.w || 816);
        const pdfHeightPx = Math.round((dims.h || 1056) * scale);

        const buffer = await pdfPage.pdf({
            printBackground: true,
            width:  '8.5in',
            height: `${pdfHeightPx}px`,
        });
        return buffer;
    } finally {
        await pdfPage.close();
    }
}

// ─── Parse bill posting date → "YYYYMMDD" ──────────────────────────────────────
// Input format from onclick: "12/29/2025 12:00:00 AM"
// Output: "20251229"
function parseBillDate(raw) {
    if (!raw) return 'unknown';
    // MM/DD/YYYY ... (ignore time portion)
    const m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) {
        return `${m[3]}${m[1].padStart(2, '0')}${m[2].padStart(2, '0')}`;
    }
    // Fallback: strip non-digits, take first 8
    return raw.replace(/\D/g, '').substring(0, 8) || 'unknown';
}

main();
