require("dotenv").config()
const debug = require('debug')('ep-scraper:orangeandrockland');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    getAccounts,
    getFileNameMatchingRegex
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

// utility_company_id = 991
const UTILITY_COMPANY_ID = 991;

// ─── Verified via Chrome inspection on 2026-03-20 ────────────────────────────
//
// Site: www.oru.com — same codebase as ConEdison (Sitecore/Maui)
// Auth: Cookie-based — same login selectors as ConEdison
//
// Login flow:
//   URL: https://www.oru.com/en/login
//   Same selectors as ConEdison (LoginEmail, LoginPassword, js-login-submit-button)
//   Security question: #form-login-mfa-code, button.js-device-submit-button
//   Success: .primary-nav-item__icon-logged-in appears in nav
//
// Account selection (key difference from ConEdison — no third-party dashboard):
//   All accounts under one login (aweingartner@lch.younglife.org)
//   1. Hover over button.js-nav-button-account-selector (upper-right nav bar)
//      → Opens CSS hover dropdown in .primary-nav-item__links
//   2. Type stripped account number (no dashes/spaces) into
//      .primary-nav-item__links .js-text-search-input via native events
//   3. Use page.mouse.click() on matching li.account-dropdown-logged-in__option
//      (JS .click() does not trigger account switching; physical mouse event required)
//   4. Wait for navigation back to account page
//
// Bill download (same as ConEdison):
//   URL: https://www.oru.com/en/accounts-billing/my-account
//   1. Wait for [data-module="ViewCurrentBill"]
//   2. Read data-bill-date → YYYYMMDD
//   3. Click a.js-bill-link → downloads UUID-named PDF
//   4. Rename to OrangeAndRockland_{acctNum}_{YYYYMMDD}.pdf

const MY_ACCOUNT_URL = "https://www.oru.com/en/accounts-billing/my-account";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __waitForSelectorVisible: undefined,
    __postSubmitWaitOptions: 30 * 1000,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 991,
    // headless: false,
    userDataDir: `${process.cwd()}\\chrome-data-dir`,
    args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
};

let loginDetails = {
    loginUrl: 'https://www.oru.com/en/login',
    usernameSelector: "input[name*='LoginEmail']",
    passwordSelector: "input[name*='LoginPassword']",
    loginButtonSelector: 'button.js-login-submit-button',
    securityQuestionSelector: "p.js-new-device-intro",
    securityQuestionAnswerSelector: "#form-login-mfa-code",
    securityQuestionSubmitSelector: "button.js-device-submit-button",
    badSecurityQuestionSelector: ".js-login-new-device-error-msg",
    loginSuccessSelector: '.primary-nav-item__icon-logged-in',
    badCredentialsSelector: ".js-login-error-msg",
    invalidFormDataEntered: "#form-login-email-error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    online_access_security_question_answer: "Olive",
};

