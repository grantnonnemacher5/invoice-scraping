require("dotenv").config()
const debug = require('debug')('ep-scraper:columbiagasohio');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const {deleteFilesWithoutPrefix} = require("../../helpers/scraperHelpers")
const path = require('path');
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
}

let loginDetails = {
    loginUrl: 'https://myaccount.columbiagasohio.com/login',
    usernameSelector: "input[name='Username']",
    passwordSelector: "input[name='Password']",
    cookiesAcceptSelector: "#tracking-consent-dialog-accept",
    loginButtonSelector: 'input[value="Sign In"]',
    loginSuccessSelector: '.box--balance-details',
    badCredentialsSelector: ".alert.alert--error",
    invalidFormDataEntered: ".alert.alert--error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};

const dashboardSelectors = {
    selectAccountPage: 'https://myaccount.columbiagasohio.com/dashboard/choose',
    billsAndPaymentsHistorySelector: '.MobileNav__portal .js-submenu a[href="/bills"]',
    latestBillDownloadLink: '.view-bill a[href*="/bills/"]',
    accountListItemSelector: 'a[href*="/account/manage/"]',
    accountUrlPattern: 'https://myaccount.columbiagasohio.com/dashboard/____ACCOUNT_NUMBER____/PA?allowAccountToLoad=true',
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
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        debug("Doing long sleep...");
        await randomSleepDuration(debug, 50, 60);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (471 in this case) but kept here only as we start
async function getAccounts() {

/*
    return {
        uniqueAccounts: [
            {
                online_access_username: '_______',
                online_access_password: '_______'
            },
        ]
    };
*/
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 471})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username) && a.online_access_username == "utilities@energyprint.com")
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {

    // open select accounts page:
    await page.goto(dashboardSelectors.selectAccountPage, {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug);

    const accounts = await getAccountsLinksAndNamesFromTable(page);
    if (!accounts.length) {
        debug(`[${account.online_access_username}]: No accounts found!`);
        return;
    }

    debug(`[${account.online_access_username}]: Found ${accounts.length} accounts!`, JSON.stringify(accounts));

    // loop over the accounts
    for (let i = 0; i < accounts.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
        await scrapeAccount(page, accounts[i]);
        debug(`[${account.online_access_username}]: END scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
    }
}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.name}]: Opening account page...`);
    await page.goto(dashboardSelectors.accountUrlPattern.replace('____ACCOUNT_NUMBER____', account.name), {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug);

    debug(`[${account.name}]: Clicking on bills and payments history...`);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.billsAndPaymentsHistorySelector, {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug);

    debug(`[${account.name}]: Scraping the most recent bill...`);
    // locate the most recent bill anchor
    const latestBillAnchor = await page.$(dashboardSelectors.latestBillDownloadLink);
    if (!latestBillAnchor) {
        debug(`[${account.name}]: No invoice found for account!`);
        return;
    }

    debug(`[${account.name}]: Removing target attribute from invoice link...`);
    await latestBillAnchor.evaluate(element => {
        element.removeAttribute('target');
    });

    let invoiceFileNameFromServer = null;
    // parse the bill date from its link
    const billHref = await page.evaluate(anchor => anchor.getAttribute('href'), latestBillAnchor);
    const invoiceDate = billHref.split('/').pop().replace(/-/g, '');

    // click on download link and intercept it
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.latestBillDownloadLink);
    const response = await page.waitForResponse(response => response.url().includes(billHref));
    const contentDispositionHeader = response.headers()['content-disposition'];
    if (contentDispositionHeader) {
        invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
    }
    if (!invoiceFileNameFromServer) {
        debug(`[${account.name}]: could not parse the invoice's file name!`);
        return;
    }

    const accountNumber = account.name;
    // there's no unique information about the Invoice number, so we simply use the account name and the invoice's date as the pdf file name
    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
    debug(`[${account.name}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);
    debug(`[${account.name}]: ${targetBillFileName} Download started`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    debug(`[${account.name}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);
}

async function getAccountsLinksAndNamesFromTable(page) {
    return page.$$eval(dashboardSelectors.accountListItemSelector, anchors => {
        return anchors.filter(anchor => !anchor.href.endsWith('add')).map(function (anchor) {
            return {
                link: anchor.href,
                name: anchor.href.replace('https://myaccount.columbiagasohio.com/account/manage/', '').replace('?fromurl=ViewAccount', '')
            }
        })
    });
}

main()
