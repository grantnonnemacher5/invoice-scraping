require("dotenv").config();
const debug = require('debug')('ep-scraper:aepohio');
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

const vendor = getCompanyNameFromFile(__filename);

// ─── Verified via Chrome inspection on 2026-03-29 ────────────────────────────
//
// Site: ASP.NET WebForms SPA at www.aepohio.com
// Same platform serves multiple AEP subsidiaries under one login:
//   AEP Ohio (424), Kentucky Power (591), PSO (1035),
//   Indiana Michigan Power (1010), Appalachian Power (211)
//
// Login flow:
//   URL: https://www.aepohio.com/account/login/
//   1. Fill #cphContentMain_ctl00_ctl00_TbUserID (User ID),
//          #cphContentMain_ctl00_ctl00_TbPassword (Password)
//   2. Click #cphContentMain_ctl00_ctl00_BtnLogin (input[type="submit"], value="Log in")
//   3. Success: lands on /account/ — LOG OUT postback link visible
//      NOTE: page has two login forms (desktop + mobile) and a search box — using stable
//      ASP.NET IDs avoids accidentally targeting the search input[type="text"]
//   4. A "Try paperless billing" modal may appear — dismiss via "I Prefer Paper" link
//   NOTE: __requiresStealth is required — without it the WAF serves a bot-challenge page
//         that contains no visible form inputs, causing waitForSelector to time out.
//
// Per-account flow:
//   1. Navigate to /account/settings/accounts/ (Manage Accounts page)
//      - All linked accounts are listed as rows with "View account" links
//      - Account numbers shown WITHOUT final digit+dash (e.g. "072-001-365-0" for "072-001-365-0-0")
//   2. Click a[href="/account/?view={viewCode}"] where:
//        viewCode = acctNum.replace(/-/g, '').slice(0, -1)   // drop dashes + last digit
//   3. Wait for navigation to /account/?view={viewCode}
//   4. If a.pdf-icon.document-icon exists, click it → navigates to /account/bills/view/?ID=1
//      (ID=1 always refers to the most recent bill; if no link present, skip account)
//   5. Extract bill date from page text: "Bill Date: M/D/YYYY" → YYYYMMDD
//   6. Fetch PDF: GET /account/bills/view/BillPDF?ID=1 with session credentials
//   7. Save as AEPOhio_{acctNum}_{YYYYMMDD}.pdf
//
// Multiple utility IDs share one login — accounts are merged across IDs per login.
// Accounts with locating_instructions containing "Energy Usage page" are excluded
// (those accounts have no online bill; data must be retrieved differently).

const BILL_PDF_PATH = "/account/bills/view/BillPDF?ID=1";

// The shared "EnergyPrint" login has every account linked under it on aepohio.com,
// and the sister portals (psoklahoma.com, appalachianpower.com, etc.) enforce
// different password requirements. So when the username is EnergyPrint, always
// log in at aepohio.com — regardless of which subsidiary's online_access_url is
// stored on the account row.
const ENERGYPRINT_USERNAME = 'EnergyPrint';
const ENERGYPRINT_BASE_URL = 'https://www.aepohio.com';

// Derive the HTTPS base URL for a login. EnergyPrint logins are forced to
// aepohio.com (see comment above); everything else honors the stored
// online_access_url, e.g. "http://www.psoklahoma.com" → "https://www.psoklahoma.com".
function getBaseUrl(online_access_url, username) {
    if (username === ENERGYPRINT_USERNAME) {
        return ENERGYPRINT_BASE_URL;
    }
    try {
        const u = new URL(online_access_url);
        return `https://${u.hostname}`;
    } catch {
        return ENERGYPRINT_BASE_URL;
    }
}

// AEP Ohio (424) is the canonical home for the shared "EnergyPrint" login.
// Every account from every AEP-platform sister utility is also linked under
// that single EnergyPrint login on aepohio.com, so we only need ONE login
// session to download everything. The sister portals enforce different
// password requirements, so logging in there with the EnergyPrint
// credential would fail — we sweep them only to harvest acct_nums.
const PRIMARY_UTILITY_ID = 424;

