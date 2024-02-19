require("dotenv").config()
const debug = require('debug')('ep-scraper:floridakeysaqueductauthority');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');
const { deleteFilesWithoutPrefix } = require("../../helpers/scraperHelpers")

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    scraperId: 56
}

let loginDetails = {
    loginUrl: 'https://www.myfkaa.com/login',
    usernameSelector: "input[name='email']",
    passwordSelector: "input[name='password']",
    loginButtonSelector: 'button[type="submit"]',
    loginSuccessSelector: 'div#logout',
    invalidFormDataEntered: ".alert.alert-data-error",
    badCredentialsSelector: ".alert.alert-danger",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    activeAccountsListUrl: 'https://www.myfkaa.com/api/customer/my-profile',
    accountStatementsUrl: 'https://www.myfkaa.com/api/customer/cis/statements?extraPayload={"accountnumber":"___ACCOUNT_NUMBER___","filters":{}}',
    accountStatementPdfUrl: 'https://www.myfkaa.com/customer/finance/account/___ACCOUNT_NUMBER___/statement/___STATEMENT_NUMBER___',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 56,
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            await savePuppeteerError(baseError, err)
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (1738 in this case) but kept here only as we start
async function getAccounts() {

/*
    return {
        uniqueAccounts: [
            {
                online_access_username: '____',
                online_access_password: '____'
            },
        ]
    };
*/
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 1738})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {
    const {online_access_username} = account
    const activeAccountsList = await db("utility_accounts").where({utility_company_id: 1738, online_access_username}).whereIn("status", ["Active", "Onboarding"]).pluck("acct_num")

    // const activeAccountsList = await getActiveAccountsList(page, account);

    debug(`[${account.online_access_username}]: Active accounts list: count(${activeAccountsList.length})`, JSON.stringify(activeAccountsList));

    // loop over the accounts
    for (let i = 0; i < activeAccountsList.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${activeAccountsList[i]}]: ${i + 1} of ${activeAccountsList.length} `);
        await scrapeAccount(page, activeAccountsList[i]);
        debug(`[${account.online_access_username}]: END scraping account [${activeAccountsList[i]}]: ${i + 1} of ${activeAccountsList.length} `);
    }
}

async function scrapeAccount(page, account) {

    let invoiceFileNameFromServer, mostRecentBill;
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    // fetch account statements from an API call and get the most recent one
    try {
        await randomSleepDuration(debug);
        debug(`[${account}]: Fetching account statements..`);
        const statementsUrl = dashboardSelectors.accountStatementsUrl.replace('___ACCOUNT_NUMBER___', account);
        const [response,] = await Promise.all([
            page.waitForResponse(response => response.url().includes('/statements?extraPayload')),
            page.goto(statementsUrl),
        ]);
        const accountStatementResponse = await response.json();
        mostRecentBill = accountStatementResponse[0];
        debug(`[${account}]: Fetching account statements OK | Most recent bill:`, JSON.stringify(mostRecentBill));
    } catch (e) {
        debug(`[${account}]: Fetching account statements ERROR`, e);
        return;
    }

    const invoiceDate = mostRecentBill.statementDate?.replace(/-/g, '');
    const mostRecentBillPdfLink = dashboardSelectors.accountStatementPdfUrl.replace('___STATEMENT_NUMBER___', mostRecentBill.umStatementDocNo).replace('___ACCOUNT_NUMBER___', account);
    const accountNumber = account
    const invoiceNumber = mostRecentBill.umStatementDocNo;

    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}_${invoiceNumber}.pdf`;

    await randomSleepDuration(debug);

    // download the pdf
    try {
        debug(`[${account}]: Downloading the pdf..`, mostRecentBillPdfLink);
        const [, response] = await Promise.all([
            // we could have used page.goto simply (instead of browserHelper.createAnchorAndTriggerAClick) but in headless it throws an error. See https://github.com/puppeteer/puppeteer/issues/9005 (but a click works)
            await browserHelper.createAnchorAndTriggerAClick(mostRecentBillPdfLink),
            page.waitForResponse(response => response.url().includes('/statement/'))
        ]);

        // get the file name from the response headers
        const contentDispositionHeader = response.headers()['content-disposition'];
        if (contentDispositionHeader) {
            invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        }
        if (!invoiceFileNameFromServer) {
            debug(`[${account}]: could not parse the invoice's file name!`);
            return;
        }
    } catch (e) {
        debug(`[${account}]: Downloading the pdf ERROR`, e);
        return;
    }

    debug(`[${account}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    debug(`[${account}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);
}

async function getActiveAccountsList(page, account) {
    // get active accounts list from an API call
    await randomSleepDuration(debug);
    debug(`[${account.online_access_username}]: Getting active accounts list..`);
    try {
        const [, response] = await Promise.all([
            page.goto(dashboardSelectors.activeAccountsListUrl),
            page.waitForResponse(dashboardSelectors.activeAccountsListUrl)
        ]);
        const activeAccountsJson = await response.json();
        const customerContacts = activeAccountsJson.customerContacts;
        return customerContacts.map(c => c.customer.customerLocations.map((l) => l.accountNumber)).flat();
    } catch (e) {
        debug(`[${account.online_access_username}]: ERROR: Could not get active accounts list`, e);
        return [];
    }
}

main()
