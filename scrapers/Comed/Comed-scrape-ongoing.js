require("dotenv").config()
const debug = require('debug')('ep-scraper:comed');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const fs = require('fs');
const path = require('path');

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, 
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    defaultTimeout: 60 * 1000,
    __customLoginWaitOptions: {waitUntil: 'networkidle2'},
    debugAPIHeadersAndResponse: false,
    scraperId: 7,
    // headless: false
}

let loginDetails = {
    loginUrl: 'https://secure.comed.com/accounts/login',
    usernameSelector: '#signInName',
    passwordSelector: '#password',
    loginButtonSelector: 'button#next',
    loginSuccessSelector: '[aria-label="Sign Out"],.customer-info',
    badCredentialsSelector: "#pageErrorLeft strong",
    invalidFormDataEntered: '.itemLevel p',
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    accountDetailsApiPath: 'https://secure.comed.com/.euapi/mobile/custom/auth/accounts/___ACCOUNT_NUMBER___',
    accountBillPdf: 'https://secure.comed.com/.euapi/mobile/custom/auth/accounts/___ACCOUNT_NUMBER___/billing/___BILL-DATE___/pdf',
    accountBillPdfSelector: 'button[ng-click="download()"]',
    viewAccountSelector: '[ng-click="viewAccount(row, $event)"]',
    billDetailsWebsiteUrl: 'https://secure.comed.com/MyAccount/MyBillUsage/pages/secure/MyBillDetails.aspx',
    accountsListAPIPath: 'euapi/mobile/custom/auth/accounts?includeHidden=true',
    accountDetailsRequestHeaders: {},
    accountBillPdfRequestHeaders: {},
}


