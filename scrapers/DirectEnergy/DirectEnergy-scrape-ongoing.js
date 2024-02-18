require("dotenv").config()
const debug = require('debug')('ep-scraper:directenergy');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const path = require('path');
const {deleteFilesWithoutPrefix} = require("../../helpers/scraperHelpers")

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
    __postSubmitWaitOptions: {waitUntil: 'networkidle2'},
    defaultNavigationTimeout: 180 * 1000,
    defaultTimeout: 180 * 1000
}

let loginDetails = {
    loginUrl: 'https://myaccount.directenergy.com/',
    usernameSelector: "#EmailAddress",
    passwordSelector: "#Password",
    loginButtonSelector: '[ng-click="sendForm()"]',
    loginSuccessSelector: '.navbar-right a[href*="/Portal/LogOff"]',
    invalidFormDataEntered: ".alert-danger",
    badCredentialsSelector: ".help-block",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    dropDownItemsSelector: '[ng-repeat="customerdata in data"]',
    profileItemSelector: 'a[ng-click="UpdateSelection(customerdata)"]',
    invoiceHistoryAnchor: 'a[path-href*="/billing"]',
    datePickerSelector: '.datepicker',
    applyDateRangeButtonGas: 'a[ng-click="UpdateGasBillingView()"]',
    applyDateRangeButtonPower: 'a[ng-click="UpdatePowerBillingView()"]',
    dismissInactiveAccountsButton: 'button[ng-click="cancel()"]',
    fromDate: '01-01-2000',
    toDate: new Date().toLocaleDateString('en-US', { // today's date as mm-yy-dddd
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).replace(/\//g, '-'),
    gasAngularControllerScope: '[ng-controller="billing.GasBillingController"]',
    powerAngularControllerScope: '[ng-controller="billing.PowerBillingController"]',
    paginationDivSelector: '.pagination.ng-table-pagination',
    pageSizeToUse: 1000, // the maximum that could be displayed, so we can get all the invoices in a single page. For more than 100 they invite you to download the invoices as excel
    invoiceRowSelector: 'tr[ng-class="setselectedclass(account,selectedId)"]',
    invoiceDateSelector: 'td[sortable*="InvoiceDate"] span',
    invoiceFileSelector: 'td[sortable*="DisplayId"] a',
    invoiceAccountNumberSelector: 'td[sortable*="DisplayAccountNumber"] span',
    accountsScrapingStatus: {}, // to keep track of the accounts gas and power invoices scraping result
    downloadBillPdfPath: '/files/',
    scrapeOnlyMostRecentCommodityInvoiceForEachAccount: true,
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
        await randomSleepDuration(debug);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (87 in this case) but kept here only as we start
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
        .andWhere({utility_company_id: 87})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page) {

    const profiles = await getProfilesFromPage(page);

    // loop over the profiles and scrape their accounts invoices
    for (let i = 0; i < profiles.length; i++) {
        await randomSleepDuration(debug);
        debug(`[${loginDetails.online_access_username}]: START scraping profile [${profiles[i].name}]: (${i + 1}/${profiles.length})`);

        if (await profileOnlyHasInactiveAccounts(page, profiles[i], i)) {
            debug(`[${loginDetails.online_access_username}]: Profile [${profiles[i].name}] has only inactive accounts, skipping it`);
            continue;
        } else {
            debug(`[${loginDetails.online_access_username}]: Profile [${profiles[i].name}] has active accounts, scraping it`);
            await scrapeProfileAccounts(page, profiles[i], i);
        }

        debug(`[${loginDetails.online_access_username}]: END scraping profile [${profiles[i].name}]: (${i + 1}/${profiles.length})`);
    }
}

async function getProfilesFromPage(page) {

    await page.waitForSelector(dashboardSelectors.dropDownItemsSelector);
    await randomSleepDuration(debug);

    const allItems = await page.$$(dashboardSelectors.dropDownItemsSelector);
    let profiles = [];
    for (let i = 0; i < allItems.length; i++) {
        const item = allItems[i];
        if (i > 0 && await item.$('.divider')) {
            debug(`[${loginDetails.online_access_username}] Found a .divider, stopping the loop`);
            break;
        }
        const profileItem = await item.$(dashboardSelectors.profileItemSelector);
        const profileName = await page.evaluate(el => el.textContent?.trim(), profileItem);
        debug(`[${loginDetails.online_access_username}] Found profile: ${profileName}`);
        profiles.push({name: profileName, element: profileItem});
    }
    debug(`[${loginDetails.online_access_username}] Found total of (${profiles.length}) profiles`);
    return profiles;
}

async function profileOnlyHasInactiveAccounts(page, profile) {

    if (await page.$(dashboardSelectors.dismissInactiveAccountsButton)) {
        await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.dismissInactiveAccountsButton);
    }

    await randomSleepDuration(debug);
    await page.evaluate(el => el.click(), profile.element);

    try {
        await page.waitForSelector(dashboardSelectors.dismissInactiveAccountsButton, {timeout: 10000, visible: true});
        return true;
    } catch (e) {
        return false;
    }
}

async function scrapeProfileAccounts(page, profile) {

    await page.evaluate(el => el.click(), profile.element);

    await clickInvoicesHistoryMenuIfNeeded(page);

    debug(`[${loginDetails.online_access_username}]:[${profile.name}] START scraping..`);

    await selectFromToDatesInterval(page);

    await randomSleepDuration(debug, 10, 15);

    await changeAngularPageSize(page, dashboardSelectors.gasAngularControllerScope, dashboardSelectors.pageSizeToUse); // 100% frontend

    await randomSleepDuration(debug);

    await changeAngularPageSize(page, dashboardSelectors.powerAngularControllerScope, dashboardSelectors.pageSizeToUse); // 100% frontend

    await randomSleepDuration(debug);

    // here all available accounts invoices are loaded, we can start scraping them

    await scrapeInvoicesFromPage(page, profile);

    debug(`[${loginDetails.online_access_username}]:[${profile.name}] END scraping.`);

}

async function clickInvoicesHistoryMenuIfNeeded(page) {
    if (!(await browserHelper.getElementByTextContent('Invoice History', 'div > h3'))) {
        const invoicesMenuItem = await browserHelper.getElementByTextContent('Invoices', 'li.submenu');
        await invoicesMenuItem.click();

        await page.waitForSelector(dashboardSelectors.invoiceHistoryAnchor, {visible: true})
        await browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.invoiceHistoryAnchor);

        await randomSleepDuration(debug);
    }
}

