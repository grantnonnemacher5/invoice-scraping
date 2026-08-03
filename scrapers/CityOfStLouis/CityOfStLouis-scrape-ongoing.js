require("dotenv").config()
const debug = require('debug')('ep-scraper:cityofstlouis');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError}  = require("../../helpers/errorHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 60 * 1000,
    scraperId: 16,
    headless: false
}

let loginDetails = {
    initialUrl: 'https://stlo-egov.aspgov.com/Click2GovCX/index.html',
    logInLinkSelector: 'a[href*="logonuser.html?"]',
    usernameSelector: "input[name='email.emailId']",
    passwordSelector: "input[name='password']",
    loginButtonSelector: '#submitButton',
    goToLoginPageButtonSelector: 'a#loginLink',
    loginSuccessSelector: 'a[href*="logoffuser.html?"]',
    invalidFormDataEntered: ".with-errors li",
    badCredentialsSelector: ".alert-danger p",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};

const dashboardSelectors = {
    selectAccountSelector: 'a[title="Select Account"]',
    accountListItemSelector: 'tbody tr a[href*="accountinformation"]',
    viewLatestBillLinkSelector: 'p a[href*="billingdetail.html?"]',
    tableDataRowSelector: '#contentPanel > .labelrow',
    invoiceElementSelector: '#contentPanel'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_USERNAMES = ['********']

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(542, {EXCLUDED_USERNAMES, dateThreshold: 30});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 16,
            online_access_username: loginDetails.online_access_username,
        }

        try {
            await openLoginPage();
            await browserHelper.logIn(loginDetails);
            // Per-login filter: use this account's own acct_nums (not a global
            // flat list) so multi-account logins scrape only what they own.
            await scrapeGlobalAccount(account, account.acct_nums || []);
        } catch (err) {
            debug(err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            if (await browserHelper.page.$('.cf-error-footer')) {
                debug("Error scrapping account: (", loginDetails.online_access_username, ") blocked by Cloudflare ! :-(");
            } else {
                debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            }
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }
    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(account, acctNums=[]) {

    const page = browserHelper.page;

    if (!(await openSelectAccountPage(page))) {
        debug(`[${account.online_access_username}]: could not find select account link!`);
        return;
    }

    // get list of accounts from the table (link & name)
    let accounts = await getAccountsLinksAndNamesFromTable(page);
    debug(`[${account.online_access_username}]: portal lists ${accounts.length} accounts; target list has ${acctNums.length}`, JSON.stringify(accounts));

    // Filter portal rows against this login's own acct_nums, normalising out
    // leading zeros per hyphen-separated segment. StLouis serves padded
    // numbers ("000445803-000241572") while the DB mixes padded + unpadded,
    // so both sides must be normalised before comparison.
    //
    // If the caller passed no targets (e.g. a legacy call), fall back to
    // the old behaviour of scraping every row.
    if (acctNums && acctNums.length) {
        const normalizedTargets = acctNums.map(normalizeAcctNum);
        accounts = accounts.reduce((acc, row) => {
            const norm = normalizeAcctNum(row.name);
            const idx = normalizedTargets.findIndex(t => t === norm || norm.endsWith(t) || t.endsWith(norm));
            if (idx !== -1) acc.push({...row, dbAcctNum: acctNums[idx]});
            return acc;
        }, []);
        debug(`[${account.online_access_username}]: matched ${accounts.length} row(s) after normalisation`, JSON.stringify(accounts));
    }

    // loop over the accounts
    for (let i = 0; i < accounts.length; i++) {
        debug(`[${account.online_access_username}]: START scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
        await scrapeAccount(page, accounts[i]);
        debug(`[${account.online_access_username}]: END scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
    }
}

// Normalise by stripping leading zeros from EACH hyphen-separated segment.
//   "000445803-000241572" -> "445803-241572"
//   "445803-241572"       -> "445803-241572"
//   "0000"                -> "0"
function normalizeAcctNum(raw) {
    if (raw == null) return '';
    return String(raw).trim()
        .split('-')
        .map(seg => seg.replace(/^0+/, '') || '0')
        .join('-');
}

/** helpers **/

async function openLoginPage() {
    const page = await browserHelper.getPage();
    await page.goto(loginDetails.initialUrl);
    await page.waitForSelector(loginDetails.logInLinkSelector);
    await randomSleepDuration(debug);
    await browserHelper.elementClickUsingEvaluate(loginDetails.logInLinkSelector);
    await page.waitForSelector(loginDetails.usernameSelector);
    loginDetails.loginUrl = page.url();
}

async function openSelectAccountPage(page) {
    await randomSleepDuration(debug);
    const selectAccountsLink = await page.$eval(dashboardSelectors.selectAccountSelector, anchor => anchor?.href);
    if (!selectAccountsLink) {
        return;
    }
    await page.goto(selectAccountsLink);
    return true;
}

async function getAccountsLinksAndNamesFromTable(page) {
    return page.$$eval(dashboardSelectors.accountListItemSelector, anchors => {
        return anchors.map(function (anchor) {
            return {
                link: anchor.href,
                name: anchor.innerText
            }
        })
    });
}

async function clickOnLatestBillLinkIfItExists(page) {
    const viewBillLink = await page.$(dashboardSelectors.viewLatestBillLinkSelector);
    if (!viewBillLink) {
        return;
    }
    await randomSleepDuration(debug);
    try {
        await Promise.all(
            [
                browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewLatestBillLinkSelector),
                randomSleepDuration(debug, 50, 50)
            ]
        )
        return true;
    } catch (e) {
        debug("clickOnLatestBillLinkIfItExists", e);
    }
}

async function getFormattedBillDateFromPage() {
    // (the only available selectors are in the form of fiv > span > div:nth-child(1) > div:nth-child(2) > div:nth-child(1) etc
    // (which are not reliable) so I went with the below
    // This runs INSIDE the page (via page.evaluate or $eval)
    const billDate = await browserHelper.page.evaluate(() => {
      // Find all rows that match your row selector
      const row = document.querySelector('#contentPanel > .labelRow');

        if (row) {
          const rowText = row.textContent.replace("Bill Date: ", "").trim();

          return rowText;
        }

      return null; // not found
    });
    return billDate?.replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2").replace(/[^\d]/g, "");
}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    await randomSleepDuration(debug);

    // open account details page
    debug("I am navigating to a new account link: ", account.link)
    try {

        await page.goto(account.link, {waitUntil: 'networkidle0'});
    } catch(e) {
        debug("Failed to access account link: ", account.link)
        return
    }

    // locate the view latest bill link and click on it if it exists
    if (!(await clickOnLatestBillLinkIfItExists(page))) {
        debug(`[${account.name}]: could not find/click on latest bill link!`);
        return;
    }

    debug(`[${account.name}]: Landed on Bill Info page......`);

    const billDate = await getFormattedBillDateFromPage();
    if (!billDate) {
        debug(`[${account.name}]: could not find billDate!`);
        return;
    }

    // Filename uses the DB-stored account number verbatim so it matches
    // whatever other systems expect. Falls back to the normalised portal
    // name when no DB target was threaded through (legacy/unfiltered path).
    const acctForFilename = account.dbAcctNum || normalizeAcctNum(account.name);
    const invoiceFileName = `${vendor}_${acctForFilename}_${billDate}.pdf`;
    debug(`[${account.name}]: Invoice final name ${invoiceFileName}`);

    // get the html element presenting the invoice
    const invoiceElement = await page.$(dashboardSelectors.invoiceElementSelector);
    if (!invoiceElement) {
        debug(`[${account.name}]: No invoice element found!`);
        return;
    }
    try {
        debug(`[${account.name}]: bill ${invoiceFileName} start downloaded..`);
        await browserHelper.downloadHtmlBillAsPdf(invoiceElement, invoiceFileName);
        debug(`[${account.name}]: bill ${invoiceFileName} downloaded successfully.`);
    } catch (e) {
        debug(`[${account.name}]: bill ${invoiceFileName} downloaded failed.`, e);
    }

    await randomSleepDuration(debug);
}

main()
