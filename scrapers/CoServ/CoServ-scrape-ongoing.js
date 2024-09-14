require("dotenv").config()
const debug = require('debug')('ep-scraper:coserv');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 9, // TODO update this
}

let loginDetails = {
    loginUrl: 'https://coserv.smarthub.coop/ui/#/login',
    usernameSelector: 'input[aria-label="Email"]',
    passwordSelector: 'input[aria-label="Password"]',
    loginButtonSelector: '[data-cy="signInButton"] button',
    loginSuccessSelector: '[data-mat-icon-name="nav-sign-out"], [aria-label="CUSTOMER OVERVIEW"]',
    badCredentialsSelector: '[data-cy="loginErrorMessage"] .ng-star-inserted',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    getAllAccountsApiPath: 'https://coserv.smarthub.coop/services/secured/user-data?userId=',
    getAccountBillApiPath: 'https://coserv.smarthub.coop/services/secured/billing/history/overview?acctNbr=',
    onlyScrapeMostRecentBill: true,
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise;

    const {uniqueAccounts, acctNums} = await getAccounts(674);

    for (const account of uniqueAccounts) {
        const baseError = {
            utility_company_scraper_id: 9, // TODO update this
            online_access_username: account.online_access_username
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, loginDetails, acctNums);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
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

    debug(`[${loginDetails.online_access_username}] getting accounts`);
    await Promise.all([
        page.goto(dashboardSelectors.getAllAccountsApiPath + loginDetails.online_access_username),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ])

    const accountsJsonDataJsonData = await page.evaluate(() => {
        return JSON.parse(document.querySelector('body').innerText)
    })

    debug(`[${loginDetails.online_access_username}] Found (${accountsJsonDataJsonData.length}) accounts:`, JSON.stringify(accountsJsonDataJsonData));

    for (let i = 0; i < accountsJsonDataJsonData.length; i++) {
        const account = accountsJsonDataJsonData[i];
        debug(`[${loginDetails.online_access_username}][${i + 1}/${accountsJsonDataJsonData.length}] Scraping account:`, account.account);
        try {
            await scrapeAccount(page, account);
        } catch (e) {
            debug(`[${loginDetails.online_access_username}]: Error scraping account:`, account.account, e);
        }
        debug(`[${loginDetails.online_access_username}][${i + 1}/${accountsJsonDataJsonData.length}] Finished scraping account:`, account.account);
    }
}

async function scrapeAccount(page, account) {

    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${loginDetails.online_access_username}][${account.account}] getting bills`);

    await Promise.all([
        page.goto(dashboardSelectors.getAccountBillApiPath + account.account),
        page.waitForNavigation({waitUntil: 'networkidle0'})
    ])

    let bills = await page.evaluate(() => {
        return JSON.parse(document.querySelector('body').innerText)
    })

    if (!bills.length) {
        return debug(`[${loginDetails.online_access_username}][${account.account}] No bills found!`);
    }

    debug(`[${loginDetails.online_access_username}][${account.account}] Found (${bills.length}) bills:`, JSON.stringify(bills));

    if (dashboardSelectors.onlyScrapeMostRecentBill) {
        debug(`[${loginDetails.online_access_username}][${account.account}] only scraping the most recent bill...`);
        bills = [bills[0]];
    }

    // loop through each bill
    for (let i = 0; i < bills.length; i++) {
        debug(`[${loginDetails.online_access_username}][${account.account}] bill ${i + 1}/${bills.length} - START`);
        const bill = bills[i];

        const billDateTimeStamp = bill.billingDateTimestamp;
        const accountNumber = account.account;
        const billPdfUUIDQueryParam = bill.billProcessUuid;
        const systemOfRecordQueryParam = bill.systemOfRecord;
        const billDateQueryParam = new Date(billDateTimeStamp).toISOString().split('T')[0].replace(/-/g, '_');
        const billDatePDFSave = new Date(billDateTimeStamp).toISOString().split('T')[0].replace(/-/g, '');
        debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - billDateQueryParam ${billDateQueryParam} / billDatePDFSave ${billDatePDFSave} / accountNumber ${accountNumber} / billPdfUUID ${billPdfUUIDQueryParam} / systemOfRecord`, systemOfRecordQueryParam);

        // build the bill URL
        const billPDFLink = `https://coserv.smarthub.coop/services/secured/billPdfService/${billDateQueryParam}_${accountNumber}.pdf?account=${accountNumber}&timestamp=${billDateTimeStamp}&uuid=${billPdfUUIDQueryParam}&systemOfRecord=${systemOfRecordQueryParam}`;
        const billFileName = `${vendor}_${accountNumber}_${billDatePDFSave}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - billPDFLink:`, billPDFLink);

        const downloadedFileName = `${billDateQueryParam}_${accountNumber}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - download starting: billFileName ${billFileName}`);
        await openPDFPage(page, account, billPDFLink)

        await waitUntilFilesExist(browserHelper.__downloadPath, [downloadedFileName, billFileName]);
        await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, downloadedFileName);
        debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - downloaded finished:`, billFileName);

        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
        await randomSleepDuration(debug, 10, 15); // slowing down API calls
        debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - END`);
    }
}

async function overrideSubmitFormPromise(loginButtonSelector) {

    await this.page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});

    await Promise.all(
        [
            this.page.click(loginButtonSelector),
            Promise.any([
                this.page.waitForNavigation({waitUntil: 'networkidle0'}),
                this.page.waitForSelector(loginDetails.badCredentialsSelector)
            ])
        ]);

    if (!(await this.page.$(loginDetails.usernameSelector))) {
        debug(`[${loginDetails.online_access_username}] - reloading...`); // sometimes after successfully logging in, the page is not fully loaded/redirected so we reload it
        await this.page.reload();
    }
}

async function openPDFPage(page, account, billPDFLink) {
    try {
        await page.goto(billPDFLink);
    } catch (err) {
        if (!err.message.match(/ERR_ABORTED/)) {
            throw err;
        }
    }
}

main()
