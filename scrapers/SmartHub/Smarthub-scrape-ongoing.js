require("dotenv").config();
const debug = require('debug')('ep-scraper:smarthub');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    ensureFolderExists,
    getAccounts,
} = require("../../helpers/scraperHelpers");

// ─── Site Configs ─────────────────────────────────────────────────────────────
// Add one entry per SmartHub utility. Only the subdomain and utility_company_id
// need to change — everything else is identical across all SmartHub sites.
//
// subdomain       : the part before ".smarthub.coop" in the site URL
// utilityCompanyId: passed to getAccounts() to pull the right accounts from DB
//
// All PDFs are saved to pdfs/SmartHub regardless of which site they come from.
// The subdomain is used as the filename prefix, e.g. hged_12345_20260101.pdf
//
const SMARTHUB_SITES = [
    {
        subdomain: 'hged',
        utilityCompanyId: 1846,
    },
    {
        subdomain: 'seiec',
        utilityCompanyId: 1839,
    },
    // Add more sites here, e.g.:
    {
        subdomain: 'roseauelectric',
        utilityCompanyId: 1464,
    },
    {
        subdomain: 'myelectric',
        utilityCompanyId: 1117,
    },
    {
        subdomain: 'roanokecooperative',
        utilityCompanyId: 1867,
    },
    {
        subdomain: 'bandera',
        utilityCompanyId: 1441,
    },
    {
        subdomain: 'beltramielectric',
        utilityCompanyId: 1799,
    },
    {
        subdomain: 'kwh', // cass county
        utilityCompanyId: 174,
    },
    {
        subdomain: 'haywoodemc',
        utilityCompanyId: 1153,
    },
    {
        subdomain: 'lrec',
        utilityCompanyId: 1127,
    },
    {
        subdomain: 'nhec',
        utilityCompanyId: 1840,
    },
    {
        subdomain: 'ozarksecc',
        utilityCompanyId: 910,
    },
    {
        subdomain: 'penlight',
        utilityCompanyId: 54,
    },
    {
        subdomain: 'myrec', // rappahannock
        utilityCompanyId: 526,
    },
    // {
    //     subdomain: 'barcelectric', 
    //     utilityCompanyId: 1120,
    // },
];

// ─── Shared Puppeteer options (applied to every site) ─────────────────────────
const BASE_PUPPETEER_OPTIONS = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    const downloadPath = await ensureFolderExists('SmartHub');

    for (const site of SMARTHUB_SITES) {
        debug(`\n\n===== SmartHub site: ${site.subdomain}.smarthub.coop =====`);
        try {
            await runSite(site, downloadPath);
        } catch (err) {
            debug(`[${site.subdomain}] Fatal site-level error:`, err);
        }
    }
    process.exit();
}

