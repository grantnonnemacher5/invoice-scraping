require("dotenv").config()
const debug = require('debug')('ep-scraper:peoplesgas');
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    getAccounts,
    deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    // headless: false

}

let loginDetails = {
    loginUrl: 'https://login.wecenergygroup.com/84e7e01a-f85a-4cb6-befb-42089b669b88/oauth2/v2.0/authorize?p=b2c_1a_ya_signup_signin&brand=peoplesgasdelivery&client_id=dc024f51-6409-4a48-a19b-43f2008802df&grant_type=authorization_code&id_token=code&profile=profile_&redirect_uri=https%3A%2F%2Fwww.peoplesgasdelivery.com%2Foauth%2Fclient%2Fredirect&response_type=code&scope=https%3A%2F%2Flogin.we-energies.com%2Ff5apmazureb2c%2Fuser_impersonation&state=5rTNjlzUPVuw8GsSPeO9kLA#Bookmark',
    usernameSelector: "input[name*='Sign in name']",
    passwordSelector: "input[name*='Password']",
    loginButtonSelector: 'button#next',
    loginSuccessSelector: 'li#accountLink',
    badCredentialsSelector: ".errors-container p",
    invalidFormDataEntered: ".email-errors-container p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    lastBillDateSelector: '[id*="tdLastBillDate"] span',
    viewBillSelector: 'a[href*="BillPdf?billid"]',
    itemsPerPageSelectSelector: 'select[name*="resultsPerPage"]',
    nextPageSelector: 'a.pagerForward',
    selectAccountsSelector: 'a[href*="summary_accounts.aspx"]',
    accountRowChildSelector: '.selectableRow:nth-child(___ACCOUNT_ROW_INDEX___) input[type="submit"]',
    accountRowSelector: '.selectableRow',
    totalAccountsNumberSelector: '[id*="lblResultList"]',
    pageIndex: 1,
    totalPagesCount: "unknown",
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********']

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(77, {EXCLUDED_USERNAMES});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 51,
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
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

async function scrapeGlobalAccount(page, account) {
    await randomSleepDuration(debug, 10,20)

    console.log("getting total pages...")
    // dashboardSelectors.totalPagesCount = await getTotalPagesCount(page);
    // console.log("total pages count", dashboardSelectors.totalPagesCount)
    if (await page.$(dashboardSelectors.itemsPerPageSelectSelector)) {
        debug(`[${loginDetails.online_access_username}]: Selecting 50 accounts per page... (to minimize back & fourth navigation)`);
        await Promise.all([
            page.select(dashboardSelectors.itemsPerPageSelectSelector, '50'),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ]);
        
    }
    


    

    
    await randomSleepDuration(debug);

    // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START]`);
    const accountsRows = await page.$$(dashboardSelectors.accountRowSelector);
    const accountNumbers = accountsRows.length;

    if (accountNumbers) {
        await scrapeAccountsFromPage(page);                                               // <-- scrape 1st page

    } else {
        await scrapeAccount(page, account.acct_nums[0])
    }
    // debug(`[${loginDetails.online_access_username}]:[page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END`);

    while (await page.$(dashboardSelectors.nextPageSelector)) {                       // <-- if there is a next page, scrape it as well
        dashboardSelectors.pageIndex++;
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START]`);
        await Promise.all([
            page.click(dashboardSelectors.nextPageSelector),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ]);
        await randomSleepDuration(debug);
        await scrapeAccountsFromPage(page);
        // debug(`[${loginDetails.online_access_username}]:[page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END`);
    }
}

async function getTotalPagesCount(page) {
    console.log("Current page URL: ", page.url());
    let totalAccountsCount = await page.$eval(dashboardSelectors.totalAccountsNumberSelector, el => el?.innerText);
    totalAccountsCount = Number(totalAccountsCount?.split('of')[1]?.replace(/account(.*)$/, '').trim());
    if (isNaN(totalAccountsCount)) {
        debug(`[${loginDetails.online_access_username}]: Could not parse total accounts count...`);
        return "unknown";
    } else {
        debug(`[${loginDetails.online_access_username}]: Found ${totalAccountsCount} accounts in total... | ${Math.ceil(totalAccountsCount / 50)} pages...`);
        return Math.ceil(totalAccountsCount / 50);
    }
}

async function scrapeAccountsFromPage(page)  {

    debug("Scraping accounts...")
    await randomSleepDuration(debug, 2,3)

    // get the number of accounts on this page
    const accountsRows = await page.$$(dashboardSelectors.accountRowSelector);
    const accountNumbers = accountsRows.length;

    // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Found ${accountNumbers} accounts on this page...`);

    for (let i = 0; i < accountNumbers; i++) {
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: START ACCOUNT ${i + 1}/${accountNumbers}...`);
        // get the account number from the account row
        const accountRowElement = await page.$(dashboardSelectors.accountRowChildSelector.replace('___ACCOUNT_ROW_INDEX___', i + 1));
        const accountNumber = accountRowElement ? await page.evaluate(el => el.value, accountRowElement) : null;
        if (!accountNumber) {
            // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: No account number found for row ${i + 1}!`);
            continue;
        }
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: accountNumber found: ${accountNumber}...`);

        // click on account row
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Clicking account: ${accountNumber}...`);
        await Promise.all([
            page.click(`${dashboardSelectors.accountRowSelector}:nth-child(${i + 1})`),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Clicked account: ${accountNumber}...`);

        await scrapeAccount(page, accountNumber);
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: END ACCOUNT ${i + 1}/${accountNumbers}...`);
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Going back to accounts page...`);
        await Promise.all([
            page.click(dashboardSelectors.selectAccountsSelector),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])
        // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Back to accounts page...`);
        await randomSleepDuration(debug);
        if (await page.$(dashboardSelectors.itemsPerPageSelectSelector)) {
            debug(`[${loginDetails.online_access_username}]: Selecting 50 accounts per page... (to minimize back & fourth navigation)`);
            await Promise.all([
                page.select(dashboardSelectors.itemsPerPageSelectSelector, '50'),
                page.waitForNavigation({waitUntil: 'networkidle0'})
            ]);
            
        }
        await randomSleepDuration(debug);
    }

}