async function selectFromToDatesInterval(page) {

    debug(`[${loginDetails.online_access_username}] Selecting date range.. from: ${dashboardSelectors.fromDate} to: ${dashboardSelectors.toDate}`);

    await page.evaluate((datePickerSelector, fromDate, toDate) => {
        $(datePickerSelector).eq(0).datepicker('setDate', fromDate); // gas
        $(datePickerSelector).eq(1).datepicker('setDate', toDate); // gas
        $(datePickerSelector).eq(2).datepicker('setDate', fromDate); // power
        $(datePickerSelector).eq(3).datepicker('setDate', toDate); // power
    }, dashboardSelectors.datePickerSelector, dashboardSelectors.fromDate, dashboardSelectors.toDate);

    // gas
    if (await browserHelper.isElementIsVisible(await page.$(dashboardSelectors.applyDateRangeButtonGas))) {
        await Promise.all([
            browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.applyDateRangeButtonGas),
            page.waitForResponse(response => response.url().includes('api/billing/GetInvoicesByAccount?'))
        ]);
    }
    await randomSleepDuration(debug);
    // power
    if (await browserHelper.isElementIsVisible(await page.$(dashboardSelectors.applyDateRangeButtonPower))) {
        await Promise.all([
            browserHelper.clickAndBypassProtocolTimeoutErrorIfNeeded(dashboardSelectors.applyDateRangeButtonPower),
            page.waitForResponse(response => response.url().includes('api/billing/GetInvoicesByAccount?'))
        ]);
    }

    await randomSleepDuration(debug);
    debug(`[${loginDetails.online_access_username}] Date range applied`);
}

async function changeAngularPageSize(page, controllerSelector, pageSize) {

    debug(`[${loginDetails.online_access_username}]: Changing Angular page size to ${pageSize}..`);
    // set pages to the maximum
    await page.evaluate((controllerSelector, pageSize) => {
        const __scope = angular.element(document.querySelector(controllerSelector)).scope();
        __scope.tableParams.$params.count = pageSize;
        __scope.$apply();
    }, controllerSelector, pageSize);

    // wait for the pagination to disappear
    await page.waitForSelector(`${controllerSelector} ${dashboardSelectors.paginationDivSelector}`, {hidden: true});
    debug(`[${loginDetails.online_access_username}]: Angular page size changed to ${pageSize}`);
}

async function scrapeInvoicesFromPage(page, profile) {

    await scrapeCommodityInvoicesFromPage(page, profile, "gas");

    await scrapeCommodityInvoicesFromPage(page, profile, "power");

    debug(`[${loginDetails.online_access_username}]:[${profile.name}] Scraping invoices finished`);
}

