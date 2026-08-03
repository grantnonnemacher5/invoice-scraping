require("dotenv").config()
const debug = require('debug')('ep-scraper:dewa');
const path = require('path');
const { promises: fs } = require('fs');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// ─── Config ───────────────────────────────────────────────────────────────────

// TODO: replace with the actual DEWA utility_company_id from the database
const UTILITY_COMPANY_ID = 1086;

const BILLS_PAGE_URL = 'https://www.dewa.gov.ae/en/consumer/my-account/bills-and-payments/transaction-history';

// ─── Site structure (verified via Chrome inspection 2026-03-29) ───────────────
//
// Login:
//   URL: https://www.dewa.gov.ae/en/consumer/my-account/login
//   Form id: #consumerForm  (action: /consumer/my-account/login, method: POST)
//   1. Fill #form-field-login-main-username  (name="Username", type="text")
//   2. Fill #form-field-login-main-password  (type="password")
//   3. Click #loginButton                    (type="submit", text: "Sign in")
//   4. Success: redirects to /en/consumer/my-account/dashboard
//      Success indicator: a.m12-myaccount__loggedin (logged-in username link in header)
//   Error indicator: .form-field__messages p (inline field error text)
//
// Bills page flow:
//   URL: https://www.dewa.gov.ae/en/consumer/my-account/bills-and-payments/transaction-history
//   1. Click "Select an account" trigger button: .m43-accountsel__selected
//      → Opens modal #modal_acc-sel-1
//      → Account list in #m43-account-list
//      → Radio inputs:           input.form-field__input--radio (ordered 0, 1, 2…)
//      → Matching account nums:  input.textAccountNumber        (same order)
//   2. Wait a few seconds for accounts to load
//   3. Click the radio for the target account (matched by value of textAccountNumber)
//   4. Click OK:  #modal_acc-sel-1 .m39-modal__footer button.button--primary
//   5. Wait for payment history to refresh
//   6. Find the first card that has an invoice number:
//        container: .m82-payment-history--cardrow
//        date:      .m82-payment-history--card_date    ("28 Feb 2026")
//        invoice:   .m82-payment-history--card_invoice ("Invoice: 101680408338")
//        download:  a[href*="/api/billdownloads/account/"] within that card
//   7. Click the download link → browser downloads the PDF
//   8. Rename to: DEWA_{acctNum}_{YYYYMMDD}.pdf

// ─── Puppeteer options ────────────────────────────────────────────────────────

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    headless: false,
};

