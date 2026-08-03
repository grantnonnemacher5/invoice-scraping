require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofminneapolis');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 7, // TODO update this
    __customLoginWaitOptions: {timeout: 60 * 1000},
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    headless: false
}

let loginDetails = {
    loginUrl: 'https://ub.minneapolismn.gov',
    usernameSelector: '#accessCode',
    passwordSelector: '#password',
    loginButtonSelector: '#login-form .btn-primary',
    loginSuccessSelector: '.pull-right a.refreshAccountButton',
    badCredentialsSelector: ".alert-danger strong",
    invalidFormDataEntered: '.help-block[id$="-error"]',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountsTableRowSelector: '#accountTable a[href*="?para=selectAccount"]',
    accountLengthSelector: 'select[aria-controls="accountTable"]',
    // On the account detail page, the due date and PDF URL are both present before any clicking.
    // The button has href="#!" and class "open-br-window" — the actual PDF URL is in data-url.
    viewCurrentBillSelector: '#viewCurrentBillButton_0',
    dueDateSelector: '#my_account_current_due_date strong',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(111);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 7,
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, account.acct_nums);
        } catch (err) {
            debug("Error scraping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, loginDetails, acctNums) {

    debug(`[${loginDetails.online_access_username}]: getting all account numbers`);
    let accounts = await getAllAccounts(page);

    accounts = accounts.filter(
        account => acctNums.map(acctNum => acctNum.replace(/[^\d]/ig, "")).includes(account.accountNumber)
    )
    debug(`[${loginDetails.online_access_username}]: found ${accounts.length} accounts: ${JSON.stringify(accounts)}`);

    for (let i = 0; i < accounts.length; i++) {
        const account = accounts[i];
        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${account.accountNumber}`);
        await scrapeAccount(page, account);
        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${account.accountNumber}`);
        await randomSleepDuration(debug, 5, 10);
    }
}

async function scrapeAccount(page, account) {

    try {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: navigating to account page...`);
        await Promise.all([
            page.goto(account.href),
            page.waitForNavigation({waitUntil: 'load', timeout: 60000}),
        ]);

        // Wait for the bill button — this confirms the account page has loaded.
        // Both the due date AND the PDF URL (in data-url) are present on this page
        // immediately, with no clicking required. The button uses class "open-br-window"
        // with a JS delegated handler; its href is just "#!". The real URL is data-url.
        await page.waitForSelector(dashboardSelectors.viewCurrentBillSelector, {timeout: 30000});

        const {billDate, pdfPath} = await page.evaluate((dueDateSel, btnSel) => {
            const dueDateEl = document.querySelector(dueDateSel);
            if (!dueDateEl) throw new Error('Due date element not found');
            const text = dueDateEl.textContent.trim(); // e.g. "Jan 23, 2026"
            const date = new Date(text);
            if (isNaN(date.getTime())) throw new Error(`Invalid date format: ${text}`);
            const billDate = date.toLocaleDateString('en-CA').replace(/-/g, '');

            const pdfPath = document.querySelector(btnSel)?.getAttribute('data-url') || null;
            return {billDate, pdfPath};
        }, dashboardSelectors.dueDateSelector, dashboardSelectors.viewCurrentBillSelector);

        if (!pdfPath) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: No data-url on bill button, skipping`);
            return;
        }

        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;
        const downloadedFileName = "eBill.pdf";
        const billPDFLink = `${loginDetails.loginUrl}${pdfPath}`;

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: downloading ${billFileName} from ${billPDFLink}`);

        // Use createAnchorAndTriggerAClick rather than page.goto — this triggers the download
        // by clicking a synthetic anchor element, so the page stays at the account detail URL.
        // If we used page.goto() the page would navigate to the servlet and be left in a broken
        // state, causing the next account's waitForSelector to time out.
        await browserHelper.downloadAccountPDFBill(billPDFLink, downloadedFileName, billFileName);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: finished downloading ${billFileName}`);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    } catch (err) {
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: error scraping account`, err);
    }
}

async function getAllAccounts(page) {
    try {
        if (await page.$(dashboardSelectors.accountLengthSelector)) {
            await page.select(dashboardSelectors.accountLengthSelector, '100');
        }

        await page.waitForSelector(dashboardSelectors.accountsTableRowSelector);
        return await page.evaluate((sel) => {
            return Array.from(document.querySelectorAll(sel)).map(a => ({
                accountNumber: a.innerText?.trim(),
                href: a.href,
            }));
        }, dashboardSelectors.accountsTableRowSelector);
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: error getting accounts`, e);
        return [];
    }
}

main()