// ─── Run one SmartHub site end-to-end ─────────────────────────────────────────
async function runSite({ subdomain, utilityCompanyId }, downloadPath) {
    const LOGIN_URL           = `https://${subdomain}.smarthub.coop/ui/#/login`;
    const BILLING_HISTORY_URL = `https://${subdomain}.smarthub.coop/ui/#/billingHistory`;

    const browserHelper = new browserHelperClass(BASE_PUPPETEER_OPTIONS);
    browserHelper.__downloadPath = downloadPath;

    const { uniqueAccounts, acctNums } = await getAccounts(utilityCompanyId, {dateThreshold: 30});
    debug(`[${subdomain}] ${acctNums.length} account number(s) to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        const loginDetails = {
            loginUrl: LOGIN_URL,
            // Angular Material inputs: no stable id/name, use type selectors
            usernameSelector: 'input[type="text"]',
            passwordSelector: 'input[type="password"]',
            // Two buttons on page: mat-icon-button (visibility toggle) and mat-button (Sign In)
            loginButtonSelector: 'button.mat-button:not(.mat-icon-button)',
            // Nav icon only rendered once authenticated
            loginSuccessSelector: '[data-mat-icon-name="nav-sign-out"]',
            badCredentialsSelector: 'mat-error, .cml-error',
            online_access_username: loginAccount.online_access_username,
            online_access_password: loginAccount.online_access_password,
        };

        debug(`\n START: ===== ${subdomain} | ${loginAccount.online_access_username} =====`);

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`[${subdomain}][${loginAccount.online_access_username}] Logged in successfully`);

            await scrapeLogin(browserHelper, BILLING_HISTORY_URL, subdomain, loginAccount, acctNums);
        } catch (err) {
            debug(`[${subdomain}][${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${subdomain} | ${loginAccount.online_access_username} =====`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(browserHelper, billingHistoryUrl, subdomain, loginAccount, acctNums) {
    const { page } = browserHelper;
    const { online_access_username } = loginAccount;

    debug(`[${subdomain}][${online_access_username}] Navigating to Billing History...`);
    await page.goto(billingHistoryUrl, { waitUntil: 'networkidle2', timeout: 60000 });

    // Wait for billing table to load
    await page.waitForSelector('mat-row.mat-row', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 3);

    for (const acctNum of acctNums) {
        debug(`[${subdomain}][${online_access_username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(browserHelper, subdomain, String(acctNum), online_access_username);
        } catch (err) {
            debug(`[${subdomain}][${online_access_username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError({ online_access_username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Select an account in the billing history switcher ────────────────────────
// Clicks the red account bar, types the account number into the filter,
// clicks the matching span, then waits for the table to refresh.
async function selectAccount(page, acctNum, subdomain, username) {
    // Skip if already selected
    const currentSelection = await page.$eval(
        'span.current-selection',
        el => el.textContent.trim()
    ).catch(() => '');

    if (currentSelection.startsWith(acctNum)) {
        debug(`[${subdomain}][${username}][${acctNum}] Already selected ("${currentSelection}")`);
        return;
    }

    debug(`[${subdomain}][${username}][${acctNum}] Opening account switcher (current: "${currentSelection}")...`);
    await page.click('.account-select-container');

    // Wait for the filter input to appear
    await page.waitForSelector('input[type="text"].mat-input-element', { visible: true, timeout: 10000 });
    await randomSleepDuration(debug, 0.5, 1);

    // Type account number via native events — Angular Material requires this to
    // trigger its internal filter binding (same pattern as AngularJS scrapers).
    await page.evaluate((searchText) => {
        const input = document.querySelector('input[type="text"].mat-input-element');
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, searchText);
        input.dispatchEvent(new Event('input',  { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, acctNum);

    await randomSleepDuration(debug, 1, 2);

    // Click the matching account span in the filtered list
    const clicked = await page.evaluate((targetAcctNum) => {
        const spans = Array.from(document.querySelectorAll('span'));
        const target = spans.find(s => s.textContent.trim().startsWith(targetAcctNum));
        if (target) { target.click(); return target.textContent.trim(); }
        return null;
    }, acctNum);

    if (!clicked) {
        throw new Error(`[${subdomain}][${username}][${acctNum}] Account "${acctNum}" not found in switcher dropdown`);
    }
    debug(`[${subdomain}][${username}][${acctNum}] Clicked: "${clicked}"`);

    // Wait for the account header to reflect the new selection
    await page.waitForFunction(
        (expectedAcctNum) => {
            const sel = document.querySelector('span.current-selection');
            return sel && sel.textContent.trim().startsWith(expectedAcctNum);
        },
        { timeout: 15000 },
        acctNum
    );

    // Wait for billing table to refresh
    await page.waitForSelector('mat-row.mat-row', { timeout: 15000 });
    await randomSleepDuration(debug, 1, 2);
}

// ─── Download the most recent bill for one account ────────────────────────────
async function downloadForAccount(browserHelper, subdomain, acctNum, username) {
    const { page } = browserHelper;

    // ── 1. Switch to the correct account ─────────────────────────────────────
    await selectAccount(page, acctNum, subdomain, username);

    // ── 2. Read billing date from first row ───────────────────────────────────
    // The date cell has class cdk-column-Billing-Date and contains "MM/DD/YYYY"
    const billingDate = await page.evaluate(() => {
        const cell = document.querySelector('mat-cell.cdk-column-Billing-Date');
        if (!cell) return null;
        const match = cell.textContent.trim().match(/(\d{2})\/(\d{2})\/(\d{4})/);
        return match ? `${match[3]}${match[1]}${match[2]}` : null; // → YYYYMMDD
    });

    if (!billingDate) {
        debug(`[${subdomain}][${username}][${acctNum}] No billing date found in first row — skipping`);
        return;
    }
    debug(`[${subdomain}][${username}][${acctNum}] Billing date: ${billingDate}`);

    // ── 3. Intercept window.open to capture the signed PDF URL ────────────────
    // Angular constructs a signed URL (with timestamp + uuid) and calls
    // window.open(url, '_blank'). We capture it without opening a new tab.
    await page.evaluate(() => {
        window.__capturedPdfUrl = null;
        window.open = function(url) {
            window.__capturedPdfUrl = url;
            return null; // suppress new tab — we'll fetch directly
        };
    });

    // ── 4. Click "View Bill" on the first row ─────────────────────────────────
    debug(`[${subdomain}][${username}][${acctNum}] Clicking View Bill...`);
    await page.click('a.view-bill-pdf');
    await randomSleepDuration(debug, 2, 3);

    const pdfUrl = await page.evaluate(() => window.__capturedPdfUrl);
    if (!pdfUrl) {
        debug(`[${subdomain}][${username}][${acctNum}] window.open was not triggered after View Bill click — skipping`);
        return;
    }
    debug(`[${subdomain}][${username}][${acctNum}] PDF URL: ...${pdfUrl.slice(-60)}`);

    // ── 5. Fetch PDF using session cookies ────────────────────────────────────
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
        }, pdfUrl);
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${subdomain}][${username}][${acctNum}] PDF fetch failed:`, e.message);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${subdomain}][${username}][${acctNum}] PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    // ── 6. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${subdomain}_${acctNum}_${billingDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${subdomain}][${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
