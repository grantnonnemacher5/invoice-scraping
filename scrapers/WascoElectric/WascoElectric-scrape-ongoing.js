require("dotenv").config()
const debug = require('debug')('ep-scraper:wascoelectric');
const browserHelperClass = require("../../helpers/browserHelper");
const {savePuppeteerError} = require("../../helpers/errorHelpers");
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getAccounts, deleteFilesWithoutPrefix
} = require("../../helpers/scraperHelpers");
const path = require("path");
const fsPromise = require("fs").promises;

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    args: [ '--start-maximized'],
    scraperId: 17, //TODO update this,
    // headless: false
}

let loginDetails = {
    initialUrl: 'http://www.wascoelectric.com',
    goToLoginPageAnchor: 'a[href*="Login"]',
    wascoLoginUrl: "https://online.mypcsportal.com/online/wsonline/Login/tabid/2180/Default.aspx?returnurl=%2fonline%2fwsonline%2fHome.aspx",
    usernameSelector: '[id*="Login_DNN_txtUsername"]',
    passwordSelector: '[id*="Login_DNN_txtPasswor"]',
    loginButtonSelector: '.LoginPanel a[title="Login"]',
    loginSuccessSelector: 'a[title="Logout"]',
    badCredentialsSelector: ".dnnFormValidationSummary span",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
};

const dashboardSelectors = {
    billsPage: 'https://online.mypcsportal.com/online/wsonline/Financial.aspx',
    accountsItemSelectSelector: 'select[name*="ddlAccountList"]',
    accountsItemInListSelector: 'select[name*="ddlAccountList"] option',
    accountSelectedLabel: '[id$="View_lblAccount"]',
    firstBillSelector: '[aria-describedby*="grdStmtPmtHist_info"] tbody tr:has(a[href*="ViewStatement.aspx"]),[id*="View_grdStmtPmtHist"] tbody tr:has(a[href*="ViewStatement.aspx"])',
    billLinkSelector: 'a[href*="ViewStatement.aspx"]',
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(1110, {dateThreshold: 28});
    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 17, //TODO update this
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        try {
            await goToLoginPage()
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

async function goToLoginPage() {
    const page = await browserHelper.getPage();
    await page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});
    await page.goto(loginDetails.wascoLoginUrl);
    // await page.goto(loginDetails.initialUrl);
    // await page.waitForSelector(loginDetails.goToLoginPageAnchor);
    // await page.click(loginDetails.goToLoginPageAnchor);
    // await page.waitForSelector(loginDetails.usernameSelector);
    loginDetails.loginUrl = loginDetails.wascoLoginUrl || page.url();
}