const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts, acctNums} = await getAccounts(78);

    for (let account of uniqueAccounts.filter(acc => /comed.com/.test(acc.online_access_url))) {
        // await randomSleepDuration(debug, 300,600)
        const baseError = {
            utility_company_scraper_id: 7, //TODO: Update this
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

    debug(`[${loginDetails.online_access_username}]: get all available accounts numbers`);
    let accounts = await getAllAccounts(page);
    console.log("accounts", accounts)
    console.log("acctNums", acctNums)
    accounts = accounts.filter(acc => acctNums.includes(acc.accountNumber))
    console.log("accounts after filter", accounts)

    debug(`[${loginDetails.online_access_username}]: accounts`, accounts.length, customPuppeteerLaunchOptions.debugAPIHeadersAndResponse ? JSON.stringify(accounts) : '');

    if (accounts.length) {
        await refreshAPIRequestHeaders(page);
    }

    for (let i = 0; i < accounts.length; i++) {

        // refresh headers once in a while, for example every 20 accounts
        if (i && i % 20 === 0) {
            await refreshAPIRequestHeaders(page);
        }
        debug(`[${loginDetails.online_access_username}]: START scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);

        const account = accounts[i];
        await scrapeAccount(page, account);

        debug(`[${loginDetails.online_access_username}]: END scraping account ${i + 1} of ${accounts.length} | ${accounts[i].accountNumber}`);
        await randomSleepDuration(debug, 5, 10);
    }

}

async function scrapeAccount(page, account) {

    try {

        let accountDetails = await getAccountDetailsFromApi(page, account);
        if (!accountDetails.success) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error fetching account details`, JSON.stringify(accountDetails));
        }
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: billDate raw`, accountDetails.data.BillingInfo.billDate);
        const billDate = accountDetails.data.BillingInfo.billDate.split('T')[0];
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: billDate formatted`, billDate);
        let billPdfResponse = await getBillPdfFromApi(page, account, billDate);
        if (!billPdfResponse.success) {
            debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error fetching bill pdf`, JSON.stringify(billPdfResponse));
            return;
        }

        billPdfResponse = billPdfResponse.data.billImageData;
        const pdfFileName = `${vendor}_${account.accountNumber}_${billDate.replace(/-/g,"")}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Saving bill pdf to file`, pdfFileName);
        saveBufferToFile(billPdfResponse, path.join(browserHelper.__downloadPath, pdfFileName));
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Saving bill pdf to file`, pdfFileName, '... Done');
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Error scraping account`, err);
    }
}

async function refreshAPIRequestHeaders(page) {

    // refresh account details API request headers
    debug(`[${loginDetails.online_access_username}]: Refreshing account details API request headers...`);
    const [, accountDetailsResponse] = await Promise.all([
        page.reload(),
        page.waitForResponse(response => response.url().match(/euapi\/mobile\/custom\/auth\/accounts\/\d+$/) && response.request().method() === 'GET' && response.status() === 200)
    ])
    debug(`[${loginDetails.online_access_username}]: Refreshing account details API request headers... Done`);

    // refresh PDF file API request headers
    debug(`[${loginDetails.online_access_username}]: Refreshing PDF file API request headers...`);
    // downloadPdf and record the API request headers
    await page.waitForSelector(dashboardSelectors.accountBillPdfSelector);
    const [, pdfResponse] = await Promise.all([
        page.click(dashboardSelectors.accountBillPdfSelector),
        page.waitForResponse(response => response.url().match(/\/pdf$/) && response.request().method() === 'GET' && response.status() === 200
        )]);
        
    debug(`[${loginDetails.online_access_username}]: Refreshing PDF file API request headers... Done`);

    debug(`[${loginDetails.online_access_username}]: Deleting all PDFs without [${vendor}] Prefix before proceeding...`);

    dashboardSelectors.accountDetailsRequestHeaders = accountDetailsResponse.request().headers();
    dashboardSelectors.accountBillPdfRequestHeaders = pdfResponse.request().headers();

    await randomSleepDuration(debug, 30, 40)
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
}

async function getAccountDetailsFromApi(page, account) {
    const accountDetailsRequestObject = {
        headers: dashboardSelectors.accountDetailsRequestHeaders,
        url: dashboardSelectors.accountDetailsApiPath.replace('___ACCOUNT_NUMBER___', account.accountNumber)
    }
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Fetching account details...` + (customPuppeteerLaunchOptions.debugAPIHeadersAndResponse ? ` | request Object: ${JSON.stringify(accountDetailsRequestObject)}` : ''));
    const response = await executeApiCall(page, accountDetailsRequestObject);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Fetching account details Done` + (customPuppeteerLaunchOptions.debugAPIHeadersAndResponse ? ` | response: ${JSON.stringify(response)}` : ''));
    return response;
}

async function getBillPdfFromApi(page, account, billDate) {

    const billPdfUrl = dashboardSelectors.accountBillPdf.replace('___ACCOUNT_NUMBER___', account.accountNumber).replace('___BILL-DATE___', billDate);
    const PdfFileRequestObject = {
        headers: dashboardSelectors.accountBillPdfRequestHeaders,
        url: billPdfUrl
    };
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Fetching bill pdf...` + (customPuppeteerLaunchOptions.debugAPIHeadersAndResponse ? ` | request Object: ${JSON.stringify(PdfFileRequestObject)}` : ''));
    const response = await executeApiCall(page, PdfFileRequestObject);
    debug(`[${loginDetails.online_access_username}][${account.accountNumber}]: Fetching bill pdf Done` + (customPuppeteerLaunchOptions.debugAPIHeadersAndResponse ? ` | response: ${JSON.stringify(response.success)}` : ''));
    return response;
}

async function executeApiCall(page, requestObject) {
    return await page.evaluate(async (requestObject) => {
        const response = await fetch(requestObject.url, {
            headers: requestObject.headers
        })
        if (!response.ok) {
            console.log("response error", JSON.stringify(response));
            return {success: false, data: response.statusText};
        }
        const jsonResponse = await response.json();
        console.log("API response", requestObject.url, JSON.stringify(jsonResponse));
        return jsonResponse;
    }, requestObject);
}

