require("dotenv").config()
const debug = require('debug')('ep-scraper:centerpointenergy');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const browserHelperClass = require("../../helpers/browserHelper");
const fs = require("fs")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const company = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    // headless: false,
    __debug: debug,
    __customUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36 Edg/119.0.0.0",
    __clickUsingEvaluate: true,
    defaultNavigationTimeout: 180 * 1000, // this website take long to load, at least when I use NordVPN
    __scrapeHiddenBills: true,
    __downloadPath: null,
    __enablePageDebugging: false, // useful to debug the page screenshot and html
    scraperId: 15,
    ignoreHTTPSErrors: true, // Ignore SSL certificate errors
}

let loginDetails = {
    loginUrl: "https://myaccount.centerpointenergy.com/MyAccounts/Index",
    usernameSelector: "#signInName",
    passwordSelector: "#password",
    loginButtonSelector: "button#next",
    loginSuccessSelector: "#lnkSignOut",
    badCredentialsSelector: "p.errorParagraph",
    invalidFormDataEntered: '.itemLevel[role="alert"]',
    twoFASelector: "______TO_ADD_ONCE_WE_FACE_____",
    securityQuestionSelector: "______TO_ADD_ONCE_WE_FACE_____",
    removeCustomAttribute: {selector: "#signInName", attribute: "pattern"}, // some chrome versions throw an error when a pattern is invalid
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};
const dashboardSelectors = {
    expandCollapseAccountsInfoDivs: '#dvExpandCollapse .btn-expand',
    accountInfoDiv: ".row[id*='accountInfo']",
    viewBillLink: "#hlViewBill",
    accountNum: "p > span[data-bind*='text:AccountBasicData'],.detail-box.account-box p span[data-bind='text: AccountBasicDataInfo.AccountNumberWithCheckDigit']",
    accountNumberInsideGlobalAccountRow: 'p > span',
    accountsRows: '[id*=HasAccess]',
    billHrefSelector: '[href*="/billing/ViewBillPdf?"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
const EXCLUDED_USERNAMES = ['********', 'utilities@energyprint.com']
async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(company);
    const {uniqueAccounts, acctNums} = await getAccounts(3, {EXCLUDED_USERNAMES, dateThreshold: 35});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 15,
            online_access_username: loginDetails.online_access_username,
        }
        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: ", err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${company} | ${loginDetails.online_access_username} ======================================================`);
    }

    await browserHelper.closeBrowser();
    process.exit()
}

async function scrapeGlobalAccount(page, account) {
    // get totalPagesNumber
    const totalPagesNumber = await page.evaluate(function () {
        return window.accountNumber?.length || 0;
    })
    debug(`Total accounts number: ${totalPagesNumber}`);
    const pages = Math.floor(totalPagesNumber / 10) + 1;
    debug(`Total page to scrape: ${pages}`);
    for (let i = 1; i <= pages; i++) {
        debug("START: Scraping page", i);
        await scrapeBillsFromPage(page, i, account.acct_nums);
        debug("END : Scraping page", i);
    }

}

