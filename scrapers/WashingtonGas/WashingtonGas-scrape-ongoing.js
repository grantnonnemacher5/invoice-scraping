require("dotenv").config()
const debug = require('debug')('ep-scraper:washingtongas');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists
} = require("../../helpers/scraperHelpers");
const {DateTime} = require("luxon");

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
}

let loginDetails = {
    loginUrl: "https://my.washingtongas.com/portal",
    usernameSelector: "#txtLogin",
    passwordSelector: "#txtpwd",
    loginButtonSelector: "#btnlogin",
    loginSuccessSelector: "h1.godomornig",
    invalidFormDataEntered: "span.error_messagecommon",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    const {uniqueAccounts, acctNums} = await getAccounts();

    /*const uniqueAccounts = [
        {
            online_access_username: '__',
            online_access_password: '___!'
        },
    ]*/
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        browserHelper.submitFormPromise = overrideSubmitFormPromise
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", loginDetails.online_access_username, err)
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
    debug("global scrape...")
}

async function overrideSubmitFormPromise(loginButtonSelector) {
    let retryCount = 0;
    debug("logging in...", loginButtonSelector)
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
                        debug("Successfully logged in.");
                        return true;
                    }
                }
                return false
            })
            await browserHelper.page.waitForNetworkIdle();
            break;
        } catch (e) {
            retryCount++;
            await randomSleepDuration(debug, 5, 10)
            debug(`Failed to submit the form. Retrying n=${retryCount}`, e);
        }
    }
}

main()
