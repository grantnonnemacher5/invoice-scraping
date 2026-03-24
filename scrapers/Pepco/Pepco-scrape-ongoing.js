require("dotenv").config()
const debug = require('debug')('ep-scraper:pepco');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const  fs = require("fs")
const fsPromises = require("fs").promises
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts,
    deleteFilesWithoutPrefix, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFileIfExists
} = require("../../helpers/scraperHelpers");
const path = require("path");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000,
    // headless: false
}

let loginDetails = {
    // Navigate directly to the login page — it redirects to Azure B2C (exeloncorp.com)
    // where #signInName and #password are shown together on one page
    initialUrl: 'https://secure.pepco.com/accounts/login',
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: 'button#next',
    // After login, we land on the LargeCustomerServices Angular dashboard which has app-root
    loginSuccessSelector: 'app-root',
    badCredentialsSelector: "#pageErrorLeft strong",
    invalidFormDataEntered: "#error-form-id",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    selectAccountUrl: 'https://secure.pepco.com/Pages/ChangeAccount.aspx',
    accountHistoryUrl: 'https://secure.pepco.com/MyAccount/MyBillUsage/Pages/Secure/AccountHistory.aspx',
    pageSizeSelector: 'select[name="changeAccountDT1_length"]',
    accountsApiPath: '/auth/accounts?',
    searchAccountInputSelector: '[type="search"]',
    nextPageSelector: '#changeAccountDT1_next:not(.disabled)',
    accountRowSelector: '[ng-click="viewPHIAccount(row, $event)"]',
    includeHiddenAccounts: false,
    includeHiddenAccountsSelector: '#chkBxShowHidden',
    recordNotFoundSelector: '.dataTables_empty',
    // New bill history selectors on AccountHistory.aspx
    viewBillSelector: 'a[ng-click*="downloadBill"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********', 'energy@highlandfleets.com']
const EXCLUDED_WEBSITES = ['https://portal.capturis.com/web//cihtm/cih.htm']
async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(140, {EXCLUDED_USERNAMES, EXCLUDED_WEBSITES, dateThreshold: 30});

    const savedFiles = fs.readdirSync(`./pdfs/${vendor}`)
    const savedAccounts = savedFiles.map(f => f.split("_")[1])
    debug(
        "Missed accounts",
        acctNums.filter(
            num => !savedAccounts.includes(num.replace(/ /ig, ""))
        )
    )
    debug("Expected accounts", acctNums)
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await openLoginPage();
            await browserHelper.logIn(loginDetails);

            // destroy chatbot if present
            browserHelper.page.on('domcontentloaded', async () => {
                await browserHelper.page.evaluate(() => {
                    const chatWidget = document.querySelector('.oda-chat-widget');
                    if (chatWidget) {
                        chatWidget.style.display = 'none';
                    }
                });
            });

            await scrapeGlobalAccount(browserHelper.page, account.acct_nums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }
    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, acctNums) {

    const baseError = {
        utility_company_scraper_id: 19,
        online_access_username: loginDetails.online_access_username,
    }
    debug(`[${loginDetails.online_access_username}] getting accounts numbers to scrape...`);

    let accountsToScrape = (await getAccountsNumbersToScrape(page))

    debug("Before filter", accountsToScrape)

    accountsToScrape = accountsToScrape.filter(acctFromPage => acctNums.map(num => num.replace(/[^\d]/g, "")).includes(`${acctFromPage.accountNumber}`));

    debug("After filter", accountsToScrape)

    debug(`[${loginDetails.online_access_username}] accounts numbers to scrape(${accountsToScrape.length})`, JSON.stringify(accountsToScrape));

    for (let i = 0; i < accountsToScrape.length; i++) {

        debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]...`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        if (!(await searchForAccountNumber(page, accountsToScrape[i].accountNumber))) {
            debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... account not found. skipping...`);
            continue;
        }
        try {
            debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... account found. scraping it...`);
            await openAccountBillsDetailsPage(page, accountsToScrape[i].accountNumber);

            await downloadBill(page, accountsToScrape[i].accountNumber);
            debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... DONE`);

        } catch(e) {
            debug(`[${loginDetails.online_access_username}] ERROR: error scraping account [${accountsToScrape[i].accountNumber}]`)
           await savePuppeteerError(baseError, e)
           await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
           await page.goto(dashboardSelectors.selectAccountUrl, {waitUntil: 'networkidle0'});
        }
    }
}

