require("dotenv").config()
const debug = require('debug')('ep-scraper:capturis');
const browserHelperClass = require("../../helpers/browserHelper");
const {
    getCompanyNameFromFile,
    ensureFolderExists,
} = require("../../helpers/scraperHelpers");
const {savePuppeteerError} = require("../../helpers/errorHelpers")

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {}

let loginDetails = {
    switchAccountSelectSelector: 'select[name="customer"]',
    submitSwitchAccountSelector: '[name="logingo"]',
    loginSuccessSelector: '[href*="javascript:CSVDownload"]',
    badCredentialsSelector: 'cih.htm?error=invalid',
    switchAccountPopupUrlSelector: 'goswitchboard()',
    switchAccountFormSelector: 'form[action="cihv.htm"]',
    capturisBaseUrl: 'https://portal.capturis.com/web//cihtm'
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const uniqueAccounts = [{
        online_access_username: "utilities@energyprint.com",
        online_access_password: "*******",
        capturisAccountSelectName: "Valley Health"
    }];

    for (let account of uniqueAccounts) {
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        loginDetails.capturisAccountSelectName = account.capturisAccountSelectName;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        const baseError = {
            utility_company_scraper_id: 16, //TODO: Update this
            online_access_username: loginDetails.online_access_username,
        }

        try {
            await login(loginDetails);
            process.exit()
            await scrapeGlobalAccount(account);
        } catch (err) {
            debug(err)
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
    }
    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeGlobalAccount(account) {
    //TODO
    const page = await browserHelper.getPage();
}

/** helpers **/

async function login(loginDetails) {

    if (!loginDetails.capturisAccountSelectName) {
        throw new Error("capturisAccountSelectName is not set!");
    }

    const submitCredentialsResult = await submitLoginInformationAndGetSwitchAccountScreenUrl();
    if (!submitCredentialsResult?.success) {
        throw new Error(submitCredentialsResult.error || "Could not login to capturis!");
    }

    const switchAccountScreenUrl = submitCredentialsResult.switchAccountScreenUrl;
    debug(`[${loginDetails.online_access_username}]: Found popup url ${switchAccountScreenUrl}`)

    const page = await browserHelper.getNewPage();

    const customers = await openSwitchAccountScreen(page, switchAccountScreenUrl);

    if (!customers.length) {
        throw new Error("no customers were found!");
    }

    debug(`[${loginDetails.online_access_username}]: Found ${customers.length} customers`, JSON.stringify(customers))
    const customerToSelect = customers.find((customer) => loginDetails.capturisAccountSelectName?.includes(customer.name))
    if (!customers) {
        throw new Error(`customer ${loginDetails.capturisAccountSelectName} not found!`);
    }

    await page.select(loginDetails.switchAccountSelectSelector, customerToSelect.value)
    await page.click(loginDetails.submitSwitchAccountSelector);
    await page.waitForSelector(loginDetails.loginSuccessSelector);

    debug(`[${loginDetails.online_access_username}]: Logged in successfully!`);

}

async function submitLoginInformationAndGetSwitchAccountScreenUrl() {

    const axios = require('axios');

    const data = new URLSearchParams();
    data.append('emailid', loginDetails.online_access_username);
    data.append('passwd', loginDetails.online_access_password);
    data.append('x', '41');
    data.append('y', '20');
    data.append('pref', '');
    data.append('ssize', '');

    const config = {
        method: 'post',
        url: `${loginDetails.capturisBaseUrl}/cihv.htm`,
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': 'SERVERID=portal.capturis.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            'Referer': `${loginDetails.capturisBaseUrl}/cih.htm`
        },
        data: data
    };

    try {
        const response = await axios(config);
        const htmlResponse = response.data;
        if (htmlResponse.includes(loginDetails.badCredentialsSelector)) {
            throw new Error('Invalid Username or Password');
        }
        if (htmlResponse.includes(loginDetails.switchAccountPopupUrlSelector)) {
            const regex = /popup\('([^']+)'\)/;
            const match = htmlResponse.match(regex);

            if (match && match[1]) {
                const switchAccountScreenUrl = match[1];
                return {
                    success: true,
                    switchAccountScreenUrl: `${loginDetails.capturisBaseUrl}/${switchAccountScreenUrl}`,
                }
            }
            throw new Error(`unknown error: html #1 ${htmlResponse}`);

        }
        throw new Error(`unknown error: html #2 ${htmlResponse}`);
    } catch (e) {
        return {
            success: false,
            error: e.toString(),
        }
    }
}

async function openSwitchAccountScreen(page, popUpUrl) {

    await page.goto(popUpUrl);
    await page.waitForSelector(loginDetails.switchAccountFormSelector);

    // find and remove the target="_blank" attribute from the form
    await page.evaluate((switchAccountFormSelector) => {
        document.querySelector(switchAccountFormSelector).removeAttribute('target');
    }, loginDetails.switchAccountFormSelector)

    // attach a listener to accept password expiry alert if it appears
    page.on('dialog', async dialog => {
        await dialog.accept();
    });

    return await page.evaluate((switchAccountSelectSelector) => {
        const options = Array.from(document.querySelectorAll(`${switchAccountSelectSelector} option`));
        return options.map(option => {
            return {
                name: option.textContent.trim(),
                value: option.value,
            }
        });
    }, loginDetails.switchAccountSelectSelector)
}

main()
