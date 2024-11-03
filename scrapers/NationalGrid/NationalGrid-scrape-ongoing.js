require("dotenv").config()
const debug = require('debug')('ep-scraper:nationalgrid');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    getAccounts, ensureFileIsSavedWithCorrectName,
    deleteFilesWithoutPrefix, filesExist
} = require("../../helpers/scraperHelpers");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    scraperId: 17 //TODO update this
}

let loginDetails = {
    loginUrl: 'https://myaccount.nationalgrid.com/s/login/?region=masselec&customer_type=home&startURL=/s/bill-history',
    usernameSelector: '#signInName',
    passwordSelector: '#password',
    loginButtonSelector: 'button#interceptButton',
    loginSuccessSelector: 'c-ngp_-account-bar',
    badCredentialsSelector: '#claimVerificationServerError',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    switchAccountPage: "https://myaccount.nationalgrid.com/s/",
    accountItemSelector: '.list-view-rw.flex-check1',
    nextPageButtonSelector: '[data-id="next"]:not(.btndisabled):not(.pagination-btn)',
    accountBillHistoryPage: 'https://myaccount.nationalgrid.com/s/bill-history?billingAccountRoleId=_______ACCOUNT_ID_______',
    downloadedFileName: "document.pdf",
    billRowSelector: '.activity-table.table-row',
    downloadPDFButtonSelector: '#download',
    billDateSelector: 'p lightning-formatted-date-time',
    billFileUrl: 'https://myaccount.nationalgrid.com/s/viewbillpdf?billingAccountRoleId=_______ACCOUNT_ID_______&billId=_______BILL_ID_______',
    iframePDFViewerSelector: 'iframe[src*="web/viewer.html"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(22);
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
        debug(`[${loginDetails.online_access_username}] Going to switch account page..`);
        await page.goto(dashboardSelectors.switchAccountPage);
        await page.waitForSelector(dashboardSelectors.accountItemSelector);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }

    let accounts = await getAccountsList(page, account);

    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        await scrapeAccount(page, accounts[i]);
        await randomSleepDuration(debug)
    }
}

async function scrapeAccount(page, account) {

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Scraping account...`);
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
    try {
        await openAccountBillsPage(page, account);

        const firstBill = await page.$(dashboardSelectors.billRowSelector);
        if (!firstBill) {
            return debug(`[${loginDetails.online_access_username}][${account.accountNumber}] No bills found...`);
        }

        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Found first bill...`);
        const billDate = await getBillDate(page, firstBill);
        const billId = await firstBill.$eval('a span', span => span.getAttribute('data-id'));
        const billFileName = `${vendor}_${account.accountNumber}_${billDate}.pdf`;
        const billViewLink = dashboardSelectors.billFileUrl.replace('_______ACCOUNT_ID_______', account.id).replace('_______BILL_ID_______', billId);
        await downloadBillPDF(page, account, billViewLink, billFileName);
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Bill downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Error scraping account...`, err);
    }
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

async function openAccountBillsPage(page, account) {

    try {
        await page.goto(dashboardSelectors.accountBillHistoryPage.replace('_______ACCOUNT_ID_______', account.id));
        await page.waitForSelector(dashboardSelectors.billRowSelector);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] ignoring`);
    }

    debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Account loaded account...`);
}

async function getBillDate(page) {
    const billDateRaw = await page.evaluate(
        (billDateSelector) => {
            const iframe = document.createElement("iframe");
            document.body.appendChild(iframe);
            const nativeQuerySelector = iframe.contentWindow.document.querySelector.bind(document);
            document.body.removeChild(iframe);
            return nativeQuerySelector(billDateSelector)?.innerText.trim()
        }, dashboardSelectors.billDateSelector);

    return formatDateToYYYYMMDD(billDateRaw);
}

async function downloadBillPDF(page, account, billViewLink, billFileName) {

    try {
        await page.goto(billViewLink, {waitUntil: 'networkidle0'});
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] ignoring`);
    }

    const iframeElement = await page.waitForSelector(dashboardSelectors.iframePDFViewerSelector);
    const iframe = await iframeElement.contentFrame();
    await iframe.waitForSelector(dashboardSelectors.downloadPDFButtonSelector);
    await iframe.click(dashboardSelectors.downloadPDFButtonSelector);
    await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName], null, 60000);

    try {
        await filesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName]);
    } catch (e) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}] Retrying download...`);
        await iframe.click(dashboardSelectors.downloadPDFButtonSelector);
        await waitUntilFilesExist(browserHelper.__downloadPath, [dashboardSelectors.downloadedFileName]);
    }

    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, billFileName, dashboardSelectors.downloadedFileName);
}

async function getAccountsList(page) {
    debug(`[${loginDetails.online_access_username}] Getting accounts list..`);
    return await page.evaluate(async (accountSelector, nextPageButtonSelector) => {

        function getPageAccounts() {
            return Array.from(nativeQuerySelectorAll(accountSelector)).map(element => {
                const regex = /Acct # (\d+)/;
                return {
                    id: element.querySelector('[title="https://myaccount.nationalgrid.com/s/account-overview"]').getAttribute('data-id'),
                    accountNumber: element.innerText.match(regex) ? element.innerText.match(regex)[1] : null
                }
            })
        }

        const uniqueById = (arr) => {
            return Array.from(new Map(arr.map(item => [item.id, item])).values());
        };

        /* START REDIFINITION */
        /* they modified document.querySelector*, so we need a way to use the original ones */
        const iframe = document.createElement("iframe");
        document.body.appendChild(iframe);
        const nativeQuerySelectorAll = iframe.contentWindow.document.querySelectorAll.bind(document);
        const nativeQuerySelector = iframe.contentWindow.document.querySelector.bind(document);
        document.body.removeChild(iframe);
        /* END REDIFINITION */

        const result = getPageAccounts();
        let page = 1
        // go through pagination
        while (nativeQuerySelector(nextPageButtonSelector)) {
            console.log(`Going to page ${++page}`);
            nativeQuerySelector(nextPageButtonSelector).click();
            await new Promise(resolve => setTimeout(resolve, 500));
            result.push(...getPageAccounts());
            console.log(`page ${page} done`);
        }

        return uniqueById(result.filter(account => account.id && account.accountNumber));

    }, dashboardSelectors.accountItemSelector, dashboardSelectors.nextPageButtonSelector);
}

main()
