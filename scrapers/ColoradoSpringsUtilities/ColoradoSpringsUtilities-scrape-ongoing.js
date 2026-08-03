require("dotenv").config();
const debug = require('debug')('ep-scraper:coloradospringsutilities');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix,
    waitForFileToStabilize,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id (from ColoradoSpringsUtilities_account_data.csv)
const UTILITY_COMPANY_ID = 1012;
const SCRAPER_ID = 0; // per project convention - not well maintained

// ─── Colorado Springs Utilities (csu.org) ─ verified via Chrome 2026-04-14 ───
//
// Portal: Angular SPA at https://myaccount.csu.org/eportal/#/
//
// Login flow:
//   - URL: https://myaccount.csu.org/  → redirects to /eportal/#/
//   - #userName (text), #password (password)
//   - "Log In" button (button.btn.app-btn containing text "Log In")
//   - On success, URL transitions to /eportal/#/overview and the accounts
//     table (table.app-table) renders on the dashboard.
//
// Accounts table columns:
//   [0] Service Address
//   [1] Account Number (e.g. "4525256098")
//   [2] Account Balance
//   [3] Due Date
//   [4] Actions: [View Bill] [Pay] [More]
//
// Per-account flow (per user instructions):
//   1. Click "View Bill" next to the target account on the overview page.
//      → calls window.open(<JWT-tokenized URL>, "viewbill") which opens a new
//        tab on idoxs.kubra.com (Kubra-hosted "InteractiveBill.aspx" viewer).
//   2. In the newly-opened Kubra tab, click "View Standard Bill"
//      (input[type=submit]#b1, value="View Standard Bill"). Its onclick
//      calls SetTarget() which sets the form target to _blank before
//      submitting the classic ASP.NET <form method=post> — that form POST
//      returns the PDF in a new tab (which Chrome auto-downloads to the
//      download directory).
//   3. Close the PDF tab, then close the Kubra View Bill tab.
//   4. Return to the dashboard tab, move on to the next account.
//
// Note: on Kubra, #b1 has class "hideButton" but computed display is still
// inline-block at desktop widths. A small viewport causes the button to be
// collapsed behind the print-friendly view, so we force a large viewport
// (1920×1000) matching the real Chrome browser.
//
// Multi-login handling: the CSV defines multiple logins; each login typically
// owns 2-3 sub-accounts. We iterate uniqueAccounts (distinct logins) and for
// each login process its acct_nums list.

const LOGIN_URL = 'https://myaccount.csu.org/';
const OVERVIEW_URL_FRAGMENT = '/eportal/#/overview';

const SELECTORS = {
    usernameInput: '#userName',
    passwordInput: '#password',
    // "Log In" button inside the login form: .btn.app-btn with text "Log In"
    accountsTable: 'table.app-table',
    accountsRow:   'table.app-table tbody tr',
    // All view bill anchors on the page (summary table + expanded detail cards)
    viewBillLink:  'a',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(UTILITY_COMPANY_ID, {dateThreshold: 31});
    debug(`Unique logins to process: ${uniqueAccounts.length}`);

    for (const loginAccount of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: SCRAPER_ID,
            online_access_username: loginAccount.online_access_username,
        };

        debug(`\n\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} =====`);

        try {
            const page = await browserHelper.getNewPage();

            // Force a desktop viewport — the Kubra interactive-bill viewer
            // hides the "View Standard Bill" submit button at narrow widths.
            await page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });

            // Ensure downloads go to the vendor folder
            await page._client().send("Page.setDownloadBehavior", {
                behavior: "allow",
                downloadPath: browserHelper.__downloadPath,
            });

            await login(page, loginAccount);
            await scrapeAllAccounts(page, loginAccount);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err.message);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 2, 5);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Login ────────────────────────────────────────────────────────────────────
