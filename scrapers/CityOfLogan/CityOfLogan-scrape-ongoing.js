require("dotenv").config()
const debug = require('debug')('ep-scraper:cityoflogan');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');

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
    __clickUsingEvaluate: true,
    defaultTimeout: 90 * 1000,
    scraperId: 12
}

let loginDetails = {
    loginUrl: 'https://billpay.loganutah.org',
    usernameSelector: "input[name*='UserName']",
    passwordSelector: "input[name*='Password']",
    loginButtonSelector: 'input[name*="Login"]',
    loginSuccessSelector: '.accountSummaryBalanceContainer',
    badCredentialsSelector: ".warning li",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountHistoryUrl: 'https://nwweb.loganutah.org/eSuite.Utilities/AccountHistory/Default.aspx',
    pdfLink: 'https://nwweb.loganutah.org/eSuite.Utilities/ViewBill/GetPdfData.aspx?billid=___BILL_ID___&isexception=False',
    accountsSelectionDiv: '[id*="accountSelection"]',
    accountListItemSelector: '[id*="_accountSelection"] li',
    transactionsTrSelector: '#transactionList tr',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 12,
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

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (1438 in this case) but kept here only as we start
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
        .andWhere({utility_company_id: 1438})
        .select("online_access_username", "online_access_password", "acct_num")
    
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {
    const onIssueAccountNums = await db("utility_accounts as ua").join("utility_account_meters as uam", "uam.utility_account_id", "ua.id").where({utility_company_id: 1438}).whereIn("uam.billing_status", ["Delayed Invoice", "Account Update"]).groupBy("ua.id").pluck("acct_num")
    console.log("onIssueAccountNums", onIssueAccountNums)
    // open the account view bill page
    await page.goto(dashboardSelectors.accountHistoryUrl, {waitUntil: 'networkidle0'});
    // fetch the list of accounts
    let accountsList = await page.evaluate(() => window.uxUtilityAccountsData?.reverse() || []); // we need reverse() here to not skip the account which is already selected (& avoid any potential special treatment)
    accountsList = accountsList.filter(a => !onIssueAccountNums.includes(a.AccountNumber))
    if (!accountsList.length) {
        debug(`[${account.online_access_username}]: No accounts found. Exiting..`);
        return;
    }
    debug(`[${account.online_access_username}]: Accounts list: count(${accountsList.length})`, JSON.stringify(accountsList));

    /* sample of accountsList array
    {
        "AccountTitle": "205 W 300 S SPKLR",
        "AccountNumber": "018682-001",
        "AccountBalance": "$0.00",
        "AccountId": 14686,
        "Primary": false,
        "eBillStatus": "Paper"
    }
    */

    // loop over the accounts
    for (let i = 0; i < accountsList.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${accountsList[i].AccountNumber}]: ${i + 1} of ${accountsList.length} `);
        await scrapeAccount(page, accountsList[i]);
        debug(`[${account.online_access_username}]: END scraping account [${accountsList[i].AccountNumber}]: ${i + 1} of ${accountsList.length} `);
    }
}

async function scrapeAccount(page, account) {
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, "UtilityBill.pdf"));
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.accountsSelectionDiv);
    await randomSleepDuration(debug);

    // for each account, find the element that has the current account number aaaaa-bbbbb
    const liElement = await browserHelper.getElementByTextContent(account.AccountNumber, dashboardSelectors.accountListItemSelector);
    if (!liElement) {
        debug(`[${account.AccountNumber}]: Account number not found in the list. skipping..`);
        return;
    }
    debug(`[${account.AccountNumber}]: Found the account number in the list...`);
    await randomSleepDuration(debug);

    // click on it
    await Promise.all([
        liElement.click(),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ]);
    await randomSleepDuration(debug, 10, 15);
    debug(`[${account.AccountNumber}]: Clicked on the account number...`);

    await getMostRecentInvoiceFromInvoicesHistoryPage(page, account);
}

async function formatInvoiceDate(invoiceDate) {
    // example: date is 2/13/2024, we format it to 20240213
    const parts = invoiceDate?.split('/');
    if (!parts || parts.length !== 3) {
        debug(`formatInvoiceDate: invalid date format: ${invoiceDate}`);
        return;
    }
    return `${parts[2]}${parts[0].padStart(2, '0')}${parts[1].padStart(2, '0')}`;
}

async function getMostRecentInvoiceFromInvoicesHistoryPage(page, account) {

    let invoiceFileNameFromServer;

    debug(`[${account.AccountNumber}]: locating the most recent invoice...`);
    // locate the most recent invoice from the table
    const trBill = await browserHelper.getElementByTextContent('Bill', dashboardSelectors.transactionsTrSelector);
    if (!trBill) {
        debug(`[${account.AccountNumber}]: most recent invoice not found. skipping..`);
        return;
    }
    // get the most recent bill date
    debug(`[${account.AccountNumber}]: Found the invoice...`);
    const invoiceDateOriginal = await trBill.$eval('td:nth-child(1)', el => el?.textContent?.trim());
    const invoiceDateFormatted = await formatInvoiceDate(invoiceDateOriginal);
    if (!invoiceDateFormatted) {
        debug(`[${account.AccountNumber}]: Invoice date not found. skipping..`);
        return;
    }

    debug(`[${account.AccountNumber}]: Invoice date: ${invoiceDateFormatted}`);

    // get the most recent bill ID (need for the download)
    let billHref = await trBill.$eval('td:nth-child(2) a', el => el?.getAttribute('href'));
    const billId = billHref?.match(/BillId=(\d+)/) ? billHref.match(/BillId=(\d+)/)[1] : null;
    if (!billId) {
        debug(`[${account.AccountNumber}]: Bill id not found. skipping..`);
        return;
    }

    debug(`[${account.AccountNumber}]: Bill id: ${billId}`);
    const accountNumber = account.AccountNumber;

    // create the file name (we could have used billID but it's not unique across accounts)
    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDateFormatted}.pdf`;
    debug(`[${account.AccountNumber}]: Target bill file name: ${targetBillFileName}`);
    await randomSleepDuration(debug);

    // download the pdf
    billHref = dashboardSelectors.pdfLink.replace('___BILL_ID___', billId);
    try {
        debug(`[${account.AccountNumber}]: Downloading the pdf..`, billHref);
        const [, response] = await Promise.all([
            browserHelper.createAnchorAndTriggerAClick(billHref),
            page.waitForResponse(response => response.url().includes('GetPdfData.aspx?billid'))
        ]);

        // get the file name from the response headers
        const contentDispositionHeader = response.headers()['content-disposition'];
        if (contentDispositionHeader) {
            debug(contentDispositionHeader)
            invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        }
        if (!invoiceFileNameFromServer) {
            debug(`[${account.AccountNumber}]: could not parse the invoice's file name!`);
            return;
        }
    } catch (e) {
        debug(`[${account.AccountNumber}]: Downloading the pdf ERROR`, billHref, e);
        return;
    }

    debug(`[${account.AccountNumber}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    debug(`[${account.AccountNumber}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);
}

main()
