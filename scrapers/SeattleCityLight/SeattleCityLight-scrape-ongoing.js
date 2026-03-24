require("dotenv").config()
const debug = require('debug')('ep-scraper:seattlecitylight');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultViewport: null,
    defaultTimeout: 90 * 1000,
    scraperId: 25, // TODO update scraperId
    scrapeElectricityAccounts: true,
    scrapeWaterSewerGarbageAccounts: false
}

let loginDetails = {
    loginUrl: 'https://myutilities.seattle.gov/rest/auth/ssologin',
    usernameSelector: "#userName",
    passwordSelector: "input[name*='password']",
    loginButtonSelector: 'button[type="submit"]',
    loginSuccessSelector: 'div.accounts-container',
    badCredentialsSelector: "p.notification-box-paragraph",
    invalidFormDataEntered: "div.text-danger",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    downloadPDFSelector: "#main_PDF",
    billsHistoryPage: "https://myutilities.seattle.gov/eportal/#/billinghistory",
    waterSewerGarbageAccountsTabSelector: 'li.account-tabs:nth-child(2)',
    waterSewerGarbageSelectedSelector: 'tab:nth-child(2)',
    accountRowSelector: '.table-container tbody td:nth-child(2)',
    currentBillSelector: 'tr:nth-child(1) > td:nth-child(1)',
    ElectricAndWaterSewerGarbageAccountsSelectionSelectorPlaceholder: 'tab:nth-child(__PLACEHOLDER__) .switch-acct-content a',
    viewCurrentBillPDFSelector: '.active .curr-bill a',
    downloadBillPDFSelector: '#main_PDF',
    accountsSelectionModalSelector: 'h4.modal-title',
    closeAccountsSelectionModalSelector: '.modal-header a',
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(110);

    for (let account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 25, //TODO: Update utility_company_scraper_id
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;

        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, account.acct_nums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    let accounts = [];

    // load bills history page
    debug(`[${loginDetails.online_access_username}] Loading bills history page...`);
    await page.goto(dashboardSelectors.billsHistoryPage, {waitUntil: 'networkidle0'});

    // electricity accounts
    if (customPuppeteerLaunchOptions.scrapeElectricityAccounts) {
        const electricityAccounts = await openAccountsSelectionModalAndGetAccounts(page, 'Electricity');
        accounts = accounts.concat(electricityAccounts);
    }

    // waterSewerGarbage accounts
    if (customPuppeteerLaunchOptions.scrapeWaterSewerGarbageAccounts) {
        await page.click(dashboardSelectors.waterSewerGarbageAccountsTabSelector);
        await page.waitForSelector(dashboardSelectors.waterSewerGarbageSelectedSelector, {visible: true});
        await randomSleepDuration(debug, 5, 6)
        const wsgAccounts = await openAccountsSelectionModalAndGetAccounts(page, 'WaterSewerGarbage');
        accounts = accounts.concat(wsgAccounts);
    }

    accounts = accounts.filter(acc => acctNums.includes(`${acc}`))

    debug(`[${loginDetails.online_access_username}] All Accounts found`, "(", accounts.length, ")", JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        const accountNumber = accounts[i];
        debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] Scraping account...`);

        debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] Loading account page...`);
        await page.goto(`https://myutilities.seattle.gov/eportal/#/billinghistory?acct=${accountNumber}`, {waitUntil: 'networkidle0'});
        debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] account page loaded...`);

        try {
            await page.waitForSelector(dashboardSelectors.currentBillSelector, {timeout: 20 * 1000});
            debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] Found current bill`);
            await scrapeAccount(page, accountNumber);
            debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] Done scraping account.`);
        } catch (err) {
            debug(`[${loginDetails.online_access_username}][${accountNumber}][${i + 1}/${accounts.length}] Error scraping account:`, err);
        }
    }
}


async function scrapeAccount(page, accountNumber) {

    debug(`[${loginDetails.online_access_username}][${accountNumber}] Deleting files without prefix...`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    // Get invoice date
    const invoiceDate = await getLatestInvoiceDate(page, accountNumber);

    await randomSleepDuration(debug, 5, 6)
    // open current Bill page
    await openCurrentBillPage(page, accountNumber);

    await randomSleepDuration(debug, 5, 6);

    // Download invoice
    debug(`[${loginDetails.online_access_username}][${accountNumber}] Downloading invoice...`);
    const [, response] = await Promise.all([
        page.click(dashboardSelectors.downloadBillPDFSelector),
        page.waitForResponse(response => response.url().includes('__ImageGrabber.axd?') && response.status() === 200)
    ]);

    //  get the filename from the content-disposition header
    const contentDispositionHeader = response.headers()['content-disposition'];
    const invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1].split(';')[0];

    // grab the dockey from the response url dockey parameter, the closest I could find as the invoice number
    const docId = response.url().split('dockey=')[1].split('&')[0];

    // wait for the file to be downloaded
    await waitUntilFilesExist(browserHelper.__downloadPath, [invoiceFileNameFromServer]);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] invoice Downloaded...`);

    const targetFileName = `${vendor}_${accountNumber}_${invoiceDate}_${docId}.pdf`;

    debug(`[${loginDetails.online_access_username}][${accountNumber}] Renaming invoice...`);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetFileName, invoiceFileNameFromServer);
    debug(`[${loginDetails.online_access_username}][${accountNumber}] invoice Renamed to ${targetFileName}`);

    await randomSleepDuration(debug, 2, 3);

    debug(`[${loginDetails.online_access_username}][${accountNumber}] cleaning up...`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
}