// account is passed but unused, we can use it to filter bills for specific accounts
async function scrapeBillsFromPage(page, index, acctNums) {

    try {
        await randomSleepDuration(debug);
        if (index - 1) { // if we're already on the page 1 no need for .goto()
            await page.goto(`https://myaccount.centerpointenergy.com/MyAccounts/Index?pageIndex=${index - 1}`);
        }
        await page.waitForSelector(`${dashboardSelectors.accountInfoDiv},${dashboardSelectors.viewBillLink}`);
        const viewBillLink = await page.$(dashboardSelectors.viewBillLink)
        if (viewBillLink) {
            // Start Generation Here
            const acctNum = await page.$eval(dashboardSelectors.accountNum, el => el.textContent.replace(/\s/g, ""));
            const billPdfHref = await page.$eval(dashboardSelectors.viewBillLink, element => element?.getAttribute('href'));
            await browserHelper.elementClickUsingEvaluate(dashboardSelectors.viewBillLink);
            const {dd, documentNumber: billNumber, mm, yyyy, billPath} = decodeBillInfoFromUrl(billPdfHref);
            const billDate = yyyy + '' + mm + '' + dd;
            debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "PDF url", billPath);
            // a trick is to create a specific a element with an Id and download property and then click it
            // we might have clicked on visible <a> elements but to fetch invisible bills in the same way as visible ones, I decided to use below approach
            debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "Downloading start");
            const targetBillFileName = `${company}_${acctNum}_${billDate}_${billNumber}.pdf`
            const downloadedFileName = `CNP-${acctNum.split('-')[0]}-Bill.pdf`;
            try {

                await browserHelper.downloadAccountPDFBill(billPath, downloadedFileName, targetBillFileName);
                await buildAccountFilesFromMasterAccount(targetBillFileName)


            } catch (e) {
                debug("Scraping bill for account", acctNum, "Bill", billNumber, "Date", billDate, "Download Failed");
                debug(e);
            }
            return
        }
        await browserHelper.elementClickUsingEvaluate(dashboardSelectors.expandCollapseAccountsInfoDivs);
        await randomSleepDuration(debug);
        await browserHelper.debugCurrentPage("Scraping bill from page", index);
        const accountsWithAccess = await page.$$(dashboardSelectors.accountsRows);
        
        for (let j = 0; j < accountsWithAccess.length; j++) {
            const accountNumber = await accountsWithAccess[j].$eval(dashboardSelectors.accountNumberInsideGlobalAccountRow, element => element?.textContent?.replace(/\s/g, ''))
            console.log(`considering ${accountNumber}`)
            if (!accountNumber || !acctNums.some(acctNum => accountNumber.includes(acctNum))) {
                debug("Could not parse account number or account not due for scraping!");
                continue;
            }
            if (!(await browserHelper.isElementIsVisible(accountsWithAccess[j]))) {
                debug("Scraping bill for account", accountNumber, "WARNING", "access section which typically contains the downloadable bill is invisible");
                if (!customPuppeteerLaunchOptions.__scrapeHiddenBills) {
                    continue;
                }
            } else {
                debug("Scraping bill for account", accountNumber);
            }
            let billPdfHref;
            try {
                billPdfHref = await accountsWithAccess[j].$eval(dashboardSelectors.billHrefSelector, element => element?.getAttribute('href'));
            } catch (e) {
                debug("No downloadable bill found for account", accountNumber);
                continue;
            }
            debug("Scraping bill for account", accountNumber, "Bill", billPdfHref);
            const {dd, documentNumber: billNumber, mm, yyyy, billPath} = decodeBillInfoFromUrl(billPdfHref);
            const billDate = yyyy + '' + mm + '' + dd;
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "PDF url", billPath);
            // a trick is to create a specific a element with an Id and download property and then click it
            // we might have clicked on visible <a> elements but to fetch invisible bills in the same way as visible ones, I decided to use below approach
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Downloading start");
            const targetBillFileName = `${company}_${accountNumber}_${billDate}_${billNumber}.pdf`
            const downloadedFileName = `CNP-${accountNumber.split('-')[0]}-Bill.pdf`;
            try {

                await browserHelper.downloadAccountPDFBill(billPath, downloadedFileName, targetBillFileName);
                await buildAccountFilesFromMasterAccount(targetBillFileName)


            } catch (e) {
                debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Download Failed");
                debug(e);
                continue;
            }
            debug("Scraping bill for account", accountNumber, "Bill", billNumber, "Date", billDate, "Download finished", billPath);
            await randomSleepDuration(debug);
        }
    } catch (e) {
        debug("Failed to scrape page index", index);
        debug(e)
    }
}

async function buildAccountFilesFromMasterAccount(fileName) {
    const downloadPath = await ensureFolderExists(company);
    const acctNum = fileName.split("_")[1]
    if (!acctNum) return
    console.log("Searching for account:", acctNum)
    const accounts = await db("utility_accounts as ua").where("locating_instructions", "LIKE", `%${acctNum}%`)
    if (!accounts.length) {
        const newFileName = fileName.replace(acctNum, acctNum.replace(/^0+/g, ""))
        console.log("Saving after removing 0's...", `${downloadPath}/${newFileName}`)
        fs.copyFileSync(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`)
    }
    for (account of accounts) {
        const newFileName = fileName.replace(acctNum, account.acct_num)
        console.log("Saving from locating instructinos...", `${downloadPath}/${newFileName}`)
        fs.copyFileSync(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`)
    }
}


function decodeBillInfoFromUrl(viewBillHref) {
    let billsInfoEncoded = viewBillHref.match(/\('(.*?)'\)/)[1]; // extract the bill info from the href attribute
    const billPath = billsInfoEncoded.split("','")[0];
    const billDetails = billPath.split('&').reduce((acc, param) => {
        const [key, value] = param.split('=');
        acc[key] = value;
        return acc;
    }, {});

    billDetails.billPath = `${billPath}`;
    return billDetails;
}

main()