async function login(page, loginAccount) {
    const { online_access_username, online_access_password } = loginAccount;

    debug(`[${online_access_username}] Navigating to login page...`);
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.usernameInput, { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 2, 4);

    // Clear and type username
    await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.value = ''; }, SELECTORS.usernameInput);
    await page.type(SELECTORS.usernameInput, online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    // Type password
    await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 15000 });
    await page.evaluate((sel) => { const el = document.querySelector(sel); if (el) el.value = ''; }, SELECTORS.passwordInput);
    await page.type(SELECTORS.passwordInput, online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    // Click the "Log In" button (text-match; DOM id is not stable across Angular builds)
    debug(`[${online_access_username}] Submitting login...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll('button'))
                .find(b => /log\s*in/i.test((b.innerText || '').trim()));
            if (btn) btn.click();
        }),
    ]);

    // SPA: the URL may not trigger a full navigation event. Poll for the
    // overview URL/accounts table instead.
    await page.waitForFunction(
        (frag) => window.location.href.includes(frag),
        { timeout: 60000 },
        OVERVIEW_URL_FRAGMENT
    ).catch(() => null);

    await page.waitForSelector(SELECTORS.accountsTable, { visible: true, timeout: 60000 });
    debug(`[${online_access_username}] Logged in — accounts table visible`);
    await randomSleepDuration(debug, 2, 3);
}

// ─── Process each target account for this login ──────────────────────────────
async function scrapeAllAccounts(page, loginAccount) {
    const { online_access_username, acct_nums } = loginAccount;

    debug(`[${online_access_username}] Target account numbers: ${JSON.stringify(acct_nums)}`);
    if (!acct_nums || !acct_nums.length) {
        debug(`[${online_access_username}] No target accounts — nothing to scrape`);
        return;
    }

    // Map the accounts visible in the dashboard table.
    const dashboardAccounts = await page.evaluate((tableSel) => {
        const rows = Array.from(document.querySelectorAll(tableSel + ' tbody tr'));
        return rows.map((row) => {
            const cells = Array.from(row.querySelectorAll('td')).map(td => (td.innerText || '').trim());
            const acctCellMatch = (cells[1] || '').match(/\d{6,}/);
            const acctNum = acctCellMatch ? acctCellMatch[0] : null;
            const address = cells[0] || '';
            const dueDate = cells[3] || '';
            return { acctNum, address, dueDate };
        });
    }, SELECTORS.accountsTable);

    debug(`[${online_access_username}] Accounts visible on dashboard: ${JSON.stringify(dashboardAccounts)}`);

    for (const target of acct_nums) {
        const cleanTarget = String(target).replace(/\s+/g, '');
        const match = dashboardAccounts.find(a => a.acctNum && (
            a.acctNum === cleanTarget ||
            a.acctNum.includes(cleanTarget) ||
            cleanTarget.includes(a.acctNum)
        ));

        if (!match) {
            debug(`[${online_access_username}][${target}] Account not found on dashboard — skipping`);
            continue;
        }

        debug(`[${online_access_username}][${target}] Processing...`);
        try {
            await downloadBillForAccount(page, match.acctNum, match.dueDate, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${target}] Error: ${err.message}`);
            await savePuppeteerError(
                {
                    utility_company_scraper_id: SCRAPER_ID,
                    online_access_username,
                    acct_num: target,
                    screenshots: browserHelper.screenshotLog,
                },
                err
            );
            // Aggressively clean up any open aux tabs left over from the failure
            await closeNonDashboardTabs(page);
            // Make sure we are back on the overview page
            try { await page.bringToFront(); } catch (_) { /* ignore */ }
            await page.waitForSelector(SELECTORS.accountsTable, { timeout: 30000 }).catch(() => null);
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Download most recent bill for one account ───────────────────────────────
async function downloadBillForAccount(page, acctNum, dueDate, username) {
    const browser = browserHelper.browser;
    const context = page.browserContext();

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    await page.bringToFront();
    await page.waitForSelector(SELECTORS.accountsTable, { visible: true, timeout: 30000 });

    // Snapshot existing PDF files so we can detect the new one later.
    const existingFiles = new Set(
        (await fs.readdir(browserHelper.__downloadPath).catch(() => []))
            .filter(f => /\.pdf$/i.test(f))
    );

    // Set up the targetcreated listener BEFORE the click so we don't miss
    // the new tab opening. We only care about tabs in our browser context.
    const newTabPromise = waitForNewTab(context, 45000);

    // Click the "View Bill" link in the row matching this account number.
    debug(`[${username}][${acctNum}] Clicking View Bill...`);
    const clicked = await page.evaluate((tableSel, target) => {
        const rows = Array.from(document.querySelectorAll(tableSel + ' tbody tr'));
        for (const row of rows) {
            const cells = Array.from(row.querySelectorAll('td')).map(td => (td.innerText || '').trim());
            const acctCell = cells[1] || '';
            const acctMatch = acctCell.match(/\d{6,}/);
            const rowAcct = acctMatch ? acctMatch[0] : '';
            if (rowAcct === target || rowAcct.includes(target) || target.includes(rowAcct)) {
                const link = Array.from(row.querySelectorAll('a'))
                    .find(a => /view\s*bill/i.test((a.innerText || '').trim()));
                if (link) {
                    link.click();
                    return true;
                }
            }
        }
        return false;
    }, SELECTORS.accountsTable, acctNum);

    if (!clicked) {
        throw new Error(`Unable to locate "View Bill" link for account ${acctNum}`);
    }

    // Wait for the viewbill tab to open.
    const viewBillPage = await newTabPromise;
    if (!viewBillPage) {
        throw new Error(`View Bill tab did not open for account ${acctNum}`);
    }
    try {
        await viewBillPage._client().send("Page.setDownloadBehavior", {
            behavior: "allow",
            downloadPath: browserHelper.__downloadPath,
        });
    } catch (_) { /* ignore — may already be set */ }

    try {
        // Match the desktop viewport so the Kubra viewer renders the
        // "View Standard Bill" submit button (hidden below ~1000px wide).
        try {
            await viewBillPage.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });
        } catch (_) { /* ignore */ }
        await viewBillPage.bringToFront();
        await viewBillPage.waitForFunction(
            () => document.readyState === 'complete',
            { timeout: 60000 }
        ).catch(() => null);
        await randomSleepDuration(debug, 3, 5);

        // Wait for the "View Standard Bill" input to render. The Kubra
        // InteractiveBill.aspx page exposes this as input#b1
        // (input[type=submit][value="View Standard Bill"]) inside the
        // ASP.NET postback form. Text match is used as a fallback.
        debug(`[${username}][${acctNum}] Waiting for "View Standard Bill" button...`);
        await viewBillPage.waitForFunction(
            () => {
                const byId = document.querySelector('input#b1, input[name="b1"]');
                if (byId) return true;
                return Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"]'))
                    .some(el => /view\s*standard\s*bill/i.test(
                        ((el.value || el.innerText || '') + '').trim()
                    ));
            },
            { timeout: 90000 }
        );

        // Extract the bill/invoice date from the viewer for filename.
        const billDate = await extractBillDateFromViewer(viewBillPage) || normalizeDate(dueDate);
        debug(`[${username}][${acctNum}] Bill date resolved to: ${billDate}`);

        // Prepare to capture the PDF tab that will open.
        const pdfTabPromise = waitForNewTab(context, 60000);

        debug(`[${username}][${acctNum}] Clicking "View Standard Bill"...`);
        await viewBillPage.evaluate(() => {
            // Prefer the exact input (#b1). Its onclick calls SetTarget()
            // which sets form.target to _blank, so the POST response (the
            // PDF) opens in a new tab.
            let el = document.querySelector('input#b1') ||
                     document.querySelector('input[name="b1"]');
            if (!el) {
                el = Array.from(document.querySelectorAll('a, button, input[type="submit"], input[type="button"]'))
                    .find(e => /view\s*standard\s*bill/i.test(((e.value || e.innerText || '') + '').trim()));
            }
            if (el) el.click();
        });

        // Race: either a new PDF tab opens, or a PDF download lands in the
        // downloads folder directly (Chrome auto-downloads for some MIME types).
        let pdfTab = null;
        try {
            pdfTab = await pdfTabPromise;
        } catch (e) {
            debug(`[${username}][${acctNum}] No PDF tab observed: ${e.message}`);
        }

        if (pdfTab) {
            try {
                await pdfTab.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 1 });
            } catch (_) { /* ignore */ }
            try {
                await pdfTab._client().send("Page.setDownloadBehavior", {
                    behavior: "allow",
                    downloadPath: browserHelper.__downloadPath,
                });
            } catch (_) { /* ignore */ }
            await sleep(3000);
        }

        // Wait for a new PDF file to appear & stabilize.
        let downloadedFileName;
        try {
            downloadedFileName = await waitForNewPdf(
                browserHelper.__downloadPath,
                existingFiles,
                { timeoutMs: 90000 }
            );
        } catch (err) {
            debug(`[${username}][${acctNum}] No download observed: ${err.message}`);
        }

        // Save with the expected vendor-prefixed name.
        const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
        const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

        if (downloadedFileName && downloadedFileName !== targetFileName) {
            await fs.rename(
                path.join(browserHelper.__downloadPath, downloadedFileName),
                targetFilePath
            ).catch(async (e) => {
                debug(`[${username}][${acctNum}] Rename failed (${e.message}); attempting copy+unlink`);
                const data = await fs.readFile(path.join(browserHelper.__downloadPath, downloadedFileName));
                await fs.writeFile(targetFilePath, data);
                await fs.unlink(path.join(browserHelper.__downloadPath, downloadedFileName));
            });
            debug(`[${username}][${acctNum}] Saved: ${targetFileName}`);
        } else if (downloadedFileName) {
            debug(`[${username}][${acctNum}] Saved (already correctly named): ${targetFileName}`);
        } else {
            // Fallback: try fetching the current PDF tab's URL via in-browser XHR.
            if (pdfTab) {
                const pdfBuffer = await tryFetchPdfFromTab(pdfTab);
                if (pdfBuffer) {
                    await fs.writeFile(targetFilePath, pdfBuffer);
                    debug(`[${username}][${acctNum}] Saved via fetch: ${targetFileName} (${pdfBuffer.length} bytes)`);
                } else {
                    throw new Error(`No PDF download detected for account ${acctNum}`);
                }
            } else {
                throw new Error(`No PDF download detected for account ${acctNum}`);
            }
        }

        // Close the PDF tab, then the View Bill tab, as instructed.
        if (pdfTab) {
            try { await pdfTab.close(); } catch (_) { /* ignore */ }
        }
    } finally {
        try { await viewBillPage.close(); } catch (_) { /* ignore */ }
        // Safety-net: close any lingering aux tabs that aren't the dashboard.
        await closeNonDashboardTabs(page);
        try { await page.bringToFront(); } catch (_) { /* ignore */ }
        await page.waitForSelector(SELECTORS.accountsTable, { timeout: 30000 }).catch(() => null);
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Resolve the next new page created in the given context.
function waitForNewTab(context, timeoutMs) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            context.off('targetcreated', onTarget);
            reject(new Error(`Timed out waiting for new tab after ${timeoutMs}ms`));
        }, timeoutMs);

        const onTarget = async (target) => {
            try {
                if (target.type() !== 'page') return;
                const newPage = await target.page();
                if (!newPage) return;
                clearTimeout(timer);
                context.off('targetcreated', onTarget);
                // Give it a moment to start loading, then return
                await new Promise(r => setTimeout(r, 500));
                resolve(newPage);
            } catch (e) {
                clearTimeout(timer);
                context.off('targetcreated', onTarget);
                reject(e);
            }
        };

        context.on('targetcreated', onTarget);
    });
}