const downloadedFileRegex = new RegExp(/^[0-9a-z]{8}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{12}\.pdf$/);

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    // dateThreshold: 33 — same as ConEdison (new bills can initially link to prior bill)
    const { uniqueAccounts, acctNums } = await getAccounts(UTILITY_COMPANY_ID, { dateThreshold: 30 });

    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 991,
            online_access_username: account.online_access_username
        };
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\n\n\n\n\n START: ===== ${vendor} | ${loginDetails.online_access_username} =====`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeLogin(browserHelper.page, acctNums);
        } catch (err) {
            debug("Error scraping account:", loginDetails.online_access_username, err);
            await savePuppeteerError(baseError, err);
        }

        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

// ─── Process all accounts for one login ───────────────────────────────────────
async function scrapeLogin(page, acctNums) {
    for (const acctNum of acctNums) {
        debug(`Processing account: ${acctNum}`);
        try {
            await selectAccount(page, acctNum);
            await scrapeAccount(page, acctNum);
        } catch (err) {
            debug(`[${acctNum}] Error:`, err.message);
            await savePuppeteerError({ acct_num: acctNum }, err);
        }
        await randomSleepDuration(debug, 2, 4);
    }
}

// ─── Select an account via the nav hover dropdown ─────────────────────────────
// Hovers over button.js-nav-button-account-selector to open the CSS dropdown,
// types the stripped account number into the search field (native events required
// to trigger JS filtering), then physically clicks the matching account item via
// page.mouse.click() — JS element.click() alone does not trigger account switching.
async function selectAccount(page, acctNum) {
    const searchNum = acctNum.replace(/[\s-]/g, '');
    debug(`[${acctNum}] Selecting account (search: "${searchNum}")...`);

    // Hover to trigger the CSS :hover dropdown
    await page.hover('button.js-nav-button-account-selector');
    await page.waitForSelector('.primary-nav-item__links .js-text-search-input', { visible: true, timeout: 10000 });
    await randomSleepDuration(debug, 0.5, 1);

    // Clear and fill the search input via native setter — required to trigger JS filtering
    await page.evaluate((searchText) => {
        const input = document.querySelector('.primary-nav-item__links .js-text-search-input');
        if (!input) return;
        input.focus();
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        nativeSetter.call(input, searchText);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
    }, searchNum);

    await randomSleepDuration(debug, 1, 2);

    // After typing, the site's JS filter hides non-matching items.
    // Click the first item with a non-zero bounding rect (i.e. not hidden by the filter).
    // We trust the site's own filtering to narrow to the correct account — no need to
    // re-match by text, which is fragile because items display addresses, not account numbers.
    const itemRect = await page.evaluate(() => {
        const items = Array.from(
            document.querySelectorAll('.primary-nav-item__links li.account-dropdown-logged-in__option')
        );
        const visible = items.find(li => {
            const rect = li.getBoundingClientRect();
            return rect.height > 0 && rect.width > 0;
        });
        if (!visible) return null;
        const rect = visible.getBoundingClientRect();
        return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            text: visible.textContent.trim().substring(0, 80)
        };
    });

    if (!itemRect) {
        throw new Error(`[${acctNum}] No visible account item found after filtering for "${searchNum}"`);
    }
    debug(`[${acctNum}] Clicking: "${itemRect.text}" at (${Math.round(itemRect.x)}, ${Math.round(itemRect.y)})`);

    // Physical mouse event — CSS :hover dropdown stays open while cursor is inside the menu
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {}),
        page.mouse.click(itemRect.x, itemRect.y)
    ]);

    await randomSleepDuration(debug, 2, 3);
    debug(`[${acctNum}] Account selected`);
}

// ─── Download the current bill for the selected account ───────────────────────
async function scrapeAccount(page, acctNum) {
    debug(`[${acctNum}] Navigating to My Account...`);
    await page.goto(MY_ACCOUNT_URL, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-module="ViewCurrentBill"]');

    // data-bill-date is set asynchronously after the element renders — wait for it
    debug(`[${acctNum}] Waiting for invoice date to load...`);
    await page.waitForFunction(
        () => {
            const el = document.querySelector('[data-module="ViewCurrentBill"]');
            return el && el.getAttribute('data-bill-date');
        },
        { timeout: 30000 }
    );

    debug(`[${acctNum}] Getting invoice date...`);
    const invoiceDate = await page.evaluate(() => {
        const el = document.querySelector('[data-module="ViewCurrentBill"]');
        const date = el ? el.getAttribute('data-bill-date') : null;
        return date ? date.replace(/-/g, '') : null;
    });

    if (!invoiceDate) {
        debug(`[${acctNum}] No invoice date found — skipping`);
        return;
    }
    debug(`[${acctNum}] Invoice date: ${invoiceDate}`);

    await randomSleepDuration(debug, 2, 3);

    const downloadBillAnchor = await page.$('a.js-bill-link');
    if (!downloadBillAnchor) {
        debug(`[${acctNum}] No bill link found — skipping`);
        return;
    }

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    debug(`[${acctNum}] Clicking View Bill...`);
    downloadBillAnchor.click();

    // ORU/ConEdison bill generation is slow — wait before polling for the file
    await randomSleepDuration(debug, 120, 180);

    debug(`[${acctNum}] Waiting for download to complete...`);
    await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileRegex]);
    await randomSleepDuration(debug, 10, 15);

    debug(`[${acctNum}] Bill downloaded`);

    const targetFileName = `${vendor}_${acctNum}_${invoiceDate}.pdf`;
    const downloadedFileName = await getFileNameMatchingRegex(browserHelper.__downloadPath, downloadedFileRegex);

    await randomSleepDuration(debug, 10, 15);
    if (downloadedFileName) {
        debug(`Renaming: ${downloadedFileName} → ${targetFileName}`);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, downloadedFileName);
    }

    await randomSleepDuration(debug, 10, 15);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    debug(`[${acctNum}] Done`);
}

main()
