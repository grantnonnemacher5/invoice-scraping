require("dotenv").config()
const debug = require('debug')('ep-scraper:smarthubcoop');
const browserHelperClass = require("../helpers/browserHelper");
const {savePuppeteerError} = require("../helpers/errorHelpers");

const {
    randomSleepDuration,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts,
} = require("../helpers/scraperHelpers");
const fs = require('fs');
const path = require('path');

class SmarthubCoopScraper {

    constructor(options = {}) {
        this.vendor = options.vendor;
        this.vendorDomain = options.vendorDomain;
        this.debug = options.debug || debug;
        this.accounts_filter = options.accounts_filter
        this.utility_company_id = options.utility_company_id;
        this.loginDetails = {
            loginUrl: `https://${this.vendorDomain}.smarthub.coop/ui/#/login`,
            usernameSelector: 'input[type="text"]',
            passwordSelector: 'input[type="password"]',
            loginButtonSelector: '[data-cy="signInButton"] button',
            loginSuccessSelector: '[data-mat-icon-name="nav-sign-out"], [aria-label="CUSTOMER OVERVIEW"]',
            badCredentialsSelector: '[data-cy="loginErrorMessage"] .ng-star-inserted',
            online_access_username: '$$____________$$',
            online_access_password: '$$____________$$',
        };
        this.dashboardSelectors = {
            getAllAccountsApiPath: `https://${this.vendorDomain}.smarthub.coop/services/secured/user-data?userId=`,
            getAccountBillApiPath: `https://${this.vendorDomain}.smarthub.coop/services/secured/billing/history/overview?acctNbr=`,
            onlyScrapeMostRecentBill: true,
        }
        this.customPuppeteerLaunchOptions = {
            scraperId: options.scraperId,
            args: ['--start-maximized'],
        }
        this.browserHelper = new browserHelperClass(this.customPuppeteerLaunchOptions);
    }

    async main() {

        this.browserHelper.__downloadPath = await ensureFolderExists(this.vendor);
        this.browserHelper.submitFormPromise = this.overrideSubmitFormPromise;
        this.browserHelper.loginDetails = this.loginDetails;

        const {uniqueAccounts, acctNums} = await getAccounts(this.utility_company_id, this.accounts_filter);

        for (const account of uniqueAccounts) {
            const baseError = {
                utility_company_scraper_id: this.utility_company_id,
                online_access_username: account.online_access_username
            }
            this.loginDetails.online_access_username = account.online_access_username;
            this.loginDetails.online_access_password = account.online_access_password;
            this.debug(`\n\n\n\n\n\n\ START: ===================================== ${this.vendor} | ${this.loginDetails.online_access_username} ======================================================`);

            try {
                await this.browserHelper.logIn(this.loginDetails);
                await this.scrapeGlobalAccount(this.browserHelper.page, this.loginDetails, account.acct_nums);
            } catch (err) {
                this.debug("Error scrapping account: (", this.loginDetails.online_access_username, ")", err);
                await savePuppeteerError(baseError, err)
            }
            await this.browserHelper.closeCurrentContext();
            this.debug(`END: ===================================== ${this.vendor} | ${this.loginDetails.online_access_username} ======================================================`);
            await randomSleepDuration(this.debug);
        }

        await this.browserHelper.closeBrowser();
        process.exit();
    }

    async scrapeGlobalAccount(page, loginDetails, acctNums) {

        this.debug(`[${loginDetails.online_access_username}] getting accounts`);
        await Promise.all([
            page.goto(this.dashboardSelectors.getAllAccountsApiPath + loginDetails.online_access_username),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])

        let accountsJsonDataJsonData = await page.evaluate(() => {
            return JSON.parse(document.querySelector('body').innerText)
        })

        accountsJsonDataJsonData = accountsJsonDataJsonData.filter(account => acctNums.includes(account.account))

        this.debug(`[${loginDetails.online_access_username}] Found (${accountsJsonDataJsonData.length}) accounts:`, JSON.stringify(accountsJsonDataJsonData));


        for (let i = 0; i < accountsJsonDataJsonData.length; i++) {
            const account = accountsJsonDataJsonData[i];
            this.debug(`[${loginDetails.online_access_username}][${i + 1}/${accountsJsonDataJsonData.length}] Scraping account:`, account.account);
            try {
                await this.scrapeAccount(page, loginDetails, account);
            } catch (e) {
                this.debug(`[${loginDetails.online_access_username}]: Error scraping account:`, account.account, e);
            }
            this.debug(`[${loginDetails.online_access_username}][${i + 1}/${accountsJsonDataJsonData.length}] Finished scraping account:`, account.account);
        }
    }

