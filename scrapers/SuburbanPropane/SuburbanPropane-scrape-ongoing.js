require("dotenv").config();
const debug = require('debug')('ep-scraper:suburbanpropane');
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
    renameFile,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 1112  (SuburbanPropane_account_data.csv)
const UTILITY_COMPANY_ID = 1112;

// ─── Verified via Chrome inspection on 2026-03-30 ────────────────────────────
//
// Platform: Suburban Propane Customer Account Portal (ColdFusion / jQuery)
//   https://account.suburbanpropane.com
//
// Login flow:
//   URL: https://account.suburbanpropane.com/index
//   1. Fill #email_check  (email address or account number)
//   2. Fill #password_check
//   3. Click #cmdLogin  (input[type="submit"] value="Login")
//   4. POST to /login → redirect to /user-home on success
//   5. Success indicator: a[href="/logout"] visible in nav
//   6. Bad credentials: .alert-danger visible
//
// Statements page:
//   URL: https://account.suburbanpropane.com/statements
//   - Bootstrap-table renders documents server-side; paginated 25/page by default
//   - Total rows up to ~60+ per account
//   - Expand to 100/page via per-page dropdown (.page-list .dropdown-toggle → "100")
//   - Each row:  td[0]=Date (YYYY-MM-DD)  td[1]=Type  td[2]=Amount  a.btn=VIEW link
//   - Two link URL patterns (both same-origin → download attribute is honoured):
//       Delivery Document: /statements?document_id=<id>&cls=SmartconnectStatements
//       Statement:         ?mode=getdocument&document_id=<id>&cls=Contentcritical2Statements&use_acct=<acctNum>
//   - All VIEW links have target="_blank" and trigger a direct PDF download
//
// Download strategy:
//   - createAnchorAndTriggerAClick(fullUrl, targetFileName)
//   - Same-origin URLs honour the 'download' attribute, so the file lands in
//     __downloadPath with the name we specify.
//   - waitForFileToStabilize() confirms the file is fully written before rename.
//
// File naming: SuburbanPropane_{acctNum}_{YYYYMMDD}.pdf
//   If multiple documents share the same invoice date:
//     SuburbanPropane_{acctNum}_{YYYYMMDD}_1.pdf
//     SuburbanPropane_{acctNum}_{YYYYMMDD}_2.pdf  … etc.
//
// Per-login account structure:
//   Each username/password pair maps to exactly one account number in the portal
//   (confirmed by a static #tank-selector span — no switchable dropdown).
// ─────────────────────────────────────────────────────────────────────────────

const LOGIN_URL     = 'https://account.suburbanpropane.com/index';
const STATEMENTS_URL = 'https://account.suburbanpropane.com/statements';
const BASE_URL      = 'https://account.suburbanpropane.com';

