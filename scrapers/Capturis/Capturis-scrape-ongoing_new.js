require("dotenv").config()
const debug = require('debug')('ep-scraper:capturis');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    getCompanyNameFromFile,
    ensureFolderExists, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFileIfExists, randomSleepDuration,
    getAccounts, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers")
const path = require("path");
const fsPromise = require("fs").promises;
const db = require("../../data/dw-config");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 16,  //TODO: Update this,
    // headless: false
}

let loginDetails = {
    switchAccountSelectSelector: 'select[name="customer"]',
    submitSwitchAccountSelector: '[name="logingo"]',
    loginSuccessSelector: '[href*="javascript:CSVDownload"]',
    badCredentialsSelector: 'cih.htm?error=invalid',
    switchAccountPopupUrlSelector: 'goswitchboard()',
    switchAccountFormSelector: 'form[action="cihv.htm"]',
    capturisBaseUrl: 'https://portal.capturis.com/web//cihtm',
    capturisInvoiceBaseUrl: 'https://portal.capturis.com/web/',
    invoiceFileNameFromServer: 'civinv.pdf',
    // copied from capturis hive's card
}

const dashboardSelectors = {
    fromDateSelector: 'select[name="periodf"]',
    goButtonSelector: 'input.gobutton',
    invoiceTableRowSelector: 'tr.cellanybgcolor,tr.cellaltbgcolor',
    accountNumberInputSelector: 'input[name="acctno"]',
    billDetailsSelector: 'a[data-id="Bill_Detail"]',
    maxYearsBack: 5
}

function extractAccountNumber(inputString) {
    // Regex pattern: flexible for prefix variations, captures non-space/non-dot chars until optional dot
    const pattern = /Account ?#:\s*([^.\s]+)\.?/i;
    
    const match = inputString.match(pattern);
    if (match && match[1]) {
      return match[1].trim();  // Return the captured group, trimmed of any extraneous whitespace
    }
    
    return null;  // Return null if no match found
  }

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const customerNames = [ "Medstar Health", "Valley Health",]

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    const { uniqueAccounts, acctNums } = await getAccounts({
        online_access_url: "https://portal.capturis.com/web//cihtm/cih.htm"
    }, { dateThreshold: 31 });

    for (let account of uniqueAccounts.filter(acc => /capturis/.test(acc.online_access_url))) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        // Fetch all relevant accounts from DB
        const accounts = await db("utility_accounts")
            .where({ online_access_url: "https://portal.capturis.com/web//cihtm/cih.htm" })
            .whereIn("acct_num", acctNums);

        // Build mapping: locating instruction number → real acct_num
        const liToRealAcctNumMap = {};
        accounts.forEach(acc => {
            if (acc.locating_instructions) {
                const liNumber = extractAccountNumber(acc.locating_instructions);
                if (liNumber) {
                    liToRealAcctNumMap[liNumber] = acc.acct_num;
                }
            }
            // Also map the real acct_num to itself (fallback)
            liToRealAcctNumMap[acc.acct_num] = acc.acct_num;
        });

        loginDetails.liToRealAcctNumMap = liToRealAcctNumMap; // Attach map for use in scraping

        // Accounts in the DB that lack a locating_instructions value can't be attributed to a specific
        // Capturis customer, so we include them in every customer's search (preserves old behavior for
        // those rows). Accounts WITH locating_instructions are only searched under the customer their LI
        // mentions — this avoids searching Valley Health acct_nums under the Medstar session (and vice
        // versa), which could otherwise return a hit and get filed under the wrong real acct_num.
        const unattributedAcctNums = accounts
            .filter(acc => !acc.locating_instructions)
            .map(acc => acc.acct_num);

        for (let customerName of customerNames) {
            loginDetails.capturisAccountSelectName = customerName;

            // Accounts whose locating_instructions mentions this customer
            const accountsForCustomer = accounts.filter(acc =>
                acc.locating_instructions &&
                acc.locating_instructions.toLowerCase().includes(customerName.toLowerCase())
            );

            const liNumbersFromCustomer = accountsForCustomer
                .map(acc => extractAccountNumber(acc.locating_instructions))
                .filter(Boolean);

            const acctNumsForCustomer = accountsForCustomer.map(acc => acc.acct_num);

            // Search numbers = this customer's LI numbers + this customer's acct_nums + unattributed acct_nums
            const finalSearchNumbers = [...new Set([
                ...liNumbersFromCustomer,
                ...acctNumsForCustomer,
                ...unattributedAcctNums,
            ])];
            loginDetails.accountsNumbers = finalSearchNumbers;

            debug(`\n\n\n\n\n\n START: ===================================== ${vendor} | ${customerName} | ${loginDetails.online_access_username} ======================================================`);

            const baseError = {
                utility_company_scraper_id: 16,
                online_access_username: loginDetails.online_access_username,
            };

            try {
                await login(loginDetails);
                await scrapeGlobalAccount(account);
            } catch (err) {
                debug(err);
                await savePuppeteerError({ ...baseError, screenshots: browserHelper.screenshotLog }, err);
                debug("Error scraping account: (", loginDetails.online_access_username, ")", err);
            }

            await browserHelper.closeCurrentContext();
            debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        }
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(account) {

    debug(`Beginning to scrape accounts for accounts: ${ loginDetails.accountsNumbers}`)
    const page = await browserHelper.getPage();

    debug(`[${loginDetails.online_access_username}] - opening bill details page...`);
    await page.evaluate((selector) => {
        document.querySelector(selector).click();
    }, dashboardSelectors.billDetailsSelector);
    debug(`[${loginDetails.online_access_username}] - opened bill details page`);

    for (let searchNumber of loginDetails.accountsNumbers) {
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        await scrapeAccount(page, searchNumber);
        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
    }
}

