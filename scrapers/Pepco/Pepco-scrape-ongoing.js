require("dotenv").config()
const debug = require('debug')('ep-scraper:pepco');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix, waitUntilFilesExist, ensureFileIsSavedWithCorrectName, deleteFileIfExists
} = require("../../helpers/scraperHelpers");
const path = require("path");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 120 * 1000,
    defaultTimeout: 120 * 1000
}

let loginDetails = {
    initialUrl: 'https://www.pepco.com/Pages/default.aspx',
    logInLinkSelector: '#b2cLoginSignInBtn',
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: 'button#next',
    loginSuccessSelector: '[aria-label="Sign Out"]',
    badCredentialsSelector: "#pageErrorLeft strong",
    invalidFormDataEntered: "#error-form-id",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    selectAccountUrl: 'https://secure.pepco.com/Pages/ChangeAccount.aspx',
    pageSizeSelector: 'select[name="changeAccountDT1_length"]',
    accountsApiPath: '/auth/accounts?',
    searchAccountInputSelector: '[type="search"]',
    nextPageSelector: '#changeAccountDT1_next:not(.disabled)',
    accountRowSelector: '[ng-click="viewPHIAccount(row, $event)"]',
    includeHiddenAccounts: false,
    includeHiddenAccountsSelector: '#chkBxShowHidden',
    recordNotFoundSelector: '.dataTables_empty',
    viewBillDetailsSelector: '[ng-click="viewBill()"]',
    billDateSelector: '.exc-mybill-slat .exc-col2',
    downloadBillSelector: '[ng-click="download()"]',
    downloadPDFApiPath: '/billing/doc/',
    useTechnicalDocumentIdAsInvoiceNumber: false,
    billInitialFileName: 'BillImage.pdf'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await openLoginPage();
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }
    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (140 in this case) but kept here only as we start
async function getAccounts() {

    /*
        return {
            uniqueAccounts: [
                {
                    online_access_username: '_____',
                    online_access_password: '_____'
                },

            ]
        };
    */
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 140})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page) {

    debug(`[${loginDetails.online_access_username}] getting accounts numbers to scrape...`);

    const accountsToScrape = await getAccountsNumbersToScrape(page);

    debug(`[${loginDetails.online_access_username}] accounts numbers to scrape(${accountsToScrape.length})`, JSON.stringify(accountsToScrape));

    // now we have accounts numbers, we can search an account by account number and open the first one to get the latest bill
    for (let i = 0; i < accountsToScrape.length; i++) {

        debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]...`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        if (!(await searchForAccountNumber(page, accountsToScrape[i].accountNumber))) {
            // this should only applies when we try to search for an account number manually and not by scraping them using getAccountsNumbersToScrape(
            debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... account not found. skipping...`);
            continue;
        }

        debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... account found. scraping it...`);
        await openAccountBillsDetailsPage(page, accountsToScrape[i].accountNumber);

        await downloadBill(page, accountsToScrape[i].accountNumber);
        debug(`[${loginDetails.online_access_username}] (${i + 1}/${accountsToScrape.length}) scraping account [${accountsToScrape[i].accountNumber}]... DONE`);
    }
}

/** helpers **/

async function getAccountsNumbersToScrape(page) {

    let accountsFromApi = [];

    // open change accounts page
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
        // include hidden accounts is not checked by default, so we need to check it every time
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
    // load the select accounts page if we're not on it already
    await loadSelectAccountPageIfNeeded(page, accountNumber);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] typing...`);

    // search for the account number
    await Promise.all([
        page.type(dashboardSelectors.searchAccountInputSelector, accountNumber),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsApiPath) && response.status() === 200)
    ]);

    await randomSleepDuration(debug);

    await page.waitForSelector([dashboardSelectors.accountRowSelector, dashboardSelectors.recordNotFoundSelector].join(), {visible: true});
    await randomSleepDuration(debug);

    return !(await page.$(dashboardSelectors.recordNotFoundSelector));
}

async function openAccountBillsDetailsPage(page, accountNumber) {

    debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking account view button..`);
    await Promise.all([
        page.click(dashboardSelectors.accountRowSelector),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ]);
    debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking account view button OK`);

    await randomSleepDuration(debug);

    await page.waitForSelector(dashboardSelectors.viewBillDetailsSelector, {visible: true});

    debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking view bill details button..`);
    await page.click(dashboardSelectors.viewBillDetailsSelector);
    await page.waitForSelector(dashboardSelectors.billDateSelector, {visible: true});
    debug(`[${loginDetails.online_access_username}][${accountNumber}] clicking view bill details button OK`);
}

async function openLoginPage() {
    debug(`[${loginDetails.online_access_username}] opening login page... ${loginDetails.initialUrl}`);
    const page = await browserHelper.getPage();
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.logInLinkSelector);
    await randomSleepDuration(debug);
    await browserHelper.elementClickUsingEvaluate(loginDetails.logInLinkSelector);
    await page.waitForSelector(loginDetails.usernameSelector);
    loginDetails.loginUrl = page.url();
    debug(`[${loginDetails.online_access_username}] opened login page OK ${loginDetails.loginUrl}`);
}

async function downloadBill(page, accountNumber) {

    // get the bill date
    debug(`[${loginDetails.online_access_username}][${accountNumber}] getting bill date...`);
    const formattedInvoiceDate = await page.$eval(dashboardSelectors.billDateSelector, el => el.innerText?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2"));
    debug(`[${loginDetails.online_access_username}][${accountNumber}] getting bill date... OK [${formattedInvoiceDate}]`);

    // check the download the bill anchor
    debug(`[${loginDetails.online_access_username}][${accountNumber}] locating download bill anchor...`);
    const downloadPDFAnchor = await page.$(dashboardSelectors.downloadBillSelector);
    debug(`[${loginDetails.online_access_username}][${accountNumber}] locating download bill anchor... OK.. Clicking it...`);

    const [, response] = await Promise.all([
        downloadPDFAnchor.click(),
        page.waitForResponse(response => response.url().includes(dashboardSelectors.downloadPDFApiPath) && response.status() === 200)
    ]);

    let invoiceNumber = '';
    if (dashboardSelectors.useTechnicalDocumentIdAsInvoiceNumber) {
        const match = response.url().match(/\/(\d+)\/pdf$/);
        invoiceNumber = match ? `_${match[1]}` : '';
        debug(`[${loginDetails.online_access_username}][${accountNumber}] using technical document id [${invoiceNumber}] as invoice number...`);
    }

    const targetBillFileName = `${vendor}_${accountNumber}_${formattedInvoiceDate}${invoiceNumber}.pdf`;

    debug(`[${loginDetails.online_access_username}][${accountNumber}] target bill file name: ${targetBillFileName}`);
    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, dashboardSelectors.billInitialFileName]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, dashboardSelectors.billInitialFileName);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, dashboardSelectors.billInitialFileName));
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    debug(`[${loginDetails.online_access_username}][${accountNumber}]: File ${targetBillFileName} downloaded successfully`);
    await randomSleepDuration(debug);
}

main()
