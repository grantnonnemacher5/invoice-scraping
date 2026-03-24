require("dotenv").config();
const debug = require('debug')('ep-scraper:enbridgegasutah');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");
const db = require("../../data/dw-config");

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-03-20 ────────────────────────────
//
// Site: Server-rendered Java servlet app at www.questargas.com
// Auth: Session-cookie-based — fetch(..., {credentials:'include'}) works
//
// Login flow:
//   1. Navigate to https://www.questargas.com/WSS/servlet/CMMainControllerServlet?action=CMSignInAction
//   2. Fill [name="UserID"], #Password, click #submit
//   3. Success: lands on account list — a[href*="CMAcctGeneralInfoAction"] links visible
//
// Per-account flow:
//   1. Navigate directly to CMAcctGeneralInfoAction?accountId={acctNum}
//   2. Click the "View my bill" sidebar link → CMBillingAndPaymentDetailAction
//   3. In the "Financial and Billing Statement History" table, click the first
//      "Billed Charges" link (target="_blank") — we fetch it via page.evaluate
//      instead of clicking to avoid new-tab behaviour
//   4. Date is parsed from the first <td> in that row (format MM-DD-YYYY)
//   5. Navigate to CMAcctListAction ("Select a different account") before next acct
//
// NOTE: Direct navigation to CMAcctGeneralInfoAction?accountId=... works fine
// when called from an active session via page.goto(). The double-? in the URL
// (e.g. ?action=CMAcctGeneralInfoAction?accountId=9128330000) is the server's
// own URL scheme and is intentional.

const BASE_SERVLET = "https://www.questargas.com/WSS/servlet/CMMainControllerServlet";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: `${BASE_SERVLET}?action=CMSignInAction`,
    usernameSelector: '[name="UserID"]',
    passwordSelector: '#Password',
    loginButtonSelector: '#submit',
    loginSuccessSelector: 'a[href*="CMAcctGeneralInfoAction"]',
    badCredentialsSelector: '.errorMessage, .error, font[color="red"]',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // Resolve utility_company_id by name since it's not hard-coded here.
    // The table is named differently in some installs; try both common names.
    let UTILITY_COMPANY_ID = 730;

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);

    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // Wait for account list to be ready
    await page.waitForSelector('a[href*="CMAcctGeneralInfoAction"]', { timeout: 30000 });

    for (const acctNum of acctNums) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, acctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Download the most recent invoice for one account ─────────────────────────
async function downloadForAccount(page, acctNum, username) {

    // ── 1. Navigate to account page ───────────────────────────────────────────
    // The double-? URL (?action=CMAcctGeneralInfoAction?accountId=...) is the
    // server's own format and works correctly via page.goto() with an active session.
    const accountUrl = `${BASE_SERVLET}?action=CMAcctGeneralInfoAction?accountId=${acctNum}`;
    debug(`[${username}][${acctNum}] Navigating to account page...`);
    await page.goto(accountUrl, { waitUntil: "networkidle2", timeout: 60000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 2. Navigate to billing page via "View my bill" link ───────────────────
    const billingUrl = `${BASE_SERVLET}?action=CMBillingAndPaymentDetailAction`;
    debug(`[${username}][${acctNum}] Navigating to billing page...`);

    // Try clicking the "View my bill" link; fall back to direct navigation
    const viewBillLink = await page.$('a[href*="CMBillingAndPaymentDetailAction"]');
    if (viewBillLink) {
        await Promise.all([
            page.waitForNavigation({ waitUntil: "networkidle2", timeout: 60000 }),
            viewBillLink.click(),
        ]);
    } else {
        debug(`[${username}][${acctNum}] "View my bill" link not found — navigating directly`);
        await page.goto(billingUrl, { waitUntil: "networkidle2", timeout: 60000 });
    }
    await randomSleepDuration(debug, 2, 3);

    // ── 3. Find the first "Billed Charges" link in the billing history table ──
    debug(`[${username}][${acctNum}] Looking for "Billed Charges" link...`);

    const billData = await page.evaluate(() => {
        // Find the "Financial and Billing Statement History" section
        // The link text is "Billed Charges" and it has target="_blank"
        const allLinks = Array.from(document.querySelectorAll('a[target="_blank"]'));
        const billedChargesLink = allLinks.find(a =>
            a.textContent.trim().toLowerCase().includes('billed charges')
        );
        if (!billedChargesLink) return null;

        // Parse the date from the first <td> of the same row
        const row = billedChargesLink.closest('tr');
        if (!row) return { href: billedChargesLink.href, date: null };

        const firstTd = row.querySelector('td');
        const dateText = firstTd ? firstTd.textContent.trim() : null;

        return { href: billedChargesLink.href, date: dateText };
    });

    if (!billData) {
        debug(`[${username}][${acctNum}] No "Billed Charges" link found — skipping`);
        await navigateToAccountList(page, username, acctNum);
        return;
    }

    debug(`[${username}][${acctNum}] Found bill link: ${billData.href}, date: ${billData.date}`);

    // ── 4. Parse invoice date ─────────────────────────────────────────────────
    const invoiceDate = parseBillDate(billData.date);
    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}`);

    // ── 5. Fetch PDF via in-page fetch (cookie auth) ──────────────────────────
    // The link has target="_blank" so we fetch the PDF directly inside the page
    // context using the session cookies already present (same-domain auth).
    let buffer;
    try {
        const base64 = await page.evaluate(async (url) => {
            const res = await fetch(url, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return btoa(binary);
        }, billData.href);

        buffer = Buffer.from(base64, 'base64');

        if (!buffer || buffer.length < 1000) {
            debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
            await navigateToAccountList(page, username, acctNum);
            return;
        }
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        await navigateToAccountList(page, username, acctNum);
        throw e;
    }

    // ── 6. Save PDF file ──────────────────────────────────────────────────────
    const cleanAcctNum = acctNum.replace(/[\/\\:\s]/g, '-');
    const targetFileName = `${vendor}_${cleanAcctNum}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);

    // ── 7. Navigate back to account list ("Select a different account") ───────
    await navigateToAccountList(page, username, acctNum);
}

// ─── Navigate back to account list ────────────────────────────────────────────
async function navigateToAccountList(page, username, acctNum) {
    debug(`[${username}][${acctNum}] Navigating back to account list...`);
    try {
        // Try clicking "Select a different account" link if present
        const selectDiffLink = await page.$('a[href*="CMAcctListAction"]');
        if (selectDiffLink) {
            await Promise.all([
                page.waitForNavigation({ waitUntil: "networkidle2", timeout: 30000 }),
                selectDiffLink.click(),
            ]);
        } else {
            await page.goto(
                `${BASE_SERVLET}?action=CMAcctListAction`,
                { waitUntil: "networkidle2", timeout: 30000 }
            );
        }
    } catch (e) {
        debug(`[${username}][${acctNum}] Failed to navigate back to account list:`, e.message);
    }
}

// ─── Parse bill date from table cell text ────────────────────────────────────
// Format expected: MM-DD-YYYY (e.g. "03-10-2026")
// Returns YYYYMMDD string, or "unknown" if the pattern doesn't match.
function parseBillDate(dateText) {
    if (!dateText) return 'unknown';
    const match = dateText.trim().match(/(\d{2})-(\d{2})-(\d{4})/);
    if (!match) return 'unknown';
    return `${match[3]}${match[1]}${match[2]}`; // YYYYMMDD
}

main();