async function openAccountsSelectionModalAndGetAccounts(page, type = "Electricity") {

    debug(`[${loginDetails.online_access_username}] Loading ${type} accounts...`);
    const tabSelector = dashboardSelectors.ElectricAndWaterSewerGarbageAccountsSelectionSelectorPlaceholder.replace('__PLACEHOLDER__', type === "Electricity" ? "1" : "2");

    await page.waitForSelector(tabSelector);

    // sometimes the below click doesn't work, so we retry few more times until the modal is visible
    while (!(await page.$(dashboardSelectors.accountsSelectionModalSelector))) {
        await page.click(tabSelector);
        await randomSleepDuration(debug, 3, 4);
    }

    // get accounts list from the modal
    const accounts = await getAccountsFromModal(page)
    debug(`[${loginDetails.online_access_username}][${type}] Accounts list scraped...`);

    debug(`[${loginDetails.online_access_username}][${type}] Closing accounts selection modal...`);
    await page.click(dashboardSelectors.closeAccountsSelectionModalSelector);
    await page.waitForSelector(dashboardSelectors.accountsSelectionModalSelector, {hidden: true});
    debug(`[${loginDetails.online_access_username}][${type}] Accounts selection modal closed...`);

    debug(`[${loginDetails.online_access_username}][${type}] Accounts found`, "(", accounts.length, ")", JSON.stringify(accounts));
    return accounts;
}

async function getAccountsFromModal(page) {
    return await page.evaluate((accountRowSelector) => {
        const accountRows = Array.from(document.querySelectorAll(accountRowSelector));
        return accountRows.map(row => {
            return row.innerText.trim()
        });
    }, dashboardSelectors.accountRowSelector);
}

async function getLatestInvoiceDate(page, accountNumber) {
    debug(`[${loginDetails.online_access_username}][${accountNumber}] getting invoice date...`);
    const invoiceDate = await page.evaluate((currentBillSelector) => {
        return document.querySelector(currentBillSelector).innerText.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2");
    }, dashboardSelectors.currentBillSelector)
    debug(`[${loginDetails.online_access_username}][${accountNumber}] Invoice date: ${invoiceDate}`);
    return invoiceDate;
}

async function openCurrentBillPage(page, accountNumber) {
    debug(`[${loginDetails.online_access_username}][${accountNumber}] Clicking view bill...`);
    await Promise.all([
        page.click(dashboardSelectors.viewCurrentBillPDFSelector),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ])
    await page.waitForSelector(dashboardSelectors.downloadBillPDFSelector, {visible: true});
    debug(`[${loginDetails.online_access_username}][${accountNumber}] Clicked viewBillAnchor`);
}

main()