async function scrapeAccount(page, searchNumber) {
    let monthsBack = 1;
    const normalizedSearchNumber = searchNumber.replace(/\s|-/g, '');

    // Resolve the real acct_num for filename using the map (fallback to searchNumber if not found)
    const realAcctNum = loginDetails.liToRealAcctNumMap[normalizedSearchNumber] || searchNumber;

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - starting scraping account... (real acct_num: ${realAcctNum})`);

    await page.waitForSelector(dashboardSelectors.fromDateSelector);
    await page.waitForSelector(dashboardSelectors.goButtonSelector);
    await page.waitForSelector(dashboardSelectors.accountNumberInputSelector);

    // Set the fromDate dropdown but DO NOT submit yet. Capturis doesn't issue a real navigation
    // when Go is clicked with an empty acctno (validation or in-place XHR update), and the old
    // flow's first goBackXMonth call was hanging waitForNavigation for 30s before throwing on
    // every account. We submit once below with both fromDate and acctno populated.
    await setFromDate(page, monthsBack);

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - typing account number...`);
    await page.evaluate(
        (selector, value) => { document.querySelector(selector).value = value; },
        dashboardSelectors.accountNumberInputSelector,
        normalizedSearchNumber
    );

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - clicking go button...`);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);

    await randomSleepDuration(debug);

    debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - searching for invoices...`);
    while (await page.$(dashboardSelectors.invoiceTableRowSelector) === null && monthsBack < dashboardSelectors.maxYearsBack) {
        monthsBack++;
        // pass the search number so the acctno input gets re-populated before the widened resubmit
        await goBackXMonth(page, monthsBack, normalizedSearchNumber);
    }

    const mostRecentInvoices = await page.$$(dashboardSelectors.invoiceTableRowSelector);
    if (!mostRecentInvoices.length) {
        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - No invoices found within the last ${dashboardSelectors.maxYearsBack} years.`);
        return;
    }

    for (const invoiceRow of mostRecentInvoices) {
        const invoiceDate = await invoiceRow.$eval('td:nth-child(7)', node =>
            node.innerText.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2")
        );
        const invoiceNumber = (await invoiceRow.$eval('td:nth-child(6)', node => node.innerText).catch(() => null)) ||
                              (await invoiceRow.$eval('td:nth-child(5)', node => node.innerText));

        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - Found invoice: ${invoiceNumber} | ${invoiceDate}`);

        // Use the REAL acct_num in the filename
        const targetBillFileName = `${vendor}_${realAcctNum}_${invoiceDate}_${invoiceNumber}.pdf`;

        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - Downloading invoice as ${targetBillFileName}...`);
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        // The PDF link's href is `javascript:popUp(<id>, '<relativeUrl>')`, which calls
        // window.open() and lets Chrome render the PDF inline in its viewer. With the
        // bundled Chromium-for-Testing the viewer was disabled, so the popup resolved to
        // a download; with native Chrome it stays inline and nothing is ever written to
        // disk. Pull the URL out of the href and fetch it from the page's authenticated
        // session instead — this bypasses Chrome's download flow entirely.
        const pdfUrl = await invoiceRow
            .$eval('td:nth-child(10) a', (a) => {
                const m = a.getAttribute('href')?.match(/popUp\(\d+,\s*['"]([^'"]+)['"]\s*\)/);
                if (!m) return null;
                return new URL(m[1], window.location.href).toString();
            })
            .catch(() => null);

        if (pdfUrl) {
            try {
                const pdfBase64 = await page.evaluate(async (url) => {
                    const r = await fetch(url, { credentials: 'include' });
                    if (!r.ok) throw new Error(`HTTP ${r.status} fetching PDF`);
                    const bytes = new Uint8Array(await r.arrayBuffer());
                    // Sanity-check magic bytes so we don't save an HTML error page as a .pdf
                    if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) {
                        const ct = r.headers.get('content-type') || '';
                        throw new Error(`Response is not a PDF (content-type=${ct})`);
                    }
                    let binary = '';
                    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
                    return btoa(binary);
                }, pdfUrl);

                await fsPromise.writeFile(
                    path.join(browserHelper.__downloadPath, targetBillFileName),
                    Buffer.from(pdfBase64, 'base64')
                );
            } catch (e) {
                console.log(`Error downloading invoice ${targetBillFileName}:`, e);
            }
        }

        await deleteFileIfExists(path.join(browserHelper.__downloadPath, loginDetails.invoiceFileNameFromServer));
        debug(`[${loginDetails.online_access_username}][${normalizedSearchNumber}] - invoice ${targetBillFileName} download finished.`);

        await randomSleepDuration(debug);
    }

    await closeUnFocusedPopup(page);
}

/** helpers **/

async function closeUnFocusedPopup(page) {
    // use evaluate to get newwindow object and close it.
    // `typeof` guard is required because `newwindow` may be undeclared in the page's
    // global scope — optional chaining (`newwindow?.close()`) only protects against
    // null/undefined values of a declared binding, not against an undeclared identifier
    // (which throws ReferenceError and aborts the whole customer run).
    await page.evaluate(() => {
        if (typeof newwindow !== 'undefined') newwindow?.close();
    });
}

async function goBackXYear(page, yearsBack = 1) {
    const year = new Date().getFullYear()
    const month = (new Date().getMonth() + 1).toString().padStart(2, '0');
    const fromDate = (year - yearsBack).toString() + month;

    debug(`yearsBack ${yearsBack} | fromDate: ${fromDate}`);
    await page.select(dashboardSelectors.fromDateSelector, fromDate);
    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);
    await randomSleepDuration(debug);
}

// Compute the YYYYMM fromDate value for N months back from today.
function fromDateForMonthsBack(monthsBack) {
    const currentDate = new Date();
    currentDate.setMonth(currentDate.getMonth() - monthsBack);
    const year = currentDate.getFullYear();
    const month = (currentDate.getMonth() + 1).toString().padStart(2, '0');
    return year.toString() + month;
}

// Just set the fromDate dropdown value. Does NOT submit the form. Use this when the form
// can't be submitted yet (e.g. acctno hasn't been typed) — Capturis validates the acctno
// client-side and silently no-ops otherwise, which hangs page.waitForNavigation.
async function setFromDate(page, monthsBack = 1) {
    const fromDate = fromDateForMonthsBack(monthsBack);
    debug(`setFromDate: monthsBack ${monthsBack} | fromDate: ${fromDate}`);
    await page.select(dashboardSelectors.fromDateSelector, fromDate);
}

async function goBackXMonth(page, monthsBack = 1, searchNumber = null) {
    const fromDate = fromDateForMonthsBack(monthsBack);

    debug(`monthsBack ${monthsBack} | fromDate: ${fromDate}${searchNumber ? ` | acctno: ${searchNumber}` : ''}`);
    await page.select(dashboardSelectors.fromDateSelector, fromDate);

    // IMPORTANT: Capturis appears to clear the account-number input when the form is resubmitted
    // with a different fromDate. If we don't re-populate it here, subsequent searches widen to ALL
    // accounts under the current customer and we end up tagging other accounts' bills with the
    // current `realAcctNum`. Re-type it on every resubmit when we know which account we're targeting.
    if (searchNumber !== null) {
        await page.evaluate(
            (selector, value) => { document.querySelector(selector).value = value; },
            dashboardSelectors.accountNumberInputSelector,
            searchNumber
        );
    }

    await Promise.all([
        page.click(dashboardSelectors.goButtonSelector),
        page.waitForNavigation()
    ]);
    await randomSleepDuration(debug);
}

async function login(loginDetails) {

    if (!loginDetails.capturisAccountSelectName) {
        throw new Error("capturisAccountSelectName is not set!");
    }
    debug(`[${loginDetails.online_access_username}]: Starting login process...`);
    const submitCredentialsResult = await submitLoginInformationAndGetSwitchAccountScreenUrl();
    if (!submitCredentialsResult?.success) {
        throw new Error(submitCredentialsResult.error || "Could not login to capturis!");
    }
    debug(`[${loginDetails.online_access_username}]: submitted login information successfully`);

    const switchAccountScreenUrl = submitCredentialsResult.switchAccountScreenUrl;
    debug(`[${loginDetails.online_access_username}]: Found popup url ${switchAccountScreenUrl}`)

    const page = await browserHelper.getNewPage();

    debug(`[${loginDetails.online_access_username}]: Navigating to switch account screen...`);
    const customers = await openSwitchAccountScreen(page, switchAccountScreenUrl);

    if (!customers.length) {
        throw new Error("no customers were found!");
    }

    debug(`[${loginDetails.online_access_username}]: Found ${customers.length} customers`, JSON.stringify(customers))
    // NOTE: we intentionally compare the hardcoded `capturisAccountSelectName` against the dropdown option's
    // trimmed `name`, and we require exactly one match. The previous `includes`-based match could silently
    // pick the wrong option when two options shared a prefix, and the `if (!customers)` guard was a no-op
    // (typo for `!customerToSelect`), which meant a completely absent customer would fall through to
    // `undefined.value` and eventually save bills under whatever customer was pre-selected.
    const targetName = loginDetails.capturisAccountSelectName?.trim().toLowerCase();
    const customerMatches = customers.filter((customer) => customer.name.trim().toLowerCase() === targetName);
    if (customerMatches.length === 0) {
        throw new Error(
            `Capturis customer "${loginDetails.capturisAccountSelectName}" not found in dropdown. ` +
            `Available: ${JSON.stringify(customers.map(c => c.name))}`
        );
    }
    if (customerMatches.length > 1) {
        throw new Error(
            `Capturis customer "${loginDetails.capturisAccountSelectName}" matched ${customerMatches.length} dropdown options; ` +
            `refusing to guess. Matches: ${JSON.stringify(customerMatches.map(c => c.name))}`
        );
    }
    const customerToSelect = customerMatches[0];

    await page.select(loginDetails.switchAccountSelectSelector, customerToSelect.value)
    await page.click(loginDetails.submitSwitchAccountSelector);
    await page.waitForSelector(loginDetails.loginSuccessSelector);

    debug(`[${loginDetails.online_access_username}]: Logged in successfully!`);

}

async function submitLoginInformationAndGetSwitchAccountScreenUrl() {

    const axios = require('axios');

    const data = new URLSearchParams();
    data.append('emailid', loginDetails.online_access_username);
    data.append('passwd', loginDetails.online_access_password);
    data.append('x', '41');
    data.append('y', '20');
    data.append('pref', '');
    data.append('ssize', '');

    const config = {
        method: 'post',
        url: `${loginDetails.capturisBaseUrl}/cihv.htm`,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': 'SERVERID=portal.capturis.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Referer': `${loginDetails.capturisBaseUrl}/cih.htm`
        },
        data: data
    };

    try {
        const response = await axios(config);
        const htmlResponse = response.data;
        if (htmlResponse.includes(loginDetails.badCredentialsSelector)) {
            throw new Error('Invalid Username or Password');
        }
        if (htmlResponse.includes(loginDetails.switchAccountPopupUrlSelector)) {
            const regex = /popup\('([^']+)'\)/;
            const match = htmlResponse.match(regex);

            if (match && match[1]) {
                const switchAccountScreenUrl = match[1];
                return {
                    success: true,
                    switchAccountScreenUrl: `${loginDetails.capturisBaseUrl}/${switchAccountScreenUrl}`,
                }
            }
            throw new Error(`unknown error: html #1 ${htmlResponse}`);

        }
        throw new Error(`unknown error: html #2 ${htmlResponse}`);
    } catch (e) {
        return {
            success: false,
            error: e.toString(),
        }
    }
}

async function openSwitchAccountScreen(page, popUpUrl) {

    try {
        await page.goto(popUpUrl);
    }
    catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error navigating to switch account screen: ${e.toString()}`);
    }
    await page.waitForSelector(loginDetails.switchAccountFormSelector);

    // find and remove the target="_blank" attribute from the form
    await page.evaluate((switchAccountFormSelector) => {
        document.querySelector(switchAccountFormSelector).removeAttribute('target');
    }, loginDetails.switchAccountFormSelector)

    // attach a listener to accept password expiry alert if it appears
    page.on('dialog', async dialog => {
        await dialog.accept();
    });

    return await page.evaluate((switchAccountSelectSelector) => {
        const options = Array.from(document.querySelectorAll(`${switchAccountSelectSelector} option`));
        return options.map(option => {
            return {
                name: option.textContent.trim(),
                value: option.value,
            }
        });
    }, loginDetails.switchAccountSelectSelector)
}

main()