// ─── Browser / login config ───────────────────────────────────────────────────

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl:              LOGIN_URL,
    usernameSelector:      '#email_check',
    passwordSelector:      '#password_check',
    loginButtonSelector:   '#cmdLogin',
    // a[href="/user-home"] is the Dashboard nav link — always visible in the
    // top navbar after login.  a[href="/logout"] looks correct but lives inside
    // a collapsed Bootstrap dropdown (.dropdown-menu) so it is never
    // offsetWidth > 0; waitForSelector({visible:true}) would time out on it.
    loginSuccessSelector:  'a[href="/user-home"]',
    badCredentialsSelector: '.alert-danger',
    // Filled per-account in main loop:
    online_access_username: '',
    online_access_password: '',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {dateThreshold: 7});
    debug(`${uniqueAccounts.length} unique login(s) to process`);

    for (const uniqueAccount of uniqueAccounts) {
        debug(`\n\nSTART: ===== ${vendor} | ${uniqueAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });
            await scrapeAccount(browserHelper.page, uniqueAccount);
        } catch (err) {
            debug(`[${uniqueAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: uniqueAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${uniqueAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Scrape one login / account ───────────────────────────────────────────────

async function scrapeAccount(page, uniqueAccount) {
    const {
        online_access_username,
        online_access_password,
        acct_num,
        latest_invoice_date,
    } = uniqueAccount;

    // Step 1 – Login
    loginDetails.online_access_username = online_access_username;
    loginDetails.online_access_password = online_access_password;

    await browserHelper.logIn(loginDetails);
    debug(`[${online_access_username}] Logged in successfully`);

    // Dismiss the "Password Warning" modal if it appears post-login.
    // The site shows this modal when it detects the password has appeared in
    // known data breaches.  It blocks interaction with the dashboard until
    // closed.  We wait a short window then click the × close button.
    await dismissPasswordWarning(page, online_access_username);

    await randomSleepDuration(debug, 1, 2);

    // Step 2 – Navigate to My Documents / Statements
    debug(`[${online_access_username}] Navigating to ${STATEMENTS_URL} ...`);
    await page.goto(STATEMENTS_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector('tbody tr', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    // Step 3 – Expand per-page dropdown to 100 so we capture all rows at once
    await setPageSizeTo100(page, online_access_username);

    // Step 4 – Parse table; keep only docs strictly newer than latest_invoice_date
    const latestDate = latest_invoice_date ? new Date(latest_invoice_date) : null;
    const newDocs    = await parseNewerDocuments(page, latestDate, online_access_username);

    debug(`[${online_access_username}] ${newDocs.length} new document(s) found newer than ${latest_invoice_date || 'none'}`);

    if (newDocs.length === 0) {
        debug(`[${online_access_username}] No new bills — ending process`);
        return;
    }

    // Step 5 – Build filenames (handle same-date collisions with _1, _2, ...)
    const filenames = buildFileNames(newDocs, acct_num);

    // Step 6 – Download each document sequentially
    for (let i = 0; i < newDocs.length; i++) {
        const doc            = newDocs[i];
        const targetFileName = filenames[i];

        debug(`[${online_access_username}] Downloading: ${targetFileName}  (${doc.type}, ${doc.date})`);

        try {
            await downloadDocument(page, doc.fullUrl, targetFileName, online_access_username);
            debug(`[${online_access_username}] Saved: ${targetFileName}`);
        } catch (err) {
            debug(`[${online_access_username}] Failed to download ${targetFileName}:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num }, err);
        }

        await randomSleepDuration(debug, 1, 3);
    }
}

// ─── Dismiss the post-login "Password Warning" modal ─────────────────────────
//
// The modal id is #password_warning (class="modal fade show").
// Its only close control is a Bootstrap × button:
//   <button class="close" data-dismiss="modal">
// We give the page up to 4 s for the modal to appear, then click the button
// via evaluate.  If the modal never shows (e.g. on accounts with a strong
// password) we return silently.

async function dismissPasswordWarning(page, username) {
    try {
        await page.waitForSelector('#password_warning.show', { visible: true, timeout: 4000 });
        await page.evaluate(() => {
            document.querySelector('#password_warning button.close')?.click();
        });
        // Wait for the modal to finish its fade-out transition
        await page.waitForSelector('#password_warning.show', { hidden: true, timeout: 5000 });
        debug(`[${username}] Password Warning modal dismissed`);
    } catch (_) {
        // Modal did not appear — nothing to do
        debug(`[${username}] No Password Warning modal detected`);
    }
}

// ─── Expand bootstrap-table per-page selector to 100 ─────────────────────────
//
// The .page-list area contains a Bootstrap dropdown button (shows current page
// size e.g. "25") and a menu with options: 10 | 25 | 50 | 100.
// We open the dropdown, then click the "100" item.

async function setPageSizeTo100(page, username) {
    try {
        // Open the dropdown
        await page.evaluate(() => {
            const toggle = document.querySelector('.page-list button.dropdown-toggle');
            if (toggle) toggle.click();
        });
        await sleep(600);

        // Click the "100" option
        const clicked = await page.evaluate(() => {
            const items = document.querySelectorAll('.page-list .dropdown-menu .dropdown-item');
            for (const item of items) {
                if (item.textContent.trim() === '100') {
                    item.click();
                    return true;
                }
            }
            return false;
        });

        if (clicked) {
            // Wait for the table to re-render with 100 rows
            await page.waitForSelector('tbody tr', { visible: true, timeout: 15000 });
            await sleep(800);
            debug(`[${username}] Per-page expanded to 100`);
        } else {
            debug(`[${username}] "100" per-page option not found — proceeding with current page size`);
        }
    } catch (err) {
        debug(`[${username}] setPageSizeTo100 error (non-fatal):`, err.message);
    }
}

// ─── Parse rows & filter to those strictly newer than latestDate ───────────────
//
// Returns array of { date, type, amount, fullUrl }
// date format from table: "YYYY-MM-DD"
// fullUrl built by resolving the raw href against BASE_URL + /statements

async function parseNewerDocuments(page, latestDate, username) {
    const allDocs = await page.evaluate((BASE_URL) => {
        const rows = document.querySelectorAll('tbody tr');
        const results = [];

        rows.forEach(row => {
            const cells   = row.querySelectorAll('td');
            const link    = row.querySelector('a.btn');
            if (!link || !cells[0]) return;

            const date   = cells[0].textContent.trim();  // YYYY-MM-DD
            const type   = cells[1] ? cells[1].textContent.trim() : '';
            const amount = cells[2] ? cells[2].textContent.trim() : '';

            const rawHref = link.getAttribute('href') || '';

            // Resolve to fully-qualified URL:
            //   absolute path  → BASE_URL + rawHref
            //   relative query → BASE_URL + '/statements' + rawHref  (rawHref starts with '?')
            let fullUrl;
            if (rawHref.startsWith('/')) {
                fullUrl = BASE_URL + rawHref;
            } else if (rawHref.startsWith('?')) {
                fullUrl = BASE_URL + '/statements' + rawHref;
            } else {
                fullUrl = BASE_URL + '/statements/' + rawHref;
            }

            results.push({ date, type, amount, fullUrl });
        });

        return results;
    }, BASE_URL);

    debug(`[${username}] Total rows on page: ${allDocs.length}`);

    if (!latestDate) return allDocs;

    return allDocs.filter(doc => {
        if (!doc.date) return false;
        const docDate = new Date(doc.date);
        return docDate > latestDate;
    });
}

// ─── Build target filenames — same-date docs get _1, _2, ... suffix ───────────
//
// Rule:
//   • Unique date  → SuburbanPropane_{acct}_{YYYYMMDD}.pdf
//   • Shared date  → SuburbanPropane_{acct}_{YYYYMMDD}_1.pdf
//                    SuburbanPropane_{acct}_{YYYYMMDD}_2.pdf  … etc.

function buildFileNames(docs, acctNum) {
    const safeAcct = acctNum.replace(/[^a-zA-Z0-9\-]/g, '_');

    // Count how many docs share each date
    const dateTotals = {};
    docs.forEach(doc => {
        const key = doc.date.replace(/-/g, '');   // YYYYMMDD
        dateTotals[key] = (dateTotals[key] || 0) + 1;
    });

    // Assign sequential index for same-date docs
    const dateIndex = {};
    return docs.map(doc => {
        const datePart = doc.date.replace(/-/g, '');
        const total    = dateTotals[datePart];

        if (total === 1) {
            return `${vendor}_${safeAcct}_${datePart}.pdf`;
        }

        dateIndex[datePart] = (dateIndex[datePart] || 0) + 1;
        return `${vendor}_${safeAcct}_${datePart}_${dateIndex[datePart]}.pdf`;
    });
}

// ─── Download a single document PDF ───────────────────────────────────────────
//
// Uses createAnchorAndTriggerAClick so the session cookies are automatically
// included and the 'download' attribute names the file for us (same-origin).
// Then waits for the file to stabilise, renaming if the browser chose a
// different name than targetFileName.

async function downloadDocument(page, fullUrl, targetFileName, username) {
    const downloadPath = browserHelper.__downloadPath;

    // Skip if already present
    try {
        await fs.access(path.join(downloadPath, targetFileName));
        debug(`[${username}] Already downloaded: ${targetFileName} — skipping`);
        return;
    } catch (_) { /* not yet downloaded */ }

    // Snapshot directory before triggering download so we can identify the new file
    const existingFiles = new Set(await fs.readdir(downloadPath));

    // Trigger the download — 'download' attribute on same-origin anchor is
    // honoured by Chromium, so the file typically lands as targetFileName.
    await browserHelper.createAnchorAndTriggerAClick(fullUrl, targetFileName);

    // Wait for a new .pdf file to appear and stabilise
    const newFile = await waitForNewPdf(downloadPath, existingFiles, 60000);

    // Rename to the canonical target name if needed
    if (newFile !== targetFileName) {
        debug(`[${username}] Renaming "${newFile}" → "${targetFileName}"`);
        await renameFile(downloadPath, newFile, targetFileName);
    }
}

// ─── Wait for a brand-new PDF to appear and fully write to disk ───────────────

async function waitForNewPdf(downloadPath, existingFiles, timeoutMs = 60000) {
    const deadline      = Date.now() + timeoutMs;
    const PDF_REGEX     = /\.pdf$/i;
    const TEMP_SUFFIXES = ['.crdownload', '.tmp'];

    let stableFile    = null;
    let lastSize      = -1;
    let stableCounter = 0;

    while (Date.now() < deadline) {
        const currentFiles = await fs.readdir(downloadPath);

        const newFiles = currentFiles.filter(f =>
            !existingFiles.has(f) &&
            PDF_REGEX.test(f) &&
            !TEMP_SUFFIXES.some(s => f.endsWith(s))
        );

        if (newFiles.length > 0) {
            const candidate = newFiles[0];
            const filePath  = path.join(downloadPath, candidate);

            try {
                const stats = await fs.stat(filePath);

                if (stats.size > 0) {
                    if (stats.size === lastSize) {
                        stableCounter++;
                        if (stableCounter >= 4) {   // stable for ~2 s
                            return candidate;
                        }
                    } else {
                        lastSize      = stats.size;
                        stableCounter = 0;
                    }
                    stableFile = candidate;
                }
            } catch (_) {
                // File might have been renamed mid-read — keep waiting
            }
        }

        await sleep(500);
    }

    throw new Error(
        `waitForNewPdf timed out after ${timeoutMs}ms. Last candidate: ${stableFile}`
    );
}

// ─── Entry point ──────────────────────────────────────────────────────────────

main().catch(err => {
    debug('Unhandled error in main:', err);
    process.exit(1);
});