/** helpers **/

async function getAccountsNumbersToScrape(page) {

    let accountsFromApi = [];

    await page.goto(dashboardSelectors.selectAccountUrl, {waitUntil: 'networkidle0'});

    if (dashboardSelectors.includeHiddenAccounts) {
        await page.click(dashboardSelectors.includeHiddenAccountsSelector);
        await randomSleepDuration(debug);
    }

    // set display size to 100 to reduce back and forth requests
    const [, response] = await Promise.all(
        [
            page.select(dashboardSelectors.pageSizeSelector, '100'),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsApiPath) && response.status() === 200)
        ])

    const responseJson = await response.json();
    accountsFromApi.push(...responseJson.data);

    while (await page.$(dashboardSelectors.nextPageSelector)) {
        const [, response] = await Promise.all([
            page.click(dashboardSelectors.nextPageSelector),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsApiPath) && response.status() === 200)
        ]);
        const responseJson = await response.json();
        accountsFromApi.push(...responseJson.data);
        await randomSleepDuration(debug);
    }

    return accountsFromApi;
}

async function loadSelectAccountPageIfNeeded(page, accountNumber) {

    if (!page.url().includes('/Pages/ChangeAccount.aspx')) {
        debug(`[${loginDetails.online_access_username}][${accountNumber}] loading select account page...`);
        await page.goto(dashboardSelectors.selectAccountUrl, {waitUntil: 'networkidle0'});
        if (dashboardSelectors.includeHiddenAccounts) {
            debug(`[${loginDetails.online_access_username}][${accountNumber}] including hidden accounts...`);
            await page.click(dashboardSelectors.includeHiddenAccountsSelector);
        }
        await page.waitForSelector(dashboardSelectors.searchAccountInputSelector);
        debug(`[${loginDetails.online_access_username}][${accountNumber}] select account page loaded`);
    } else {
        await randomSleepDuration(debug);
        debug(`[${loginDetails.online_access_username}][${accountNumber}] making sure search input is empty...`);
        await page.evaluate((selector) => document.querySelector(selector).value = '', dashboardSelectors.searchAccountInputSelector);
        await randomSleepDuration(debug);
    }
}

async function searchForAccountNumber(page, accountNumber) {

    debug(`[${loginDetails.online_access_username}][${accountNumber}] searching...`);
    await loadSelectAccountPageIfNeeded(page, accountNumber);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] typing...`);

    await Promise.all([
        page.type(dashboardSelectors.searchAccountInputSelector, accountNumber),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsApiPath) && response.status() === 200)
    ]);

    await randomSleepDuration(debug);

    await page.waitForSelector([dashboardSelectors.accountRowSelector, dashboardSelectors.recordNotFoundSelector].join(), {visible: true});
    await randomSleepDuration(debug, 5, 10);

    return !(await page.$(dashboardSelectors.recordNotFoundSelector));
}

async function openAccountBillsDetailsPage(page, accountNumber) {

    debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking account row to select it...`);
    // Click the row to set it as the active account in the server session.
    // The navigation target may vary; we catch it and move on.
    await Promise.all([
        page.click(dashboardSelectors.accountRowSelector),
        page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30000 }).catch(() => {})
    ]);
    debug(`[${loginDetails.online_access_username}][${accountNumber}] account selected — navigating to Account History...`);

    // Navigate directly to the old-style AccountHistory page which still exists
    await page.goto(dashboardSelectors.accountHistoryUrl, { waitUntil: 'networkidle0' });

    // Wait for the "View Bill" links to render (AngularJS populates them async)
    await page.waitForSelector(dashboardSelectors.viewBillSelector, { visible: true, timeout: 30000 });
    debug(`[${loginDetails.online_access_username}][${accountNumber}] Account History loaded OK`);
}