async function getAllAccounts(page) {
    try {
        let landedOnAccountSelectionPage = false;
        debug(`[${loginDetails.online_access_username}]: Trying to load bill detailed page...`);
        // load bill details page, for some accounts, this opens the right page with default account selected and sometimes it redirects to accounts selection page
        await page.goto(dashboardSelectors.billDetailsWebsiteUrl);
        await randomSleepDuration(debug, 20, 30)
        if (await page.$(dashboardSelectors.viewAccountSelector)) {
            // this means we were redirected to accounts selection page, so we click ont the first one, just to have a default account selected
            debug(`[${loginDetails.online_access_username}]: Redirected to accounts selection page. Proceeding to select first account...`);
            await Promise.all([
                page.click(dashboardSelectors.viewAccountSelector),
                page.waitForNavigation({waitUntil: 'networkidle2'})
            ]);
            landedOnAccountSelectionPage = true;
        }
        debug(`[${loginDetails.online_access_username}]: Intercepting accounts list from API...`);
        // now load details page
        const [, allAccounts] = await Promise.all([
            landedOnAccountSelectionPage ? page.goto(dashboardSelectors.billDetailsWebsiteUrl) : page.reload(),
            page.waitForResponse(response => response.url().includes(dashboardSelectors.accountsListAPIPath) && response.request().method() === 'GET' && response.status() === 200)
        ])
        const accounts = await allAccounts.json();
        if (!accounts.success) {
            debug(`[${loginDetails.online_access_username}]: Error fetching accounts #1`, JSON.stringify(accounts));
            return;
        }
        return accounts.data;
    } catch (e) {
        debug(`[${loginDetails.online_access_username}]: Error fetching accounts #2`, e);
        return []
    }

}

/* this code snippet is from comed website */
function saveBufferToFile(input, fileName) {

    var _keyStr = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";

    var removePaddingChars = function (input) {
        var lkey = _keyStr.indexOf(input.charAt(input.length - 1));
        if (lkey == 64) {
            return input.substring(0, input.length - 1);
        }
        return input;
    };

    var decode = function (input, arrayBuffer) {
        //get last chars to see if are valid
        input = removePaddingChars(input);
        input = removePaddingChars(input);

        var bytes = parseInt((input.length / 4) * 3, 10);

        var uarray;
        var chr1, chr2, chr3;
        var enc1, enc2, enc3, enc4;
        var i = 0;
        var j = 0;

        if (arrayBuffer)
            uarray = new Uint8Array(arrayBuffer);
        else
            uarray = new Uint8Array(bytes);

        input = input.replace(/[^A-Za-z0-9\+\/\=]/g, "");

        for (var i = 0; i < bytes; i += 3) {
            //get the 3 octects in 4 ascii chars
            enc1 = _keyStr.indexOf(input.charAt(j++));
            enc2 = _keyStr.indexOf(input.charAt(j++));
            enc3 = _keyStr.indexOf(input.charAt(j++));
            enc4 = _keyStr.indexOf(input.charAt(j++));

            chr1 = (enc1 << 2) | (enc2 >> 4);
            chr2 = ((enc2 & 15) << 4) | (enc3 >> 2);
            chr3 = ((enc3 & 3) << 6) | enc4;

            uarray[i] = chr1;
            if (enc3 != 64) uarray[i + 1] = chr2;
            if (enc4 != 64) uarray[i + 2] = chr3;
        }

        return uarray;
    }

    var pdfBytes = decode(input);
    var pdfBuffer = new Buffer(pdfBytes);
    const isXml = pdfBuffer.toString().startsWith('<?xml version=');
    if (isXml) {
        throw new Error('Invalid PDF! ' + pdfBuffer.toString());
    }
    fs.writeFileSync(fileName, pdfBuffer);
}

main()
