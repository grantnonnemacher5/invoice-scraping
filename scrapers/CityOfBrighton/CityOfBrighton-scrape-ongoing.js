require("dotenv").config();
const debug = require('debug')('ep-scraper:cityofbrighton');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
    sleep,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id placeholder — scraper ID isn't well maintained per project conventions.
const UTILITY_COMPANY_ID = 1502;

// ─── Verified via Chrome inspection on 2026-05-19 ────────────────────────────
//
// Site: Tyler Technologies Municipal Online Services
//       https://cityofbrightonco.municipalonlinepayments.com/cityofbrightonco/utilities
//
// Login: Tyler Portico OAuth (identity.tylerportico.com) — same provider as CityOfBaytown
//   Entry — click "Sign in or sign up" button on /cityofbrightonco/utilities
//   Step 1 — Email:    input#identifier  →  button[type="submit"] "Next"
//   Step 2 — Method:   button[aria-label="Select Password."]  (sometimes skipped)
//   Step 3 — Password: input[name="credentials.passcode"]  →  button[type="submit"] "Verify"
//   Lands on:          cityofbrightonco.municipalonlinepayments.com/cityofbrightonco
//
// Per-account flow (after login):
//   1. Navigate to /cityofbrightonco/utilities (dashboard with account cards)
//   2. Each account is a div.card-list.show-desktop with:
//        - account number text in .forge-typography--heading2
//        - "View bill" forge-button
//        - "Account detail" link → /utilities/accounts/detail/{acct}-{internalId}
//   3. Click "View bill" → /utilities/accounts/viewbill/{acct}-{internalId}/{YYMMDD}?tranId=N
//   4. On the view bill page, find a "Download" anchor:
//        href="/cityofbrightonco/utilities/accounts/bill/{acct}-{internalId}-{YYMMDD}.pdf?tranId=N"
//   5. Bill date is encoded in the URL as YYMMDD (e.g. 260416 → 2026-04-16)
//   6. Fetch the PDF URL in-page (session cookies travel automatically), write buffer to disk

const BASE_URL = "https://cityofbrightonco.municipalonlinepayments.com";
const UTILITIES_URL = `${BASE_URL}/cityofbrightonco/utilities`;

// ─── Selectors ───────────────────────────────────────────────────────────────

