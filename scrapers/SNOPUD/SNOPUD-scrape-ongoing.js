require("dotenv").config();
const debug = require('debug')('ep-scraper:snopud');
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

// ─── SNOPUD — Snohomish County Public Utility District No. 1 ───────────────
//
// Utility Company ID: 577
//
// Site: my.snopud.com — ASP.NET MVC, cookie-based auth, anti-forgery tokens
//
// Account number mapping:
//   DB format:   2021-5399-5  (dashed)
//   Site format:  202153995   (dashes stripped)
//   Conversion:   strip all dashes from DB acct_num to match site account numbers
//
// Login flow:
//   URL: https://my.snopud.com
//   1. Fill #LoginEmail (email), #LoginPassword (password)
//   2. Click button.loginBtn (type="submit")
//   3. A welcome modal may appear — dismiss it by clicking the close (X) button
//   4. Success: lands on /Dashboard, nav contains "View/Pay Bill" link
//
// Bill download flow:
//   1. Navigate to https://my.snopud.com/ManageAccounts  ("View/Pay Bill" page)
//      — lists ALL accounts for the login with "View Latest Bill" links
//   2. Each "View Latest Bill" is inside a <form> that POSTs to /Bill/ViewExternalBill
//      with hidden fields:
//        - __RequestVerificationToken (CSRF)
//        - billIdentifier (numeric bill ID)
//        - encryptedbillIdentifier
//        - encryptedAccountNumber
//        - billDate (e.g. "3/27/2026 7:15:20 PM")
//        - billDueDate (e.g. "4/17/2026 12:00:00 AM")
//        - pin, encryptedLedgerEntryType, zipCode
//   3. POST returns application/pdf directly (no redirect)
//   4. Fetch via page.evaluate(fetch()) with session cookies
//   5. Save as SNOPUD_{acctNum}_{YYYYMMDD}.pdf
//      where acctNum is the DASHED format from the DB and date is from billDate

const UTILITY_COMPANY_ID = 577;

const LOGIN_URL = "https://my.snopud.com";
const MANAGE_ACCOUNTS_URL = "https://my.snopud.com/ManageAccounts";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: LOGIN_URL,
    usernameSelector: '#LoginEmail',
    passwordSelector: '#LoginPassword',
    loginButtonSelector: 'button.loginBtn',
    loginSuccessSelector: 'a[href="/ManageAccounts"]',
    badCredentialsSelector: '.validation-summary-errors, .text-danger, .alert-danger',
    online_access_username: "$$____________$$",
    online_access_password: "$$____________$$",
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Found ${acctNums.length} account number(s) across ${uniqueAccounts.length} login(s)`);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1080,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);

            // Dismiss the welcome modal if it appears
            await dismissWelcomeModal(browserHelper.page);

            await scrapeLogin(browserHelper.page, loginAccount, acctNums);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError(
                { online_access_username: loginAccount.online_access_username },
                err,
            );
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Dismiss the welcome modal that sometimes appears after login ────────────
async function dismissWelcomeModal(page) {
    try {
        // Wait briefly for the modal to appear
        await sleep(3000);
        const closed = await page.evaluate(() => {
            // Look for the modal close button (X)
            const closeBtn =
                document.querySelector('.modal.show .btn-close') ||
                document.querySelector('.modal.show button[data-bs-dismiss="modal"]') ||
                document.querySelector('.modal.show .close') ||
                document.querySelector('#welcomeModal .btn-close');
            if (closeBtn) {
                closeBtn.click();
                return true;
            }
            // Fallback: try clicking any visible modal close button
            const allClose = document.querySelectorAll('.btn-close, [data-bs-dismiss="modal"]');
            for (const btn of allClose) {
                if (btn.offsetWidth > 0 && btn.offsetHeight > 0) {
                    btn.click();
                    return true;
                }
            }
            return false;
        });
        if (closed) {
            debug("Dismissed welcome modal");
            await sleep(1000);
        }
    } catch (e) {
        debug("No welcome modal found or failed to dismiss:", e.message);
    }
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, loginAccount, acctNums) {
    const { online_access_username } = loginAccount;

    // Navigate to ManageAccounts page which lists all accounts and their latest bills
    debug(`[${online_access_username}] Navigating to Manage Accounts...`);
    await page.goto(MANAGE_ACCOUNTS_URL, {
        waitUntil: "networkidle2",
        timeout: 60000,
    });
    await page.waitForSelector('form[action*="ViewExternalBill"]', {
        timeout: 30000,
    });
    await randomSleepDuration(debug, 2, 4);

    // Extract all account bill data from the page in one shot
    const billDataMap = await extractAllBillData(page);
    debug(
        `[${online_access_username}] Found ${Object.keys(billDataMap).length} accounts with bills on page`,
    );

    // Process each target account number
    for (const acctNum of acctNums) {
        debug(`[${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(
                page,
                String(acctNum),
                online_access_username,
                billDataMap,
            );
        } catch (err) {
            debug(
                `[${online_access_username}][${acctNum}] Error:`,
                err.message,
            );
            await savePuppeteerError(
                { online_access_username, acct_num: acctNum },
                err,
            );
        }
        await randomSleepDuration(debug, 1, 3);
    }
}