const loginDetails = {
    loginUrl: 'https://www.dewa.gov.ae/en/consumer/my-account/login',
    // Selectors verified live against https://www.dewa.gov.ae/en/consumer/my-account/login
    usernameSelector:      '#form-field-login-main-username',  // input[name="Username"]
    passwordSelector:      '#form-field-login-main-password',  // input[type="password"]
    loginButtonSelector:   '#loginButton',                     // button type="submit", text "Sign in"
    loginSuccessSelector:  'a.m12-myaccount__loggedin',        // header username link, only present when authenticated
    badCredentialsSelector: '.form-field__messages p',         // inline field error messages
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID);
    debug(`${acctNums.length} account numbers to process:`, acctNums);

    for (const loginAccount of uniqueAccounts) {
        loginDetails.online_access_username = loginAccount.online_access_username;
        loginDetails.online_access_password = loginAccount.online_access_password;

        const loginAcctNums = (loginAccount.acct_nums || []).map(String);

        debug(`\n\n\nSTART ═══ ${vendor} | ${loginAccount.online_access_username} (${loginAcctNums.length} accounts) ═══`);

        if (!loginAcctNums.length) {
            debug('No accounts needing bills for this login — skipping');
            continue;
        }

        const baseError = {
            utility_company_scraper_id: UTILITY_COMPANY_ID,
            online_access_username: loginAccount.online_access_username,
        };

        try {
            await browserHelper.logIn(loginDetails);
            debug(`[${loginAccount.online_access_username}] Logged in successfully`);
            await scrapeAllAccounts(browserHelper.page, loginAcctNums, loginAccount.online_access_username);
        } catch (err) {
            debug(`[${loginAccount.online_access_username}] Fatal error:`, err);
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END ═══ ${vendor} | ${loginAccount.online_access_username} ═══\n`);
        await randomSleepDuration(debug, 3, 6);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Scrape all accounts for one login session ────────────────────────────────

async function scrapeAllAccounts(page, acctNums, username) {
    debug(`[${username}] Navigating to bills page`);
    await page.goto(BILLS_PAGE_URL, { waitUntil: 'networkidle2', timeout: 90_000 });
    await randomSleepDuration(debug, 3, 5);

    // Confirm the "Select an account" trigger is present before iterating
    await page.waitForSelector('.m43-accountsel__selected', { visible: true, timeout: 30_000 });
    debug(`[${username}] Bills page ready`);

    for (const acctNum of acctNums) {
        debug(`[${username}] Processing account: ${acctNum}`);
        try {
            await scrapeAccount(page, acctNum, username);
        } catch (err) {
            debug(`[${username}][${acctNum}] Error:`, err.message);
            await savePuppeteerError(
                { utility_company_scraper_id: UTILITY_COMPANY_ID, online_access_username: username, acct_num: acctNum },
                err
            );
        }
        await randomSleepDuration(debug, 3, 6);
    }
}

// ─── Scrape one account ───────────────────────────────────────────────────────

async function scrapeAccount(page, acctNum, username) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    // ── 1. Open the "Select an account" modal ─────────────────────────────────
    debug(`[${username}][${acctNum}] Opening account selector modal`);
    await page.evaluate(() => {
        document.querySelector('.m43-accountsel__selected').click();
    });

    // Wait for the account radio buttons to appear in the modal, then add extra
    // seconds as the flow requires ("wait for load to complete + a few seconds")
    await page.waitForSelector('#m43-account-list input.form-field__input--radio', {
        visible: true,
        timeout: 20_000,
    });
    await randomSleepDuration(debug, 3, 5);

    // ── 2. Select the radio button matching this account number ───────────────
    debug(`[${username}][${acctNum}] Selecting account in modal`);
    const selected = await page.evaluate((targetAcctNum) => {
        // input.textAccountNumber hidden fields are in the same positional order
        // as the radio buttons – find the index and click the matching radio.
        const hiddenInputs = Array.from(document.querySelectorAll('input.textAccountNumber'));
        const idx = hiddenInputs.findIndex(inp => inp.value === targetAcctNum);
        if (idx === -1) return false;

        const radios = Array.from(
            document.querySelectorAll('#m43-account-list input.form-field__input--radio')
        );
        const radio = radios[idx];
        if (!radio) return false;

        radio.click();
        return true;
    }, acctNum);

    if (!selected) {
        debug(`[${username}][${acctNum}] Account not found in modal — closing and skipping`);
        await page.evaluate(() => {
            const closeBtn = document.querySelector('#modal_acc-sel-1 .m39-modal__button--close');
            if (closeBtn) closeBtn.click();
        });
        return;
    }

    // ── 3. Click OK ───────────────────────────────────────────────────────────
    await randomSleepDuration(debug, 1, 2);
    debug(`[${username}][${acctNum}] Clicking OK`);
    await page.evaluate(() => {
        document.querySelector(
            '#modal_acc-sel-1 .m39-modal__footer button.button--primary'
        ).click();
    });

    // Give the page time to reload the payment-history section via AJAX
    await randomSleepDuration(debug, 4, 6);
    await page.waitForSelector('.m82-payment-history--cardrow', { timeout: 30_000 });
    await randomSleepDuration(debug, 2, 3);

    // ── 4. Find the most recent invoice card ─────────────────────────────────
    // The page interleaves payment cards and invoice cards inside .m82-payment-history--card
    // elements. Invoice cards have a .m82-payment-history--card_invoice child and a
    // /api/billdownloads/account/ link. Payment cards link to /payment-receipt instead.
    debug(`[${username}][${acctNum}] Finding most recent invoice card`);
    const billInfo = await page.evaluate(() => {
        const allCards = Array.from(document.querySelectorAll('.m82-payment-history--card'));
        for (const card of allCards) {
            // Invoice cards have this element; payment cards do not
            const invoiceEl = card.querySelector('.m82-payment-history--card_invoice');
            if (!invoiceEl) continue;

            const dlLink = card.querySelector('a[href*="/api/billdownloads/account/"]');
            if (!dlLink) continue;

            const dateEl = card.querySelector('.m82-payment-history--card_date');
            return {
                dateText:     dateEl ? dateEl.textContent.trim() : '',
                invoiceText:  invoiceEl.textContent.trim(),
                downloadHref: dlLink.getAttribute('href'),
            };
        }
        return null;
    });

    if (!billInfo) {
        debug(`[${username}][${acctNum}] No bill card found — skipping`);
        return;
    }

    const dateFormatted  = formatBillDate(billInfo.dateText);      // "28 Feb 2026" → "20260228"
    const targetFileName = `${vendor}_${acctNum}_${dateFormatted}.pdf`;
    debug(`[${username}][${acctNum}] Bill: ${billInfo.invoiceText} (${billInfo.dateText}) → ${targetFileName}`);

    // ── 5. Fetch PDF via browser fetch (carries session cookies) and save ────
    // The synthetic anchor / Page.setDownloadBehavior approach is unreliable for
    // this site. Instead we use the page's own fetch() so session cookies are
    // sent automatically, then write the bytes straight to disk from Node.
    const fullDownloadUrl = `https://www.dewa.gov.ae${billInfo.downloadHref}`;
    debug(`[${username}][${acctNum}] Downloading: ${fullDownloadUrl}`);

    const base64Pdf = await page.evaluate(async (url) => {
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }, fullDownloadUrl);

    const destPath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(destPath, Buffer.from(base64Pdf, 'base64'));
    debug(`[${username}][${acctNum}] ✓ Saved: ${targetFileName}`);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Converts a DEWA bill date string to YYYYMMDD.
 * "28 Feb 2026" → "20260228"
 * "10 Mar 2026" → "20260310"
 */
function formatBillDate(dateStr) {
    const monthMap = {
        Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
        Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
    };
    const parts = dateStr.trim().split(/\s+/);
    if (parts.length !== 3) {
        debug(`formatBillDate: unexpected format "${dateStr}" — using raw string`);
        return dateStr.replace(/\s+/g, '');
    }
    const [day, mon, year] = parts;
    const mm = monthMap[mon];
    if (!mm) {
        debug(`formatBillDate: unknown month "${mon}" — using raw string`);
        return dateStr.replace(/\s+/g, '');
    }
    return `${year}${mm}${day.padStart(2, '0')}`;
}

main();