const SELECTORS = {
    // Public utilities landing page
    signInButton:           'forge-button[aria-label="Sign in or sign up"], forge-button',  // narrowed by text below

    // Tyler Portico Login — Step 1 (Email)
    emailInput:             'input#identifier',
    nextButton:             'button[type="submit"]',

    // Tyler Portico Login — Step 2 (Security method)
    selectPasswordButton:   'button[aria-label="Select Password."]',

    // Tyler Portico Login — Step 3 (Password)
    passwordInput:          'input[name="credentials.passcode"]',
    verifyButton:           'button[type="submit"]',

    // Post-login dashboard (/cityofbrightonco/utilities)
    accountCard:            'div.card-list.show-desktop',
    accountNumberInCard:    '.forge-typography--heading2',
    viewBillButton:         'forge-button',  // narrowed by inner text "View bill"

    // View bill page (/utilities/accounts/viewbill/...)
    downloadLink:           'a[href*="/utilities/accounts/bill/"][href$=".pdf"], a[href*="/utilities/accounts/bill/"]',
};

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 0,
    headless: false,
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`Found ${uniqueAccounts.length} unique logins, ${acctNums.length} account numbers`);

    for (const account of uniqueAccounts) {
        debug(`\n\nSTART: ===== ${vendor} | ${account.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: account.online_access_username,
        };

        try {
            const page = await browserHelper.getPage();
            await page.setUserAgent(browserHelper.getUserAgentForUsername(account.online_access_username));

            await login(page, account);
            await randomSleepDuration(debug);

            await navigateToUtilities(page);
            await randomSleepDuration(debug);

            await scrapeAllAccounts(page, account);

        } catch (err) {
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
            debug(`Error scraping login (${account.online_access_username}):`, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${account.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Tyler Portico OAuth Login ───────────────────────────────────────────────
//
// 1. Navigate to public utilities page
// 2. Click "Sign in or sign up" → redirects to identity.tylerportico.com
// 3. Email → Next
// 4. (Optional) Select Password method
// 5. Password → Verify
// 6. Wait for redirect back to cityofbrightonco.municipalonlinepayments.com

async function login(page, account) {
    debug(`[login] Navigating to ${UTILITIES_URL}`);
    await page.goto(UTILITIES_URL, { waitUntil: 'networkidle2', timeout: 90000 });
    await randomSleepDuration(debug, 1, 2);

    // Click "Sign in or sign up" — it's a forge-button on the main card. There may also be
    // a "Sign In / Register" button in the header. Click the one in the main content.
    debug('[login] Clicking "Sign in or sign up"...');
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('forge-button, button'));
            const target = btns.find(b => (b.innerText || '').trim().toLowerCase() === 'sign in or sign up');
            if (target) target.click();
        }),
    ]);
    await sleep(3000);

    // Step 1: Email
    debug('[login] Waiting for email input...');
    await page.waitForSelector(SELECTORS.emailInput, { visible: true, timeout: 60000 });
    await randomSleepDuration(debug, 2, 4);
    await page.type(SELECTORS.emailInput, account.online_access_username, { delay: 80 });
    await randomSleepDuration(debug, 1, 2);

    // The Okta widget is a SPA — clicking Next does NOT trigger a real navigation,
    // so we don't race waitForNavigation against the click. Instead, click and then
    // wait for the next-step indicator (security method page OR password input).
    debug('[login] Clicking Next (email step)...');
    await page.evaluate(() => document.querySelector('button[type="submit"]')?.click());

    debug('[login] Waiting for security method page OR password input...');
    await page.waitForFunction(
        () => !!document.querySelector('button[aria-label="Select Password."]')
            || !!document.querySelector('input[name="credentials.passcode"]'),
        { timeout: 60000 }
    );

    // Step 2: Security method — select "Password" (sometimes skipped if remembered)
    const hasSecurityMethodPage = await page.evaluate(
        () => !!document.querySelector('button[aria-label="Select Password."]')
    );
    if (hasSecurityMethodPage) {
        debug('[login] Security method page detected — clicking "Select Password"');
        await page.evaluate(() => document.querySelector('button[aria-label="Select Password."]')?.click());
        await page.waitForSelector(SELECTORS.passwordInput, { visible: true, timeout: 30000 });
    } else {
        debug('[login] Security method page skipped — password input already present');
    }

    // Step 3: Password
    await randomSleepDuration(debug, 1, 2);
    await page.type(SELECTORS.passwordInput, account.online_access_password, { delay: 100 });
    await randomSleepDuration(debug, 1, 2);

    debug('[login] Clicking Verify (password step)...');
    await page.evaluate(() => document.querySelector('button[type="submit"]')?.click());

    // Wait for redirect back to the Brighton portal (real cross-origin navigation here).
    debug('[login] Waiting for redirect back to cityofbrightonco.municipalonlinepayments.com...');
    await page.waitForFunction(
        () => window.location.hostname === 'cityofbrightonco.municipalonlinepayments.com',
        { timeout: 90000 }
    );
    debug(`[login] Successfully logged in as ${account.online_access_username} — at ${page.url()}`);
}

// ─── Navigate to Utility Billing dashboard ──────────────────────────────────

async function navigateToUtilities(page) {
    debug(`[nav] Navigating to ${UTILITIES_URL}`);
    await page.goto(UTILITIES_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(SELECTORS.accountCard, { timeout: 30000 });
    debug('[nav] On utilities dashboard');
}

// ─── Scrape all accounts for this login ──────────────────────────────────────

async function scrapeAllAccounts(page, loginAccount) {
    // Read each account's number + viewbill URL.
    // The "View bill" forge-button is a custom element with no direct href — clicking it
    // navigates via SPA router. To avoid relying on web-component internals, we read the
    // account numbers + nth-card index and click the matching forge-button per iteration.
    const accountsOnPage = await page.evaluate((cardSel, acctSel) => {
        const cards = Array.from(document.querySelectorAll(cardSel));
        return cards.map((card, idx) => {
            const acctEl = card.querySelector(acctSel);
            const acctMatch = (acctEl?.textContent || '').match(/(\d{4,})/);
            return {
                index: idx,
                acctNum: acctMatch ? acctMatch[1] : null,
            };
        }).filter(a => a.acctNum);
    }, SELECTORS.accountCard, SELECTORS.accountNumberInCard);

    debug(`[accounts] Found ${accountsOnPage.length} account cards: ${accountsOnPage.map(a => a.acctNum).join(', ')}`);

    let targetAccts = loginAccount.acct_nums || [];
    const accountsToScrape = targetAccts.length > 0
        ? accountsOnPage.filter(a => targetAccts.includes(a.acctNum))
        : accountsOnPage;

    debug(`[accounts] Will scrape ${accountsToScrape.length} accounts: ${accountsToScrape.map(a => a.acctNum).join(', ')}`);

    for (const acctInfo of accountsToScrape) {
        debug(`\n[${acctInfo.acctNum}] Starting scrape (card index ${acctInfo.index})...`);

        try {
            // Ensure we're back on the dashboard before each iteration
            if (!page.url().endsWith('/cityofbrightonco/utilities')) {
                debug(`[${acctInfo.acctNum}] Navigating back to dashboard...`);
                await page.goto(UTILITIES_URL, { waitUntil: 'networkidle2', timeout: 60000 });
                await page.waitForSelector(SELECTORS.accountCard, { timeout: 30000 });
                await randomSleepDuration(debug, 1, 2);
            }

            await scrapeAccount(page, acctInfo.acctNum, acctInfo.index);
        } catch (err) {
            debug(`[${acctInfo.acctNum}] Error:`, err.message);
            await savePuppeteerError({
                online_access_username: loginAccount.online_access_username,
                acct_num: acctInfo.acctNum,
            }, err);
        }

        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Scrape a single account ─────────────────────────────────────────────────

async function scrapeAccount(page, acctNum, cardIndex) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // Click "View bill" on the matching card. The card layout has multiple forge-buttons
    // ("View bill", "Account detail", "Transactions", "More") — we match by inner text.
    debug(`[${acctNum}] Clicking "View bill" on card index ${cardIndex}...`);
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 60000 }),
        page.evaluate((cardSel, idx) => {
            const card = document.querySelectorAll(cardSel)[idx];
            if (!card) throw new Error(`Card at index ${idx} not found`);
            const btns = Array.from(card.querySelectorAll('forge-button, button, a'));
            const viewBill = btns.find(b => (b.innerText || '').trim().toLowerCase() === 'view bill');
            if (!viewBill) throw new Error('"View bill" button not found in card');
            viewBill.click();
        }, SELECTORS.accountCard, cardIndex),
    ]);
    await randomSleepDuration(debug, 1, 2);

    // Wait for the view bill page (URL contains /viewbill/) and the Download link
    await page.waitForFunction(
        () => location.pathname.includes('/utilities/accounts/viewbill/'),
        { timeout: 30000 }
    );
    await page.waitForSelector(SELECTORS.downloadLink, { timeout: 30000 });

    // Read the Download link's href — format:
    //   /cityofbrightonco/utilities/accounts/bill/{ACCT}-{INTERNAL_ID}-{YYMMDD}.pdf?tranId=N
    const pdfHref = await page.$eval(SELECTORS.downloadLink, el => el.getAttribute('href'));
    debug(`[${acctNum}] PDF download href: ${pdfHref}`);

    if (!pdfHref) {
        debug(`[${acctNum}] No download href found — skipping`);
        return;
    }

    // Parse YYMMDD from the filename portion
    const dateMatch = pdfHref.match(/-(\d{6})\.pdf/);
    if (!dateMatch) {
        debug(`[${acctNum}] Could not parse bill date from href "${pdfHref}" — skipping`);
        return;
    }
    const yymmdd = dateMatch[1];
    const formattedDate = `20${yymmdd}`;  // YYMMDD → YYYYMMDD
    debug(`[${acctNum}] Parsed bill date: ${formattedDate}`);

    const billFileName = `${vendor}_${acctNum}_${formattedDate}.pdf`;
    const absoluteUrl = pdfHref.startsWith('http') ? pdfHref : `${BASE_URL}${pdfHref}`;

    await downloadBillPdf(page, acctNum, billFileName, absoluteUrl);
}

// ─── Download bill PDF ───────────────────────────────────────────────────────
//
// The Download link's href returns application/pdf directly when fetched with
// the session cookie. We fetch it in-page (cookies travel automatically),
// base64-encode the buffer, decode back to a Node Buffer, and write to disk.
// Verified: 200 OK, content-type application/pdf, ~180KB PDF starting with %PDF-1.4.

async function downloadBillPdf(page, acctNum, billFileName, pdfUrl) {
    debug(`[${acctNum}] Fetching PDF: ${pdfUrl}`);

    const result = await page.evaluate(async (url) => {
        const res = await fetch(url, { credentials: 'include' });
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return {
            status: res.status,
            contentType: res.headers.get('content-type'),
            size: ab.byteLength,
            firstBytes: String.fromCharCode(...bytes.slice(0, 8)),
            base64: btoa(binary),
        };
    }, pdfUrl);

    debug(`[${acctNum}] Fetch result: status=${result.status}, contentType=${result.contentType}, size=${result.size}, head="${result.firstBytes}"`);

    if (result.status !== 200) {
        debug(`[${acctNum}] PDF fetch failed with status ${result.status} — skipping`);
        return;
    }
    if (!result.firstBytes.startsWith('%PDF')) {
        debug(`[${acctNum}] Response does not look like a PDF (head="${result.firstBytes}") — skipping`);
        return;
    }
    if (result.size < 1000) {
        debug(`[${acctNum}] PDF too small (${result.size} bytes) — skipping`);
        return;
    }

    const buffer = Buffer.from(result.base64, 'base64');
    const filePath = path.join(browserHelper.__downloadPath, billFileName);
    await fs.writeFile(filePath, buffer);

    // Verify the file actually landed on disk
    const stat = await fs.stat(filePath);
    debug(`[${acctNum}] Saved: ${filePath} (${stat.size} bytes on disk)`);
}

main();