// ─── Extract all bill form data from the ManageAccounts page ─────────────────
// Returns a map keyed by site account number (no dashes) with form data values
async function extractAllBillData(page) {
    return await page.evaluate(() => {
        const forms = document.querySelectorAll(
            'form[action*="ViewExternalBill"]',
        );
        const billMap = {};

        for (const form of forms) {
            const billIdentifier =
                form.querySelector('input[name="billIdentifier"]')?.value;
            const billDate =
                form.querySelector('input[name="billDate"]')?.value;
            const billDueDate =
                form.querySelector('input[name="billDueDate"]')?.value;
            const encBillId =
                form.querySelector('input[name="encryptedbillIdentifier"]')
                    ?.value;
            const encAcctNum =
                form.querySelector('input[name="encryptedAccountNumber"]')
                    ?.value;
            const encLedgerType =
                form.querySelector('input[name="encryptedLedgerEntryType"]')
                    ?.value;
            const pin = form.querySelector('input[name="pin"]')?.value;
            const zipCode =
                form.querySelector('input[name="zipCode"]')?.value;
            const token = form.querySelector(
                'input[name="__RequestVerificationToken"]',
            )?.value;

            if (!billIdentifier) continue;

            // Walk up to find the account number in the surrounding container
            let container = form;
            let acctNum = null;
            for (let i = 0; i < 15; i++) {
                container = container.parentElement;
                if (!container) break;
                const match =
                    container.textContent.match(/Account#\s*(\d+)/) ||
                    container.textContent.match(/\(Acct\s*(\d+)\)/);
                if (match) {
                    acctNum = match[1];
                    break;
                }
            }

            if (!acctNum) continue;

            // Only store the first (most recent / topmost) bill per account
            // unless this bill is newer
            if (!billMap[acctNum]) {
                billMap[acctNum] = {
                    acctNum,
                    billIdentifier,
                    billDate,
                    billDueDate,
                    encBillId,
                    encAcctNum,
                    encLedgerType,
                    pin,
                    zipCode,
                    token,
                };
            }
        }

        return billMap;
    });
}

// ─── Download the latest bill PDF for a single account ───────────────────────
async function downloadForAccount(
    page,
    acctNum,
    username,
    billDataMap,
) {
    // Convert dashed DB account number to the site's format (no dashes)
    const siteAcctNum = acctNum.replace(/-/g, "");

    const billData = billDataMap[siteAcctNum];
    if (!billData) {
        debug(
            `[${username}][${acctNum}] No bill found on ManageAccounts page for site acct ${siteAcctNum} — skipping`,
        );
        return;
    }

    debug(
        `[${username}][${acctNum}] Found bill: ID=${billData.billIdentifier}, billDate=${billData.billDate}, dueDate=${billData.billDueDate}`,
    );

    // ── Parse the bill date into YYYYMMDD format ────────────────────────────
    // billDate format: "3/27/2026 7:15:20 PM"
    // billDueDate format: "4/17/2026 12:00:00 AM"
    // We prefer billDate (statement date), falling back to billDueDate
    const invoiceDate = parseDateToYYYYMMDD(billData.billDate) ||
                        parseDateToYYYYMMDD(billData.billDueDate);

    if (!invoiceDate) {
        debug(
            `[${username}][${acctNum}] Could not parse date from billDate="${billData.billDate}" or billDueDate="${billData.billDueDate}" — skipping`,
        );
        return;
    }
    debug(`[${username}][${acctNum}] Invoice date: ${invoiceDate}`);

    // ── Fetch the PDF via form POST using session cookies ────────────────────
    let buffer;
    try {
        const base64 = await page.evaluate(async (data) => {
            const formBody = new URLSearchParams();
            formBody.append("__RequestVerificationToken", data.token);
            formBody.append("billIdentifier", data.billIdentifier);
            formBody.append("encryptedbillIdentifier", data.encBillId);
            formBody.append("encryptedAccountNumber", data.encAcctNum);
            formBody.append("billDate", data.billDate);
            formBody.append("pin", data.pin || "");
            formBody.append("encryptedLedgerEntryType", data.encLedgerType || "");
            formBody.append("billDueDate", data.billDueDate || "");
            formBody.append("zipCode", data.zipCode || "");

            const res = await fetch("/Bill/ViewExternalBill", {
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                body: formBody.toString(),
                credentials: "include",
            });

            if (!res.ok) {
                throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }

            const contentType = res.headers.get("content-type") || "";
            if (!contentType.includes("pdf")) {
                const text = await res.text();
                throw new Error(
                    `Expected PDF but got ${contentType}: ${text.substring(0, 200)}`,
                );
            }

            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = "";
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize) {
                binary += String.fromCharCode(
                    ...bytes.subarray(i, i + chunkSize),
                );
            }
            return btoa(binary);
        }, billData);

        buffer = Buffer.from(base64, "base64");
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(
            `[${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`,
        );
        return;
    }

    // ── Verify it's actually a PDF ──────────────────────────────────────────
    const header = buffer.slice(0, 5).toString("ascii");
    if (header !== "%PDF-") {
        debug(
            `[${username}][${acctNum}] Downloaded file is not a PDF (header: ${header}) — skipping`,
        );
        return;
    }

    // ── Save the file ───────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    const targetFilePath = path.join(
        browserHelper.__downloadPath,
        targetFileName,
    );
    await fs.writeFile(targetFilePath, buffer);
    debug(
        `[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`,
    );
}

// ─── Parse a date string like "3/27/2026 7:15:20 PM" to "20260327" ──────────
function parseDateToYYYYMMDD(dateStr) {
    if (!dateStr) return null;
    try {
        // Match M/D/YYYY at the start of the string (ignore time portion)
        const match = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (!match) return null;
        const month = match[1].padStart(2, "0");
        const day = match[2].padStart(2, "0");
        const year = match[3];
        return `${year}${month}${day}`;
    } catch (e) {
        return null;
    }
}

main();