async function scrapeCommodityInvoicesFromPage(page, profile, commodity) {

    debug(`[${loginDetails.online_access_username}]:[${profile.name}] Scraping ${commodity} invoices if any..`);
    const invoices = await page.$$(`${dashboardSelectors[`${commodity}AngularControllerScope`]} ${dashboardSelectors.invoiceRowSelector}`);
    debug(`[${loginDetails.online_access_username}]:[${profile.name}][${commodity}] Found (${invoices.length}) invoices. Scraping the most recent one for each account..`);

    for (let i = 0; i < invoices.length; i++) {

        const invoice = invoices[i];

        const invoiceAccountNumber = await invoice.$eval(dashboardSelectors.invoiceAccountNumberSelector, el => el.textContent?.replace(/\s/g, "").trim());
        if (!invoiceAccountNumber) {
            debug(`[${loginDetails.online_access_username}]:[${profile.name}][${commodity}] Could not parse the account number for the invoice. Skipping..`);
            continue;
        }

        if (dashboardSelectors.scrapeOnlyMostRecentCommodityInvoiceForEachAccount && !dashboardSelectors.accountsScrapingStatus[invoiceAccountNumber]) {
            dashboardSelectors.accountsScrapingStatus[invoiceAccountNumber] = {gas: false, power: false}; // looks like same account could have both gas and power invoices. Not sure but just in case.
        }

        if (dashboardSelectors.scrapeOnlyMostRecentCommodityInvoiceForEachAccount && dashboardSelectors.accountsScrapingStatus[invoiceAccountNumber][commodity]) {
            debug(`[${loginDetails.online_access_username}]:[${profile.name}][${commodity}] the most recent Invoice for ${invoiceAccountNumber} is already scraped.`);
            continue;
        }

        const invoiceDate = await invoice.$eval(dashboardSelectors.invoiceDateSelector, el => el.textContent?.trim()?.replace(/(\d{2})-(\d{2})-(\d{4})/, "$3$1$2"));
        const invoiceNumber = await invoice.$eval(dashboardSelectors.invoiceFileSelector, el => el.textContent?.replace(/\s/g, "").trim());
        if (!invoiceDate || !invoiceNumber) {
            debug(`[${loginDetails.online_access_username}]:[${profile.name}][${commodity}] Could not parse the invoice date/number. Skipping..`);
            continue;
        }

        debug(`[${loginDetails.online_access_username}]:[${profile.name}][${commodity}] Scraping invoice ${invoiceNumber} of account ${invoiceAccountNumber}`);

        const scrapingResult = await scrapeInvoiceFileFromPage(page, profile, invoice, {
            invoiceDate,
            invoiceNumber,
            invoiceAccountNumber
        });

        if (dashboardSelectors.scrapeOnlyMostRecentCommodityInvoiceForEachAccount && scrapingResult) {
            dashboardSelectors.accountsScrapingStatus[invoiceAccountNumber][commodity] = true;
        }
    }
}

async function scrapeInvoiceFileFromPage(page, profile, invoiceElementHandle, invoiceInfo) {

    let invoiceFileNameFromServer;

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);

    const {invoiceDate, invoiceNumber, invoiceAccountNumber} = invoiceInfo;

    try {
        const downloadPdfLink = await invoiceElementHandle.$(dashboardSelectors.invoiceFileSelector);

        await downloadPdfLink.evaluate(element => {
            element.removeAttribute('target');
        });

        const [, invoiceResponse] = await Promise.all([
            downloadPdfLink.click(),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.downloadBillPdfPath))
        ]);

        if (invoiceResponse.status() !== 200) {
            debug(`[${loginDetails.online_access_username}]:[${profile.name}] Could not download the invoice ${invoiceNumber} Skipping..`);
            return;
        }

        const contentDispositionHeader = invoiceResponse.headers()['content-disposition'];

        if (contentDispositionHeader) {
            debug(contentDispositionHeader)
            invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
        }

        if (!invoiceFileNameFromServer) {
            debug(`[${loginDetails.online_access_username}]:[${profile.name}] Could not parse the invoice file name from the server. Skipping..`);
            return;
        }

    } catch (e) {
        debug(`[${loginDetails.online_access_username}]:[${profile.name}] Could not download the invoice ${invoiceNumber} Skipping.. | Error: ${e}`);
        return;
    }

    debug(`[${loginDetails.online_access_username}]:[${profile.name}] Invoice ${invoiceNumber} of account ${invoiceAccountNumber} is downloaded. Adjusting filename..`);

    const targetBillFileName = `${vendor}_${invoiceAccountNumber}_${invoiceDate}_${invoiceNumber}.pdf`;

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    await randomSleepDuration(debug, 15, 20);
    debug(`[${loginDetails.online_access_username}]:[${profile.name}] Invoice ${invoiceNumber} of account ${invoiceAccountNumber} is downloaded and saved as ${targetBillFileName}`);
    return true;
}

main()