// Secondary AEP-platform utility IDs we sweep purely to collect extra
// EnergyPrint acct_nums. Their EnergyPrint accounts get folded into the
// primary AEP Ohio login below; we never log into these portals directly.
// (1035 / PS Oklahoma intentionally omitted — caused immediate reset for
// Highland; should be tested before re-enabling.)
const ENERGYPRINT_SECONDARY_UTILITY_IDS = [211, 1010, 591, 1224];

const customPuppeteerLaunchOptions = {
    __debug: debug,
    // Stealth is required: without it the site's WAF detects navigator.webdriver=true
    // and serves a bot-challenge page with no visible inputs, causing login to time out.
    __requiresStealth: true,
    // Do NOT set __clickUsingEvaluate: true here — ASP.NET WebForms needs a native
    // Puppeteer click on the submit button so the button's name/value is included in
    // the POST body for server-side event routing. The evaluate()-based click omits this,
    // causing the login POST to be processed incorrectly and not redirecting to /account/.
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: null,  // set dynamically per login from online_access_url
    // Stable ASP.NET control IDs — identical across all AEP platform subsidiaries
    // (aepohio.com, psoklahoma.com, appalachianpower.com, etc.).
    // The page has multiple input[type="text"] elements (search, desktop login, mobile login);
    // using IDs guarantees we target the correct desktop form.
    usernameSelector: '#cphContentMain_ctl00_ctl00_TbUserID',
    passwordSelector: '#cphContentMain_ctl00_ctl00_TbPassword',
    loginButtonSelector: '#cphContentMain_ctl00_ctl00_BtnLogin',
    // Account dropdown (select[name*="DdlAccounts"]) is present on the logged-in
    // dashboard for all AEP platform sites, even single-account logins (it's an
    // ASP.NET WebForms control that's always rendered) — more reliable than the
    // logout link which uses a javascript: href.
    loginSuccessSelector: 'select[name*="DdlAccounts"]',
    badCredentialsSelector: '.field-validation-error',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // ── 1. Pull the canonical login set from AEP Ohio (424) ─────────────────
    // This gives us the shared EnergyPrint login plus any non-EnergyPrint
    // logins specific to AEP Ohio.
    const { uniqueAccounts: primaryAccounts } = await getAccounts(
        PRIMARY_UTILITY_ID,
        { EXCLUDED_LOCATING_INSTRUCTIONS_TEXT: "Energy Usage page" }
    );

    // ── 2. Sweep sister utilities for extra EnergyPrint acct_nums ───────────
    // We deliberately do NOT process these as separate login sessions — that
    // would mean logging the same EnergyPrint credential into multiple
    // subsidiary domains (psoklahoma.com, kentuckypower.com, etc.) which
    // (a) is wasteful since aepohio.com already exposes every account under
    // this login, and (b) trips password-policy mismatches on those sister
    // portals. We only collect acct_nums here.
    const secondaryResults = await Promise.all(
        ENERGYPRINT_SECONDARY_UTILITY_IDS.map(id =>
            getAccounts(id, { EXCLUDED_LOCATING_INSTRUCTIONS_TEXT: "Energy Usage page" })
        )
    );

    const energyPrintExtraAcctNums = new Set();
    for (const { uniqueAccounts: sisterAccounts } of secondaryResults) {
        for (const acc of sisterAccounts) {
            if (acc.online_access_username !== ENERGYPRINT_USERNAME) continue;
            for (const n of (acc.acct_nums || [])) {
                energyPrintExtraAcctNums.add(String(n).trim());
            }
        }
    }

    // ── 3. Fold harvested acct_nums into the primary EnergyPrint login ─────
    const primaryEnergyPrint = primaryAccounts.find(
        a => a.online_access_username === ENERGYPRINT_USERNAME
    );
    if (primaryEnergyPrint && energyPrintExtraAcctNums.size) {
        const merged = new Set([
            ...(primaryEnergyPrint.acct_nums || []).map(n => String(n).trim()),
            ...energyPrintExtraAcctNums,
        ]);
        primaryEnergyPrint.acct_nums = Array.from(merged);
        debug(
            `Folded ${energyPrintExtraAcctNums.size} sister-utility EnergyPrint ` +
            `acct_num(s) into the AEP Ohio EnergyPrint login ` +
            `(${primaryEnergyPrint.acct_nums.length} total)`
        );
    } else if (!primaryEnergyPrint && energyPrintExtraAcctNums.size) {
        // The primary AEP Ohio query returned no EnergyPrint login (e.g. all
        // its accounts were excluded by locating-instructions filter). We still
        // want to process the sister-utility EnergyPrint accounts — synthesize
        // a stub login row using credentials borrowed from any sister result.
        const stub = secondaryResults
            .flatMap(r => r.uniqueAccounts)
            .find(a => a.online_access_username === ENERGYPRINT_USERNAME);
        if (stub) {
            primaryAccounts.push({
                ...stub,
                acct_nums: Array.from(energyPrintExtraAcctNums),
            });
            debug(
                `Synthesized EnergyPrint login from sister utilities ` +
                `with ${energyPrintExtraAcctNums.size} acct_num(s)`
            );
        }
    }

    const uniqueAccounts = primaryAccounts;
    debug(`Found ${uniqueAccounts.length} unique login(s) to process`);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        // Derive base URL from online_access_url (e.g. "http://www.psoklahoma.com"
        // → "https://www.psoklahoma.com"). EnergyPrint logins are always forced
        // to aepohio.com — see getBaseUrl. Defaults to aepohio.com if not set.
        const baseUrl = getBaseUrl(loginAccount.online_access_url, loginAccount.online_access_username);
        loginDetails.loginUrl = `${baseUrl}/account/login/`;

        const acctNums = (loginAccount.acct_nums || []).map(n => String(n).trim());

        debug(`\n\n\n\n\nSTART: ===== ${vendor} | ${loginAccount.online_access_username} (${acctNums.length} accounts) =====`);

        if (!acctNums.length) {
            debug('No accounts to process for this login, skipping');
            continue;
        }

        try {
            await browserHelper.getPage();
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2,
            });

            await browserHelper.logIn(loginDetails);
            debug(`Logged in as ${loginAccount.online_access_username} via ${baseUrl}`);

            // Dismiss the "Try paperless billing" modal that appears post-login
            await dismissPaperlessModal(browserHelper.page);

            await scrapeLogin(browserHelper.page, loginAccount.online_access_username, acctNums, baseUrl);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ online_access_username: loginAccount.online_access_username }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginAccount.online_access_username} =====\n`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Dismiss paperless billing modal ─────────────────────────────────────────

async function dismissPaperlessModal(page) {
    await randomSleepDuration(debug, 1, 2);
    const dismissed = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a'));
        const link = links.find(a => a.textContent.trim() === 'I Prefer Paper');
        if (link) { link.click(); return true; }
        return false;
    });
    if (dismissed) {
        debug('Dismissed paperless billing modal');
        await randomSleepDuration(debug, 1, 2);
    }
}

// ─── Process all accounts for one login ──────────────────────────────────────

async function scrapeLogin(page, username, acctNums, baseUrl) {
    for (const acctNum of acctNums) {
        debug(`[${username}] Processing account: ${acctNum}`);
        try {
            await downloadForAccount(page, acctNum, username, baseUrl);
        } catch (err) {
            debug(`[${username}][${acctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username: username, acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Download the most recent bill for one account ────────────────────────────

async function downloadForAccount(page, acctNum, username, baseUrl) {
    // Derive the 10-digit view code: strip dashes, drop last digit
    // e.g. "072-001-365-0-0" → "07200136500" → "0720013650"
    const viewCode = acctNum.replace(/-/g, '').slice(0, -1);

    // Build URLs from the login's base URL (handles psoklahoma.com, aepohio.com, etc.)
    const manageAccountsUrl = `${baseUrl}/account/settings/accounts/`;

    // ── 1. Navigate to Manage Accounts page ──────────────────────────────────
    debug(`[${username}][${acctNum}] Loading Manage Accounts page (${manageAccountsUrl})...`);
    // networkidle2 is safe here — the accounts listing page is a standard server-rendered page
    await page.goto(manageAccountsUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    await randomSleepDuration(debug, 1, 2);

    // Dismiss modal if it re-appears (can happen on navigation)
    await dismissPaperlessModal(page);

    // ── 2. Click "View account" for this account ──────────────────────────────
    debug(`[${username}][${acctNum}] Clicking View account (viewCode: ${viewCode})...`);
    const [navResult] = await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }).catch(() => null),
        page.evaluate((code) => {
            const link = document.querySelector(`a[href="/account/?view=${code}"]`);
            if (link) { link.click(); return true; }
            return false;
        }, viewCode),
    ]);

    // Verify we landed on the right account page
    const currentUrl = page.url();
    if (!currentUrl.includes(`view=${viewCode}`)) {
        debug(`[${username}][${acctNum}] Account not found on Manage Accounts page — skipping`);
        return;
    }

    await randomSleepDuration(debug, 1, 2);

    // ── 3. Click "View bill" link ─────────────────────────────────────────────
    const hasBill = await page.evaluate(() => !!document.querySelector('a.pdf-icon.document-icon'));
    if (!hasBill) {
        debug(`[${username}][${acctNum}] No "View bill" link on account page — skipping`);
        return;
    }

    debug(`[${username}][${acctNum}] Clicking View bill...`);
    // Use 'domcontentloaded' — the bill view page embeds a PDF viewer that fires continuous
    // network requests (PDF bytes, fonts) and never reaches networkidle2 within any
    // reasonable timeout. We only need the DOM to extract "Bill Date:" and then fetch
    // the PDF ourselves via fetch(), so domcontentloaded is sufficient.
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 60000 }),
        page.evaluate(() => {
            document.querySelector('a.pdf-icon.document-icon').click();
        }),
    ]);

    await randomSleepDuration(debug, 1, 2);

    // ── 4. Extract bill date from the bill view page ───────────────────────────
    // Page shows: "Bill Date: 3/17/2026" → extract and format as YYYYMMDD
    const billDate = await page.evaluate(() => {
        const match = document.body.textContent.match(/Bill Date:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/);
        if (!match) return null;
        const [, m, d, y] = match;
        return `${y}${m.padStart(2, '0')}${d.padStart(2, '0')}`;
    });

    if (!billDate) {
        debug(`[${username}][${acctNum}] Could not extract bill date from bill page — skipping`);
        return;
    }
    debug(`[${username}][${acctNum}] Bill date: ${billDate}`);

    // ── 5. Fetch PDF using session credentials ────────────────────────────────
    // /account/bills/view/BillPDF?ID=1 serves the most recent bill PDF directly
    let buffer;
    try {
        const base64 = await page.evaluate(async (pdfPath) => {
            const res = await fetch(pdfPath, { credentials: 'include' });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            const ab = await res.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize)
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            return btoa(binary);
        }, BILL_PDF_PATH);
        buffer = Buffer.from(base64, 'base64');
    } catch (e) {
        debug(`[${username}][${acctNum}] PDF fetch failed: ${e.message}`);
        throw e;
    }

    if (!buffer || buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF buffer too small (${buffer?.length ?? 0} bytes) — skipping`);
        return;
    }

    // ── 6. Save file ──────────────────────────────────────────────────────────
    const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] Saved: ${targetFileName} (${buffer.length} bytes)`);
}

main();
