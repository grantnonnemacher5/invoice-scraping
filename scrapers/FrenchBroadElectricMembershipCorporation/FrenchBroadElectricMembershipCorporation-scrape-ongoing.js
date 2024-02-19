require("dotenv").config()
const debug = require('debug')('ep-scraper:frenchbroadelectricmembershipcorporation');
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    getCookieFromResponse
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");

const vendor = getCompanyNameFromFile(__filename);

const apiDetails = {
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',
    client: "8070666977",
    lang: "en",
    userAgent: "Dalvik/2.1.0 (Linux; U; Android 13; gphone_x86_64 Build/TE1A.220922.025)",
    loginUrl: 'https://ipn2.paymentus.com/mobile/security/login',
    accountsUrl: 'https://ipn2.paymentus.com/mobile/accounts',
    accountBillsUrl: 'https://ipn2.paymentus.com/mobile/ext-docs/___ACCOUNT_ID___',
    JSESSIONID_COOKIE: null,
}
const missingAccts = [{accountNumber: "69907001", accountId: 7503171}, {accountNumber: "69906005", accountId: 17153283}]

async function main() {
    const {uniqueAccounts} = await getAccounts();
    for (let account of uniqueAccounts) {
        apiDetails.online_access_username = account.online_access_username;
        apiDetails.online_access_password = account.online_access_password;
        const baseError = {
            utility_company_scraper_id: 48,
            online_access_username: loginDetails.online_access_username,
        }
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${apiDetails.online_access_username} ======================================================`);

        try {
            apiDetails.JSESSIONID_COOKIE = await loginApi(apiDetails.online_access_username, apiDetails.online_access_password);
            // apiDetails.JSESSIONID_COOKIE = "-----------" // for testing, we can set the cookie manually from a successful login call and comment the above line
            await scrapeGlobalAccount(apiDetails);
        } catch (err) {
            debug("Error scrapping account: (", apiDetails.online_access_username, ")", err);
            await savePuppeteerError(baseError, err)
            await randomSleepDuration(debug, 120, 180);
        }
        debug(`END: ===================================== ${vendor} | ${apiDetails.online_access_username} ======================================================`);
    }
    process.exit();
}

const EXCLUDED_USERNAMES = ['********']

// TODO refactor this and move it to scraperHelpers and pass it utility_company_id (1123 in this case) but kept here only as we start
async function getAccounts() {

    /*
            return {
                uniqueAccounts: [
                    {
                        online_access_username: '____________________',
                        online_access_password: '____________________'
                    }
                ]
            };
    */
    const accounts = await db("utility_accounts")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("status", ["Active", "Onboarding"])
        .andWhere({utility_company_id: 1123})
        .select("online_access_username", "online_access_password", "acct_num")
    const acctNums = accounts.map(a => a.acct_num)
    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username && !EXCLUDED_USERNAMES.includes(a.online_access_username))
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function scrapeGlobalAccount() {
    if (!apiDetails.JSESSIONID_COOKIE) {
        throw new Error("No JSESSIONID_COOKIE");
    }

    await randomSleepDuration(debug, 10, 15);
    const accounts = await getActiveAccountsFromApi();
    accounts.push(...missingAccts)

    for (let account of accounts) {
        await randomSleepDuration(debug, 10, 15);
        const bills = await getAccountBillsFromApi(account);
        if (!bills.length) {
            debug("skipping", account.accountNumber);
            continue;
        }
        const mostRecentBill = bills[0];
        debug(`[${apiDetails.online_access_username}]: Most recent bill for`, account.accountNumber, "is", JSON.stringify(mostRecentBill));
        // downloadable pdf url
        const pdfUrl = mostRecentBill.docViewUrl;
        // date of the bill
        const billDate = mostRecentBill.docDate.replace(/-/g, '');
        const downloadPath = await ensureFolderExists(vendor);
        const filePath = `${vendor}_${account.accountNumber}_${billDate}.pdf`;
        const fullPath = path.join(downloadPath, filePath);
        await randomSleepDuration(debug, 10, 15);
        await downloadPdfFromApi(pdfUrl, fullPath);
    }
}

async function loginApi(username, password) {

    const data = new URLSearchParams({
        loginId: username,
        password: password,
        client: apiDetails.client,
        lang: apiDetails.lang
    });
    const response = await axios.post(apiDetails.loginUrl, data.toString(), {
        headers: {
            'User-Agent': apiDetails.userAgent,
        }
    });
    const body = response.data;
    if (body?.error) {
        throw new Error(body.error);
    }
    // get the JSESSIONID from the response headers, required for subsequent requests
    return await getCookieFromResponse(response, 'JSESSIONID');
}

async function getActiveAccountsFromApi() {
    try {
        const response = await axios.get(apiDetails.accountsUrl, {
            headers: {
                'Cookie': `JSESSIONID=${apiDetails.JSESSIONID_COOKIE}`
            }
        });
        let accounts = response.data;
        debug(`[${apiDetails.online_access_username}]: Got`, accounts.length, "accounts from API", JSON.stringify(accounts));
        accounts = accounts.filter(account => account.active); // remove this line to get all accounts
        debug(`[${apiDetails.online_access_username}]: Filtered to`, accounts.length, "active accounts", JSON.stringify(accounts));
        return accounts;
    } catch (e) {
        debug(`[${apiDetails.online_access_username}]: Error getting accounts`, e);
        return [];
    }
}

async function getAccountBillsFromApi(account) {
    try {
        debug(`[${apiDetails.online_access_username}]: Getting bills for account`, account.accountNumber);
        const response = await axios.get(apiDetails.accountBillsUrl.replace('___ACCOUNT_ID___', account.accountId), {
            headers: {
                'Cookie': `JSESSIONID=${apiDetails.JSESSIONID_COOKIE}`
            }
        });
        const bills = response.data.docs;
        debug(`[${apiDetails.online_access_username}]: Got`, bills.length, "bills for account", account.accountNumber);
        return bills;
    } catch (e) {
        debug(`[${apiDetails.online_access_username}]: Error getting bills for account`, account.accountNumber, e);
        return [];
    }
}

async function downloadPdfFromApi(pdfUrl, fullPath) {
    debug(`[${apiDetails.online_access_username}]: Downloading PDF`, pdfUrl);
    try {
        const response = await axios.get(pdfUrl, {responseType: "arraybuffer"}); // funny, their pdfs are served without any type of authentication
        await fs.promises.writeFile(fullPath, response.data);
        debug(`[${apiDetails.online_access_username}]: Downloaded PDF to`, fullPath);
    } catch (e) {
        debug(`[${apiDetails.online_access_username}]: Error downloading PDF`, pdfUrl, e);
    }
}

main()