async function scrapeGlobalAccount(page, account) {

    try {
        debug(`[${loginDetails.online_access_username}] Going to bills page..`);
        await page.goto(dashboardSelectors.billsPage);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}] ignoring load errors`);
    }
    await page.waitForSelector(dashboardSelectors.accountSelectedLabel);

    let accounts = await getAccountsListFromSelectDiv(page, account);
    // accounts = accounts.filter(acctNum => account.acct_nums.includes(acctNum))
    debug(`[${loginDetails.online_access_username}] Found ${accounts.length} accounts:`, JSON.stringify(accounts));

    for (let i = 0; i < accounts.length; i++) {
        await scrapeAccount(page, accounts[i]);
        await randomSleepDuration(debug)
    }
}

async function scrapeAccount(page, account) {
    debug(`[${loginDetails.online_access_username}][${account}] Scraping account...`);
    try {
        debug(`[${loginDetails.online_access_username}][${account}] Selecting account...`);
        await selectAccount(page, account);
        debug(`[${loginDetails.online_access_username}][${account}] Account loaded account...`);
        let firstBill;
        try {
            debug(`[${loginDetails.online_access_username}][${account}] Waiting for first bill...`);
            firstBill = await page.waitForSelector(dashboardSelectors.firstBillSelector, {timeout: 120000})
        } catch (e) {
            return debug(`[${loginDetails.online_access_username}][${account}] No bills found...`);
        }
        debug(`[${loginDetails.online_access_username}][${account}] Found first bill...`);
        const billDate = await firstBill.$eval('td:nth-child(2)', element => element?.textContent.trim().replace(/(\d{2})\/(\d{2})\/(\d{4})/, "$3$1$2"));
        const billPDFLinkRAW = await firstBill.$eval(dashboardSelectors.billLinkSelector, element => element?.href);
        debug(`[${loginDetails.online_access_username}][${account}] first bill information`, billDate, billPDFLinkRAW);
        // billPDFLinkRAW is like "javascript:dnnModal.show('https://online.mypcsportal.com/online/wsonline/ViewStatement.aspx?AcctId=12099&amp;StmtDate=9/23/2024&amp;popUp=true',/*showReturn*/false,450,700,false,'')"
        const billPDFLinkParsed = billPDFLinkRAW.match(/http.*?true/) ? billPDFLinkRAW.match(/http.*?true/)[0] : '';
        if (!billPDFLinkParsed) {
            return debug(`[${loginDetails.online_access_username}][${account}] Failed to parse bill link...`, billPDFLinkRAW);
        }
        await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor);
        debug(`[${loginDetails.online_access_username}][${account}] parsed first bill link...`, billPDFLinkParsed);
        const billFileName = `${vendor}_${account}_${billDate}.pdf`;
        debug(`[${loginDetails.online_access_username}][${account}] Downloading bill...`, billFileName);

        // Fetch the PDF from inside the authenticated page rather than navigating to it.
        // page.goto(pdfUrl) used to trigger a Chrome download with the bundled
        // Chromium-for-Testing (PDF viewer disabled), but native Chrome's PDF viewer
        // renders it inline — no download ever fires. Same fix as Capturis.
        const pdfBase64 = await page.evaluate(async (url) => {
            const r = await fetch(url, { credentials: 'include' });
            if (!r.ok) throw new Error(`HTTP ${r.status} fetching PDF`);
            const bytes = new Uint8Array(await r.arrayBuffer());
            // Sanity-check magic bytes so we don't save an HTML error page as a .pdf
            if (!(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) {
                const ct = r.headers.get('content-type') || '';
                throw new Error(`Response is not a PDF (content-type=${ct})`);
            }
            let binary = '';
            for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
            return btoa(binary);
        }, billPDFLinkParsed);

        await fsPromise.writeFile(
            path.join(browserHelper.__downloadPath, billFileName),
            Buffer.from(pdfBase64, 'base64')
        );
        debug(`[${loginDetails.online_access_username}][${account}] Bill downloaded...`, billFileName);
    } catch (err) {
        debug(`[${loginDetails.online_access_username}][${account}] Error scraping account...`, err);
    }
}

async function selectAccount(page, account) {

    const selectedAccount = await page.evaluate((accountSelectedLabel) => {
        return document.querySelector(accountSelectedLabel).innerText.trim();
    }, dashboardSelectors.accountSelectedLabel)
    if (selectedAccount === account) {
        return debug(`[${loginDetails.online_access_username}][${account}] Account already selected...`);
    }

    // select account and wait for selection to apply
    await Promise.all([
        page.select(dashboardSelectors.accountsItemSelectSelector, account),
        page.waitForNavigation({
            waitUntil: 'networkidle0',
            timeout: 60000
        })]);

    // while true, get account and compare it with account and break if it's equal
    while (true) {
        const selectedAccount = await page.evaluate((accountSelectedLabel) => {
            return document.querySelector(accountSelectedLabel).innerText.trim();
        }, dashboardSelectors.accountSelectedLabel);
        if (selectedAccount === account) {
            break;
        }
    }
}

async function getAccountsListFromSelectDiv(page) {
    debug(`[${loginDetails.online_access_username}] Getting accounts list..`);
    return await page.evaluate((selectSelector) => {
        let accounts = document.querySelectorAll(selectSelector);
        accounts = Array.from(accounts);
        return accounts.map(account => account.getAttribute('value'));
    }, dashboardSelectors.accountsItemInListSelector);
}

main()