// Close any tabs in the dashboard's browser context that aren't the dashboard.
async function closeNonDashboardTabs(dashboardPage) {
    try {
        const context = dashboardPage.browserContext();
        const pages = await browserHelper.browser.pages();
        for (const p of pages) {
            if (p === dashboardPage) continue;
            try {
                if (p.browserContext() !== context) continue;
            } catch (_) { /* default context */ }
            try { await p.close(); } catch (_) { /* ignore */ }
        }
    } catch (e) {
        debug(`closeNonDashboardTabs error: ${e.message}`);
    }
}

// Wait for a new PDF file to appear (not in the `existing` set) and stabilize.
async function waitForNewPdf(downloadPath, existing, options = {}) {
    const { timeoutMs = 90000, checkIntervalMs = 500, stabilityThresholdMs = 2000 } = options;
    const deadline = Date.now() + timeoutMs;
    let candidate = null;
    let lastSize = null;
    let lastSizeTime = null;

    while (Date.now() < deadline) {
        const files = await fs.readdir(downloadPath).catch(() => []);
        const newPdf = files.find(f => /\.pdf$/i.test(f) && !existing.has(f));

        if (newPdf) {
            const full = path.join(downloadPath, newPdf);
            const stat = await fs.stat(full).catch(() => null);
            if (!stat || stat.size === 0) {
                await sleep(checkIntervalMs);
                continue;
            }
            if (candidate !== newPdf) {
                candidate = newPdf;
                lastSize = stat.size;
                lastSizeTime = Date.now();
            } else if (stat.size !== lastSize) {
                lastSize = stat.size;
                lastSizeTime = Date.now();
            } else if (Date.now() - lastSizeTime >= stabilityThresholdMs) {
                return newPdf;
            }
        }
        await sleep(checkIntervalMs);
    }

    throw new Error('Timed out waiting for a new PDF file to appear & stabilize');
}

