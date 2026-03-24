require("dotenv").config()
const debug = require('debug')('ep-scraper:boroughofephrata');
const db = require("../../data/dw-config")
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
    loginUrl: "https://ephrataboro.merchanttransact.com/Login",
    usernameSelector: "#Username",
    passwordSelector: "#Password",
    loginButtonSelector: "#submit-button",
    loginSuccessSelector: "select#identityId",
    badCredentialsSelector: "#notarealselector",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const { uniqueAccounts } = await getAccounts(1354, {});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\nSTART: ===== ${vendor} | ${loginDetails.online_access_username} =====`);
        const baseError = {
            utility_company_scraper_id: 0,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await browserHelper.getPage()
            await browserHelper.page.setViewport({
                width: 1920,
                height: 1000,
                deviceScaleFactor: 2
            })
            await browserHelper.logIn(loginDetails);
            const page = browserHelper.page;
            // Suppress window.print() so navigating to /Print doesn't open a dialog
            await page.evaluateOnNewDocument(() => {
                window.print = () => {};
            });
            await scrapeAllAccounts(page, account);
        } catch (err) {
            await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
            debug("Error scraping account:", loginDetails.online_access_username, err);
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
            await switchToAccount(page, acctNum);
            await randomSleepDuration(debug);
            await scrapeAccount(page, acctNum);
        } catch (err) {
            debug(`[${acctNum}]: Error scraping:`, err);
        }
    }
}

/**
 * Selects the given account number in the top-right identityId dropdown,
 * which fires changeAccount('/api/AccountChange', this) and navigates to /secure/Home.
 */
async function switchToAccount(page, acctNum) {
    debug(`[${acctNum}]: Switching account via dropdown...`);

    // Log available options to help debug any mismatches
    const availableOptions = await page.evaluate(() => {
        const select = document.querySelector('select#identityId');
        if (!select) return null;
        return Array.from(select.options).map(o => ({ value: o.value, text: o.text.trim() }));
    });
    debug(`[${acctNum}]: Available dropdown options:`, JSON.stringify(availableOptions));

    const navPromise = page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 90000 });

    const switched = await page.evaluate((targetAcctNum) => {
        const select = document.querySelector('select#identityId');
        if (!select) return { ok: false, reason: 'no select#identityId found' };

        // Match option whose text or value contains the account number
        const option = Array.from(select.options).find(o =>
            o.text.includes(targetAcctNum) || o.value.includes(targetAcctNum)
        );
        if (!option) {
            return { ok: false, reason: `no option matching "${targetAcctNum}"` };
        }

        if (select.value === option.value) {
            // Already on this account — no navigation will happen
            return { ok: true, alreadySelected: true };
        }

        select.value = option.value;
        const event = new Event('change', { bubbles: true });
        select.dispatchEvent(event);
        return { ok: true, alreadySelected: false };
    }, acctNum);

    if (!switched || !switched.ok) {
        navPromise.catch(() => {});  // prevent unhandled rejection
        throw new Error(`Could not switch to account ${acctNum}: ${switched ? switched.reason : 'evaluate returned null'}`);
    }

    if (switched.alreadySelected) {
        debug(`[${acctNum}]: Already on this account, skipping navigation wait`);
        navPromise.catch(() => {});  // prevent unhandled rejection
    } else {
        await navPromise;
        debug(`[${acctNum}]: Switched — now at ${page.url()}`);
    }
}

/**
 * Navigates to the bill page, extracts billing date, then prints to PDF.
 */
async function scrapeAccount(page, acctNum) {
    // 1. Load the My Bill page to extract the billing date
    await page.goto('https://ephrataboro.merchanttransact.com/secure/MyBill', {
        waitUntil: 'networkidle0',
        timeout: 90000,
    });
    await randomSleepDuration(debug);

    // Billing date is inside a div whose cp-text-caption child reads "Billing Date"
    // The parent's innerText is e.g. "Billing Date\n3/17/2026"
    const billingDateRaw = await page.evaluate(() => {
        const captions = Array.from(document.querySelectorAll('div.cp-text-caption'));
        const billingCaption = captions.find(el => el.innerText.trim().toUpperCase() === 'BILLING DATE');
        if (!billingCaption) return null;
        const parent = billingCaption.parentElement;
        const lines = parent.innerText.trim().split('\n').map(l => l.trim()).filter(Boolean);
        // lines[0] = "Billing Date", lines[1] = "3/17/2026"
        return lines.length >= 2 ? lines[1] : null;
    });

    if (!billingDateRaw) {
        debug(`[${acctNum}]: No billing date found on My Bill page — skipping`);
        return;
    }
    debug(`[${acctNum}]: Billing date raw: "${billingDateRaw}"`);

    // Parse M/D/YYYY → YYYYMMDD
    const dateMatch = billingDateRaw.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!dateMatch) {
        debug(`[${acctNum}]: Could not parse billing date "${billingDateRaw}" — skipping`);
        return;
    }
    const [, month, day, year] = dateMatch;
    const billingDate = `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
    debug(`[${acctNum}]: Billing date parsed: ${billingDate}`);

    const billFileName = `${vendor}_${acctNum}_${billingDate}.pdf`;
    const filePath = path.join(browserHelper.__downloadPath, billFileName);

    // 2. Navigate to the print view (window.print is suppressed via evaluateOnNewDocument)
    await page.goto('https://ephrataboro.merchanttransact.com/secure/MyBill/Print', {
        waitUntil: 'networkidle0',
        timeout: 90000,
    });
    await randomSleepDuration(debug);

    // 3. Generate PDF via CDP — works regardless of headless/headed mode
    const pdfData = await page._client().send('Page.printToPDF', {
        paperWidth: 8.5,
        paperHeight: 11,
        marginTop: 0.4,
        marginBottom: 0.4,
        marginLeft: 0.4,
        marginRight: 0.4,
        printBackground: true,
    });

    const buffer = Buffer.from(pdfData.data, 'base64');
    if (!buffer || buffer.length < 1000) {
        debug(`[${acctNum}]: PDF buffer too small (${buffer?.length} bytes) — skipping`);
        return;
    }

    await fs.writeFile(filePath, buffer);
    debug(`[${acctNum}]: Saved ${billFileName} (${buffer.length} bytes)`);

    // Return to home so select#identityId is available for the next account switch
    await page.goto('https://ephrataboro.merchanttransact.com/secure/home', {
        waitUntil: 'networkidle0',
        timeout: 90000,
    });
}

main()
