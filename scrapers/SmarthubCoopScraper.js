require("dotenv").config()
const debug = require('debug')('ep-scraper:smarthubcoop');
const browserHelperClass = require("../helpers/browserHelper");
const {savePuppeteerError} = require("../helpers/errorHelpers");

const {
    randomSleepDuration,
    ensureFolderExists,
    deleteFilesWithoutPrefix,
    getAccounts, waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
} = require("../helpers/scraperHelpers");

class SmarthubCoopScraper {

    constructor(options = {}) {
        this.vendor = options.vendor;
        this.vendorDomain = options.vendorDomain;
        this.debug = options.debug || debug;
        this.accounts_filter = options.accounts_filter
        this.utility_company_id = options.utility_company_id;
        this.loginDetails = {
            loginUrl: `https://${this.vendorDomain}.smarthub.coop/ui/#/login`,
            usernameSelector: 'input[aria-label="Email"]',
            passwordSelector: 'input[aria-label="Password"]',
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

            const downloadedFileName = `${billDateQueryParam}_${accountNumber}.pdf`;
            this.debug(`[${loginDetails.online_access_username}][${account.account}]: bill ${i + 1}/${bills.length} - download starting: billFileName ${billFileName}`);
            await this.openPDFPage(page, account, billPDFLink)

            await waitUntilFilesExist(this.browserHelper.__downloadPath, [downloadedFileName, billFileName]);
            await ensureFileIsSavedWithCorrectName(this.browserHelper.__downloadPath, billFileName, downloadedFileName);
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

    async openPDFPage(page, account, billPDFLink) {
        try {
            await page.goto(billPDFLink);
        } catch (err) {
            if (!err.message.match(/ERR_ABORTED/)) {
                throw err;
            }
        }
    }
}


module.exports = SmarthubCoopScraper
