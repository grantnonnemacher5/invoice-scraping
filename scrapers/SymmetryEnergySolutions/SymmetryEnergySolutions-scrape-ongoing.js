require("dotenv").config()
const debug = require('debug')('ep-scraper:symmetryenergysolutions');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    getAccounts, ensureFileIsSavedWithCorrectName
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    defaultTimeout: 90 * 1000,
    args: ['--start-maximized'],
    scraperId: 17 //TODO update this
}

let loginDetails = {
    loginUrl: 'https://portal.symmetryenergy.com/login',
    usernameSelector: '[name="username"]',
    passwordSelector: '[name="pw"]',
    loginButtonSelector: 'input[name="Login"]',
    loginSuccessSelector: 'a.comm-navigation__home-link',
    badCredentialsSelector: "form .loginError",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: 'https://portal.symmetryenergy.com/s/view-invoices',
    accountsItemSelectSelector: 'select[name="Account"]',
    accountsItemInListSelector: 'select[name="Account"] option',
    billingGroupsItemInListSelector: 'select[name="Billing Group"] option',
    billingGroupsSelectSelector: 'select[name="Billing Group"]',
    firstBillSelector: '[data-rowgroup-body] tr',
    billLinkSelector: 'a[href*="servlet.FileDownload"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(763);
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17, //TODO update this
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(page, account) {

    try {
        debug(`[${loginDetails.online_access_username}] Going to bills page..`);
        await page.goto(dashboardSelectors.billsPage, {waitUntilFilesExist});
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }

    let accounts = await getAccountsListFromSelectDiv(page, account);
    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    await randomSleepDuration(debug, 3, 4);

    for (let i = 0; i < accounts.length; i++) {
        await selectAccount(page, accounts[i], i);
        const billingGroups = await getBillingGroupsFromSelectDiv(page, accounts[i]);
        debug(`[${loginDetails.online_access_username}][${accounts[i]}] Found ${billingGroups.length} billing groups...`, JSON.stringify(billingGroups));

        if (billingGroups.length === 1) {
            // single billing group, no need to select anything
            await scrapeAccount(page, accounts[i], billingGroups[0]);
        } else {
            // multiple billing groups, we need to select them, one by one
            for (let j = 0; j < billingGroups.length; j++) {
                await selectBillingGroup(page, accounts[i], billingGroups[j]);
                await scrapeAccount(page, accounts[i], billingGroups[j]);
            }
        }
    }
}

async function scrapeAccount(page, account, billingGroup) {
    debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] Scraping account...`);
    try {
        const firstBill = await browserHelper.getElementByTextContent('Invoice', dashboardSelectors.firstBillSelector)
        if (!firstBill) {
            debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] No bills found...`);
            return;
        }

        const elementText = await firstBill.getProperty('innerText');
        let billsInformation = await elementText.jsonValue();
        billsInformation = billsInformation.replace(/\s+/g, ' ').trim().split(' ')
        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] Found bill...`);
        const billDate = billsInformation[0].replace(/-/g,'');
        const billNumber = billsInformation[3];
        const downloadBillAnchor = await firstBill.$(dashboardSelectors.billLinkSelector);

        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] Found bill...`, billDate, billNumber);
        // removing the target="_blank" attribute so the pdf network request is done in the same page context and we can intercept it (needed below)
        await firstBill.$eval(dashboardSelectors.billLinkSelector, element => element.removeAttribute('target'));

        const billFileName = `${vendor}_${account}_${billDate}_${billNumber}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] Downloading bill...`, billFileName);

        // click on download link and intercept it
        await downloadBillAnchor.click();
        const response = await page.waitForResponse(response => response.url().includes('/servlet.FileDownload'));
        const contentDispositionHeader = response.headers()['content-disposition'];
        let invoiceFileNameFromServer;
        if (contentDispositionHeader) {
            invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        }

        // wait for the file to be downloaded
        await waitUntilFilesExist(browserHelper.__downloadPath, [invoiceFileNameFromServer]);
        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] renaming file [`, invoiceFileNameFromServer, '] to', billFileName);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, invoiceFileNameFromServer);
        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] File downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account}][${billingGroup}] Error scraping account...`, err);
    }
}

async function selectAccount(page, account, index) {
    debug(`[${loginDetails.online_access_username}] Selecting account:`, account);

    //if it's the 1st account, return right away
    if (index === 0) return;

    // select billingGroups and wait for selection to apply
    await Promise.all([
        page.select(dashboardSelectors.accountsItemSelectSelector, account),
        page.waitForResponse(response => response.url().includes('getBillingGroupList') && response.status() === 200, {timeout: 60000})
    ]);

    await randomSleepDuration(debug, 3, 4);
    debug(`[${loginDetails.online_access_username}] Selected account:`, account);
}

async function selectBillingGroup(page, account, group) {
    debug(`[${loginDetails.online_access_username}][${account}] Selecting billing group:`, group);
    // select billingGroups and wait for selection to apply
    await Promise.all([
        page.select(dashboardSelectors.billingGroupsSelectSelector, group),
        page.waitForResponse(response => response.url().includes('fetchInvoicesRecords') && response.status() === 200, {timeout: 60000})
    ]);

    await randomSleepDuration(debug, 3, 4);
    debug(`[${loginDetails.online_access_username}][${account}] Selected billing group:`, group);
}

async function getAccountsListFromSelectDiv(page) {
    debug(`[${loginDetails.online_access_username}] Getting accounts list..`);
    await page.waitForSelector(dashboardSelectors.accountsItemInListSelector);

    return await page.evaluate((selectSelector) => {
        let accounts = document.querySelectorAll(selectSelector);
        return Array.from(accounts).map(account => account.getAttribute('value'));
    }, dashboardSelectors.accountsItemInListSelector);
}

async function getBillingGroupsFromSelectDiv(page, account) {
    debug(`[${loginDetails.online_access_username}][${account}] Getting billing groups list..`);

    await page.waitForSelector(dashboardSelectors.billingGroupsItemInListSelector);

    return await page.evaluate((selectSelector) => {
        let billingGroups = document.querySelectorAll(selectSelector);
        return Array
            .from(billingGroups)
            .map(billingGroup => billingGroup.getAttribute('value')
            ).filter(billingGroup => billingGroup !== 'All');
    }, dashboardSelectors.billingGroupsItemInListSelector);
}

main()
