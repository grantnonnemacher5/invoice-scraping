require("dotenv").config()
const debug = require('debug')('ep-scraper:columbiagasva');
const browserHelperClass = require("../../helpers/browserHelper");
const {deleteFilesWithoutPrefix} = require("../../helpers/scraperHelpers")
const path = require('path');
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    getAccounts
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    
}

let loginDetails = {
    loginUrl: 'https://myaccount.columbiagasva.com/login',
    usernameSelector: "input[name='Username']",
    passwordSelector: "input[name='Password']",
    cookiesAcceptSelector: "#tracking-consent-dialog-accept",
    loginButtonSelector: 'input[value="Sign In"]',
    loginSuccessSelector: '.box--balance-details',
    badCredentialsSelector: ".alert.alert--error",
    invalidFormDataEntered: ".alert.alert--error",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};

const dashboardSelectors = {
    selectAccountPage: 'https://myaccount.columbiagasva.com/dashboard/choose',
    billsAndPaymentsHistorySelector: '.MobileNav__portal .js-submenu a[href="/bills"]',
    latestBillDownloadLink: '.view-bill a[href*="/bills/"]',
    accountListItemSelector: 'a[href*="/account/manage/"]',
    accountUrlPattern: 'https://myaccount.columbiagasva.com/dashboard/____ACCOUNT_NUMBER____/PA?allowAccountToLoad=true',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

const EXCLUDED_USERNAMES = ['********']

const filterCb = acc => !acc.online_access_url.includes("ldcaviator")

async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    browserHelper.__screenshotDir = await ensureFolderExists(vendor, "logs")

    const {uniqueAccounts} = await getAccounts(252, {EXCLUDED_USERNAMES, filterCb});
    for (let account of uniqueAccounts) { // todo - filter out ldcaviator accounts
      const baseError = {
        utility_company_scraper_id: 45,
        online_access_username: account.online_access_username,
      }

      loginDetails.online_access_username = account.online_access_username;
      loginDetails.online_access_password = account.online_access_password;
      debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

      try {
          await browserHelper.logIn(loginDetails);
          await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
          await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
          debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
      }
      
      await browserHelper.closeCurrentContext();
      debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
      debug("Doing long sleep...");
      await randomSleepDuration(debug, 50, 60);

    await browserHelper.closeBrowser();
    process.exit();
}



async function scrapeGlobalAccount(page, account) {

    // open select accounts page:
    await page.goto(dashboardSelectors.selectAccountPage, {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug);
    const pageLinks = await page.$$('.page-link');
    console.log(`found ${pageLinks.length} links!`)
    
    for (let i in pageLinks.slice(2, 12)) {
      const links = await page.$$('.page-link');
      console.log(`clicking ${+i+2}th link!`)

      const link = links[+i + 2]
      // Ensure the element is in the DOM and visible before clicking
      if (await link.boundingBox()) {
        // Click on the element
        await Promise.all([
          randomSleepDuration(debug, 8,10), // Wait for the navigation after the click
          link.click(),
        ]);
        const accounts = await getAccountsLinksAndNamesFromTable(page);
        if (!accounts.length) {
            debug(`[${account.online_access_username}]: No accounts found!`);
            return;
        }
    
        debug(`[${account.online_access_username}]: Found ${accounts.length} accounts!`, JSON.stringify(accounts));
    
        // loop over the accounts
        for (let i = 0; i < accounts.length; i++) {
            debug(`[${account.online_access_username}]: START scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
            await scrapeAccount(page, accounts[i]);
            debug(`[${account.online_access_username}]: END scraping account [${accounts[i].name}]: ${i + 1} of ${accounts.length} `);
        }
        await page.goto(dashboardSelectors.selectAccountPage, {waitUntil: 'networkidle0'});
      }
    }


}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[${account.name}]: Opening account page...`);
    await page.goto(dashboardSelectors.accountUrlPattern.replace('____ACCOUNT_NUMBER____', account.name), {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug);

    debug(`[${account.name}]: Clicking on bills and payments history...`);
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.billsAndPaymentsHistorySelector, {waitUntil: 'networkidle0'});
    await randomSleepDuration(debug, 5 , 10);

    debug(`[${account.name}]: Scraping the most recent bill...`);
    // locate the most recent bill anchor
    const latestBillAnchor = await page.$(dashboardSelectors.latestBillDownloadLink);
    if (!latestBillAnchor) {
        debug(`[${account.name}]: No invoice found for account!`);
        return;
    }

    debug(`[${account.name}]: Removing target attribute from invoice link...`);
    await latestBillAnchor.evaluate(element => {
        element.removeAttribute('target');
    });

    let invoiceFileNameFromServer = null;
    // parse the bill date from its link
    const billHref = await page.evaluate(anchor => anchor.getAttribute('href'), latestBillAnchor);
    const invoiceDate = billHref.split('/').pop().replace(/-/g, '');

    // click on download link and intercept it
    await browserHelper.elementClickUsingEvaluate(dashboardSelectors.latestBillDownloadLink);
    const response = await page.waitForResponse(response => response.url().includes(billHref));
    const contentDispositionHeader = response.headers()['content-disposition'];
    if (contentDispositionHeader) {
        invoiceFileNameFromServer = contentDispositionHeader.split('filename=')[1]?.replace(/"/g, '');
    }
    if (!invoiceFileNameFromServer) {
        debug(`[${account.name}]: could not parse the invoice's file name!`);
        return;
    }

    const accountNumber = account.name;
    // there's no unique information about the Invoice number, so we simply use the account name and the invoice's date as the pdf file name
    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
    debug(`[${account.name}]: INFO | billFileName, ${targetBillFileName} | invoiceFileNameFromServer ${invoiceFileNameFromServer}`);
    debug(`[${account.name}]: ${targetBillFileName} Download started`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, invoiceFileNameFromServer]);
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, invoiceFileNameFromServer);
    await deleteFileIfExists(path.join(browserHelper.__downloadPath, invoiceFileNameFromServer));
    debug(`[${account.name}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);
}

async function getAccountsLinksAndNamesFromTable(page) {
    return page.$$eval(dashboardSelectors.accountListItemSelector, anchors => {
        return anchors.filter(anchor => !anchor.href.endsWith('add')).map(function (anchor) {
            return {
                link: anchor.href,
                name: anchor.href.replace('https://myaccount.columbiagasva.com/account/manage/', '').replace('?fromurl=ViewAccount', '')
            }
        })
    });
}

main()