async function openLoginPage() {
    debug(`[${loginDetails.online_access_username}] opening login page...`);
    const page = await browserHelper.getPage();
    // Navigate directly — secure.pepco.com/accounts/login redirects to Azure B2C
    // which presents #signInName and #password together on a single page
    await page.goto(loginDetails.initialUrl, { waitUntil: 'networkidle0' });
    await page.waitForSelector(loginDetails.usernameSelector);
    loginDetails.loginUrl = page.url();
    debug(`[${loginDetails.online_access_username}] login page ready at ${loginDetails.loginUrl}`);
}

async function downloadBill(page, accountNumber) {
    const downloadPath = browserHelper.__downloadPath;

    try {
        // Get bill date from the AngularJS scope of the first "View Bill" link.
        // date is in "MM/DD/YYYY" format.
        debug(`[${loginDetails.online_access_username}][${accountNumber}] reading bill date from scope...`);
        const billDate = await page.evaluate(() => {
            const el = document.querySelector('a[ng-click*="downloadBill"]');
            if (!el) return null;
            try {
                const scope = angular.element(el).scope();
                return scope && scope.group ? scope.group.date : null;
            } catch (e) {
                return null;
            }
        });

        if (!billDate) throw new Error(`[${accountNumber}] Could not read bill date from Angular scope`);

        // Convert "MM/DD/YYYY" → "YYYYMMDD"
        const [month, day, year] = billDate.split('/');
        const formattedInvoiceDate = `${year}${month.padStart(2, '0')}${day.padStart(2, '0')}`;
        debug(`[${loginDetails.online_access_username}][${accountNumber}] bill date: ${billDate} → ${formattedInvoiceDate}`);

        // Intercept window.open — downloadBill() fetches the PDF and opens a blob URL
        await page.evaluate(() => {
            window._pepco_blobUrl = null;
            const origOpen = window.open;
            window.open = function(url) {
                if (url && String(url).startsWith('blob:')) {
                    window._pepco_blobUrl = String(url);
                }
                // Don't actually open the tab
                return null;
            };
        });

        debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking View Bill...`);
        await page.evaluate(() => {
            document.querySelector('a[ng-click*="downloadBill"]').click();
        });

        // Wait for the blob URL to be captured
        await page.waitForFunction(() => !!window._pepco_blobUrl, { timeout: 30000, polling: 500 });

        // Fetch the blob (it lives in the page's memory) and convert to base64
        debug(`[${loginDetails.online_access_username}][${accountNumber}] fetching blob PDF...`);
        const pdfBase64 = await page.evaluate(async () => {
            const res = await fetch(window._pepco_blobUrl);
            if (!res.ok) throw new Error(`Blob fetch failed: HTTP ${res.status}`);
            const buf = await res.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let binary = '';
            const chunkSize = 8192;
            for (let i = 0; i < bytes.length; i += chunkSize)
                binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            return btoa(binary);
        });

        const buffer = Buffer.from(pdfBase64, 'base64');
        if (!buffer || buffer.length < 1000) {
            throw new Error(`PDF too small (${buffer?.length} bytes) for account ${accountNumber}`);
        }

        const targetFileName = `${vendor}_${accountNumber}_${formattedInvoiceDate}.pdf`;
        const finalFilePath = path.join(downloadPath, targetFileName);
        await fsPromises.writeFile(finalFilePath, buffer);
        debug(`[${loginDetails.online_access_username}][${accountNumber}] saved ${targetFileName} (${buffer.length} bytes)`);

        await randomSleepDuration(debug, 3, 6);
        return finalFilePath;

    } catch (error) {
        debug(`[${loginDetails.online_access_username}][${accountNumber}] downloadBill error: ${error.message}`);
        throw error;
    } finally {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
        await randomSleepDuration(debug);
    }
}

main()
