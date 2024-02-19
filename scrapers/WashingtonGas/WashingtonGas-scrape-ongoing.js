require("dotenv").config()
const debug = require('debug')('ep-scraper:washingtongas');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist
} = require("../../helpers/scraperHelpers");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    __clickUsingEvaluate: true,
    __downloadPath: null,
    __enablePageDebugging: false,
    // __proxyUsername: '_____',
    // __proxyPassword: '_____',
    // args: ['--proxy-server=brd.superproxy.io:22225'],
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 17
}

let loginDetails = {
    loginUrl: "https://my.washingtongas.com/portal",
    usernameSelector: "#txtLogin",
    passwordSelector: "#txtpwd",
    loginButtonSelector: "#btnlogin",
    loginSuccessSelector: "h1.godomornig",
    badCredentialsSelector: ".toast.toast-error",
    invalidFormDataEntered: "span.error_messagecommon",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    viewBillSelector: '#btnviewbill',
    accountsItemInListSelector: '#UlddlAddress li',
    invoiceNumberSelector: '#HdnInvoiceID_dashboard'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.submitFormPromise = overrideSubmitFormPromise

    /*const uniqueAccounts = [
        {
            online_access_username: '__',
            online_access_password: '___!'
        },
    ]*/
    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17,
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
            await savePuppeteerError(baseError, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (164 in this case) but kept here only as we start
async function getAccounts() {
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 164})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount(page, account) {
    const accounts = await getAccountsListFromSelectDiv(page);
    debug('Found', accounts.length, "accounts");
    await randomSleepDuration(debug);
    if (!accounts.length) {
        return;
    }
    for (let i = 0; i < accounts.length; i++) {
        debug("[", accounts[i].name, "] ----------- START  -----------");
        await scrapeAccount(page, accounts[i], account);
        await randomSleepDuration(debug)
        debug("[", accounts[i].name, "] -----------  END   -----------");
    }
}

async function scrapeAccount(page, account) {
    // if we are already on the desired account page or not
    if (account.number !== (await page.evaluate(() => window.databindtoreccuringgrid?.accountNumber))) {
        await browserHelper.elementClickUsingEvaluate(`${dashboardSelectors.accountsItemInListSelector}[addressid="${account.addressId}"]`);
    } else {
        await page.reload();
    }

    let accountInvoices = []
    await page.waitForResponse(async function (response) {
        if (response.url().includes('/GetBillingHistory') && response.status() === 200) {
            try {
                const body = await response.json();
                accountInvoices = accountInvoices.concat(JSON.parse(body.d).Data);
            } catch (e) {
                debug(e);
            }
            return true
        }
        return false
    })
    if (!accountInvoices.length) {
        debug("[", account.name, "] : Found no invoices!")
        return;
    }
    await randomSleepDuration(debug);
    const mostRecentInvoice = accountInvoices[0];
    const accountNumber = await page.evaluate(() => window.databindtoreccuringgrid?.accountNumber);
    if (!accountNumber) {
        debug("[", account.name, "] : Couldn't find the account number!..");
        return;
    }
    const {invoiceDate, invoiceId} = mostRecentInvoice;
    debug("[", account.name, "] : Found", accountInvoices.length, 'invoices. Downloading the most recent one...', invoiceId);
    const billFileName = `${vendor}_${accountNumber}_${invoiceDate}_${invoiceId}.pdf`;
    // set the pdf filename to some global window property
    await page.evaluate((billFileName) => window.__billFileName = billFileName, billFileName);
    // override the saveByteArray function they have to re-set the pdf file name
    await page.addScriptTag({content: `${saveByteArray.toString()}`});
    // dont click until the invoiceId is loaded in the html, otherwise we might face "No bill was generated error"
    await page.waitForSelector(`${dashboardSelectors.invoiceNumberSelector}[value='${invoiceId}']`)
    debug("[", account.name, "] : Downloading started", billFileName);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillSelector);
    // wait for download to finish
    await waitUntilFilesExist(browserHelper.__downloadPath, [billFileName]);
    debug("[", account.name, "] : Downloading finished", billFileName);
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    let retryCount = 0;
    while (retryCount < 3) {
        try {
            await browserHelper.elementClickUsingEvaluate(loginButtonSelector);
            await browserHelper.page.waitForResponse(async function (response) {
                if (response.url().includes('/validateLogin')) {
                    try {
                        const responseTXT = await response.text();
                        debug("response text", responseTXT);
                        return !(responseTXT.includes('Your login attempt was unsuccessful')); // this is thrown sometimes, probably a bot detected or might be related to the VPN/Proxy I'm using. Retrying, it typically works
                    } catch (e) {
                        return true;
                    }
                }
                return false
            }, {timeout: 10 * 1000})
            await browserHelper.page.waitForSelector([loginDetails.loginSuccessSelector, loginDetails.badCredentialsSelector].join());
            break;
        } catch (e) {
            retryCount++;
            await randomSleepDuration(debug);
        }
    }
}

async function getAccountsListFromSelectDiv(page) {
    return await page.evaluate((selectSelector) => {
        let accounts = document.querySelectorAll(selectSelector);
        accounts = Array.from(accounts);
        return accounts.map(account => ({
            addressId: account.getAttribute('addressid'),
            name: account.textContent.trim().replace('Default', ''),
            number: account.textContent.trim().replace('Default', '').split(' ').pop()
        }));
    }, dashboardSelectors.accountsItemInListSelector);
}

function saveByteArray(reportName, byte) {
    const blob = new Blob([byte]);
    const link = document.createElement('a');
    link.href = window.URL.createObjectURL(blob);
    link.setAttribute('target', '_blank');
    link.download = window.__billFileName; // this is the change vs the original method, which was reportName + '.pdf
    link.click();
}

main()
