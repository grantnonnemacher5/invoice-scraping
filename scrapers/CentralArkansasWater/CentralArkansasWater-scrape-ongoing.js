require("dotenv").config()
const debug = require('debug')('ep-scraper:centralarkansaswater');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const fs = require("fs").promises;
const path = require("path");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 0,
    headless: false,
}

let loginDetails = {
    loginUrl: "https://myaccount.carkw.com/css/public/login/form",
    usernameSelector: "#username",
    passwordSelector: "#password",
    loginButtonSelector: "input#submit",
    loginSuccessSelector: "a[href*='getAccount']",
    badCredentialsSelector: ".alert-danger, .error-message",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(220, {});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await browserHelper.getPage();
            await browserHelper.logIn(loginDetails);
            await scrapeAllAccounts(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
            debug("Error scraping login:", loginDetails.online_access_username, err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeAllAccounts(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    for (let acctNum of account.acct_nums) {
        debug(`[${acctNum}]: Starting...`);
        try {
            await scrapeAccount(page, acctNum);
            await randomSleepDuration(debug);
        } catch (err) {
            debug(`[${acctNum}]: Error scraping:`, err);
        }
    }
}

async function scrapeAccount(page, acctNum) {
    // Must be on the account list page. Click the account link — the server
    // uses the click to set the session's active account, which determines
    // which bill /css/billPrint/retrieve/currentBill serves.
    await page.waitForSelector(`a[href*="getAccount/${acctNum}"]`, { timeout: 30000 });
    await randomSleepDuration(debug);

    const [response] = await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 }),
        page.evaluate((acctNum) => {
            document.querySelector(`a[href*="getAccount/${acctNum}"]`).click();
        }, acctNum),
    ]);

    await page.waitForSelector('span.labelSpan', { timeout: 30000 });

    // Verify we landed on the right account
    const landedAcct = await page.evaluate(() => {
        const spans = Array.from(document.querySelectorAll('span.labelSpan'));
        const s = spans.find(s => s.textContent.includes('Account Number'));
        return s?.nextElementSibling?.textContent?.trim() ?? null;
    });
    debug(`[${acctNum}]: Landed on account: ${landedAcct}`);
    if (landedAcct && landedAcct !== acctNum) {
        debug(`[${acctNum}]: WARNING — session shows ${landedAcct}, expected ${acctNum}`);
    }

    // Extract Bill Due Date from the labelSpan/sibling pattern:
    // <p><span class="labelSpan"> Bill Due Date:</span><span> 04/07/2026</span></p>
    const billDueDateRaw = await page.evaluate(() => {
        const spans = Array.from(document.querySelectorAll('span.labelSpan'));
        const dueDateSpan = spans.find(s => s.textContent.includes('Bill Due Date'));
        if (!dueDateSpan) return null;
        return dueDateSpan.nextElementSibling?.textContent?.trim() ?? null;
    });

    if (!billDueDateRaw) {
        debug(`[${acctNum}]: No bill due date found — skipping`);
        await returnToAccountList(page, acctNum);
        return;
    }
    debug(`[${acctNum}]: Bill due date raw: "${billDueDateRaw}"`);

    // Parse MM/DD/YYYY → YYYYMMDD
    const dateMatch = billDueDateRaw.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!dateMatch) {
        debug(`[${acctNum}]: Could not parse date "${billDueDateRaw}" — skipping`);
        await returnToAccountList(page, acctNum);
        return;
    }
    const [, month, day, year] = dateMatch;
    const billDate = `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
    debug(`[${acctNum}]: Bill date: ${billDate}`);

    const billFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, billFileName);

    // "View your current bill" is target="_blank" — use fetch() within the page
    // so the session cookie is included and no popup tab is needed.
    const base64 = await page.evaluate(async () => {
        const res = await fetch('/css/billPrint/retrieve/currentBill');
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    });

    const buffer = Buffer.from(base64, 'base64');
    if (!buffer || buffer.length < 1000) {
        debug(`[${acctNum}]: PDF buffer too small (${buffer?.length} bytes) — skipping`);
        await returnToAccountList(page, acctNum);
        return;
    }

    await fs.writeFile(filePath, buffer);
    debug(`[${acctNum}]: Saved ${billFileName} (${buffer.length} bytes)`);

    await returnToAccountList(page, acctNum);
}

async function returnToAccountList(page, acctNum) {
    // Click the "Account List" sidebar link to get back to the full account list.
    // The full list (with all account links) must be present before the next iteration.
    await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 }),
        page.evaluate(() => {
            document.querySelector('a[href*="accountList"]').click();
        }),
    ]);
    debug(`[${acctNum}]: Returned to account list`);
}

main()