async function scrapeAccount(page, accountNumber) {
    let invoiceFileNameFromServer;
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)

    // debug(`[${loginDetails.online_access_username}][page ${dashboardSelectors.pageIndex}/${dashboardSelectors.totalPagesCount}]: Scraping account: ${accountNumber}...`);

    const viewBillButton = await page.$(dashboardSelectors.viewBillSelector);
    if (!viewBillButton) {
        debug(`[${accountNumber}]: No invoices found for account!`);
        return;
    }

    const invoiceDate = await page.$eval(dashboardSelectors.lastBillDateSelector, el => el?.textContent);
    const formattedInvoiceDate = await formatInvoiceDate(invoiceDate);
    if (!formattedInvoiceDate) {
        debug(`[${accountNumber}]: No invoice date found for account!`);
        return;
    }

    debug(`[${accountNumber}]: Found invoice date: ${formattedInvoiceDate}`);

    // removing the target="_blank" attribute so the pdf network request is done in the same page context and we can intercept it (needed below)
    await viewBillButton.evaluate(element => {
        element.removeAttribute('target');
    });

    try {
        const [, response] = await Promise.all([
            page.click(dashboardSelectors.viewBillSelector),
            page.waitForResponse(response => response.url().includes('BillPdf?billid'))
        ]);

        // get the file name from the response headers
        const contentDispositionHeader = response.headers()['content-disposition'];
        if (contentDispositionHeader) {
            debug(contentDispositionHeader)
            invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        }
        if (!invoiceFileNameFromServer) {
            debug(`[${accountNumber}]: could not parse the invoice's file name!`);
            return;
        }
    } catch (e) {
        debug(`[${accountNumber}]: Downloading the pdf ERROR`, e);
        return;
    }
    debug(`[${accountNumber}]: invoiceFileNameFromServer: ${invoiceFileNameFromServer}`);

    const invoiceNumber = invoiceFileNameFromServer.replace(/bill|\.pdf/g, '').trim();

    const targetBillFileName = `${vendor}_${accountNumber}_${formattedInvoiceDate}_${invoiceNumber}.pdf`;

    debug(`[${accountNumber}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    debug(`[${accountNumber}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);

}

async function formatInvoiceDate(invoiceDate) {
    const parts = invoiceDate?.split('/');
    if (!parts || parts.length !== 3) {
        debug(`formatInvoiceDate: invalid date format: ${invoiceDate}`);
        return;
    }
    return `${parts[2]}${parts[0].padStart(2, '0')}${parts[1].padStart(2, '0')}`;
}

main()