    async scrapeAccount(page, loginDetails, account) {

        await deleteFilesWithoutPrefix(this.browserHelper.__downloadPath, this.vendor)
        this.debug(`[${loginDetails.online_access_username}][${account.account}] getting bills`);

        await Promise.all([
            page.goto(this.dashboardSelectors.getAccountBillApiPath + account.account),
            page.waitForNavigation({waitUntil: 'networkidle0'})
        ])

        let bills = await page.evaluate(() => {
            return JSON.parse(document.querySelector('body').innerText)
        })

        if (!bills.length) {
            return this.debug(`[${loginDetails.online_access_username}][${account.account}] No bills found!`);
        }

        this.debug(`[${loginDetails.online_access_username}][${account.account}] Found (${bills.length}) bills:`, JSON.stringify(bills));

        if (this.dashboardSelectors.onlyScrapeMostRecentBill) {
            this.debug(`[${loginDetails.online_access_username}][${account.account}] only scraping the most recent bill...`);
            bills = [bills[0]];
        }

        // loop through each bill
        for (let i = 0; i < bills.length; i++) {
            this.debug(`[${loginDetails.online_access_username}][${account.account}] bill ${i + 1}/${bills.length} - START`);
            const bill = bills[i];

            const billDateTimeStamp = bill.billingDateTimestamp;
            const accountNumber = account.account;
            const billPdfUUIDQueryParam = bill.billProcessUuid;
            const systemOfRecordQueryParam = bill.systemOfRecord;
            const billDateQueryParam = new Date(billDateTimeStamp).toISOString().split('T')[0].replace(/-/g, '_');
            const billDatePDFSave = new Date(billDateTimeStamp).toISOString().split('T')[0].replace(/-/g, '');
            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - billDateQueryParam ${billDateQueryParam} / billDatePDFSave ${billDatePDFSave} / accountNumber ${accountNumber} / billPdfUUID ${billPdfUUIDQueryParam} / systemOfRecord`, systemOfRecordQueryParam);

            // build the bill URL
            const billPDFLink = `https://${this.vendor}.smarthub.coop/services/secured/billPdfService/${billDateQueryParam}_${accountNumber}.pdf?account=${accountNumber}&timestamp=${billDateTimeStamp}&uuid=${billPdfUUIDQueryParam}&systemOfRecord=${systemOfRecordQueryParam}`;
            const billFileName = `${this.vendor}_${accountNumber}_${billDatePDFSave}.pdf`;
            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - billPDFLink:`, billPDFLink);

            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - download starting: billFileName ${billFileName} downloadPath ${this.browserHelper.__downloadPath}`);
            await this.downloadBillPdf(page, account, billPDFLink, billFileName);
            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - downloaded finished:`, billFileName);

            await deleteFilesWithoutPrefix(this.browserHelper.__downloadPath, this.vendor)
            await randomSleepDuration(this.debug, 10, 15); // slowing down API calls
            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - END`);
        }
    }

    async overrideSubmitFormPromise(loginButtonSelector) {

        await this.page.setViewport({width: 1920, height: 1080, deviceScaleFactor: 2});

        await Promise.all(
            [
                this.page.click(loginButtonSelector),
                Promise.any([
                    this.page.waitForNavigation({waitUntil: 'networkidle0'}),
                    this.page.waitForSelector(this.loginDetails.badCredentialsSelector)
                ])
            ]);

        if (!(await this.page.$(this.loginDetails.usernameSelector))) {
            this.__debug(`[${this.loginDetails.online_access_username}] - reloading...`);
            await this.page.reload();
        }
    }

    // Stream the bill PDF directly to disk via Node, bypassing Chrome's PDF viewer.
    //
    // Why not page.goto: under native Chrome, a navigation to a PDF URL is handed to
    // the built-in PDF viewer instead of triggering a download -- no file is written,
    // no download event fires, and the previous waitUntilFilesExist loop just
    // timed out. SmartHub's bill URL is self-authed via the uuid query param and
    // additionally accepts the user's session cookie, so a Node-side stream with
    // forwarded cookies + matching user-agent is sufficient.
    async downloadBillPdf(page, account, billPDFLink, billFileName) {
        const username = this.loginDetails.online_access_username;
        const targetPath = path.join(this.browserHelper.__downloadPath, billFileName);
        let userAgent;
        try {
            userAgent = await page.evaluate(() => navigator.userAgent);
        } catch (e) {
            this.debug(`[${username}][${account.account}] could not read page user-agent (${e.message}); falling back to helper default`);
        }
        this.debug(`[${username}][${account.account}] downloadBillPdf: streaming to ${targetPath} ua=${userAgent || '(default)'}`);

        try {
            const writtenPath = await this.browserHelper.downloadUrlToFile(billPDFLink, billFileName, {userAgent});
            const stats = await fs.promises.stat(writtenPath);
            this.debug(`[${username}][${account.account}] downloadBillPdf: wrote ${writtenPath} (${stats.size} bytes)`);
            if (stats.size === 0) {
                throw new Error(`downloaded PDF is empty: ${writtenPath}`);
            }
            // Sanity-check the file actually starts with a PDF signature -- if SmartHub
            // returned an HTML error page (e.g. session expired), we want to fail loudly
            // here instead of writing junk into the bill archive.
            const fd = await fs.promises.open(writtenPath, 'r');
            try {
                const buf = Buffer.alloc(5);
                await fd.read(buf, 0, 5, 0);
                const header = buf.toString('utf8');
                if (!header.startsWith('%PDF-')) {
                    throw new Error(`downloaded file does not look like a PDF (header="${header}"): ${writtenPath}`);
                }
                this.debug(`[${username}][${account.account}] downloadBillPdf: PDF signature OK (${header})`);
            } finally {
                await fd.close();
            }
        } catch (err) {
            this.debug(`[${username}][${account.account}] downloadBillPdf failed for ${billPDFLink}: ${err.message}`);
            throw err;
        }
    }
}


module.exports = SmarthubCoopScraper