// Extract a bill/invoice date from the viewer page text.
async function extractBillDateFromViewer(page) {
    try {
        const dateStr = await page.evaluate(() => {
            const text = (document.body && document.body.innerText) || '';
            const patterns = [
                /(?:bill|invoice|statement)\s*date[:\s]*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
                /(?:bill|invoice|statement)\s*date[:\s]*([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i,
                /(?:issue|issued)\s*date[:\s]*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
                /billing\s*period\s*end[:\s]*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
                /due\s*date[:\s]*(\d{1,2}\/\d{1,2}\/\d{2,4})/i,
            ];
            for (const p of patterns) {
                const m = text.match(p);
                if (m) return m[1];
            }
            return null;
        });
        return normalizeDate(dateStr);
    } catch (_) { return null; }
}

// Normalize a date string to YYYYMMDD. Returns null if it can't be parsed.
function normalizeDate(str) {
    if (!str) return null;
    const s = String(str).trim();
    const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (slash) {
        const mm = slash[1].padStart(2, '0');
        const dd = slash[2].padStart(2, '0');
        let yyyy = slash[3];
        if (yyyy.length === 2) yyyy = (parseInt(yyyy, 10) >= 70 ? '19' : '20') + yyyy;
        return `${yyyy}${mm}${dd}`;
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}${mm}${dd}`;
    }
    return null;
}

// Fallback: fetch the current PDF tab URL as bytes via in-page fetch().
async function tryFetchPdfFromTab(pdfPage) {
    try {
        const url = pdfPage.url();
        if (!url || url === 'about:blank') return null;
        const base64 = await pdfPage.evaluate(async (u) => {
            try {
                const resp = await fetch(u, { credentials: 'include' });
                if (!resp.ok) return null;
                const buf = await resp.arrayBuffer();
                const bytes = new Uint8Array(buf);
                let b64 = '';
                const CHUNK = 3 * 8192;
                for (let i = 0; i < bytes.length; i += CHUNK) {
                    b64 += btoa(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length))));
                }
                return b64;
            } catch (e) { return null; }
        }, url);
        if (!base64) return null;
        return Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`tryFetchPdfFromTab failed: ${e.message}`);
        return null;
    }
}

main();
