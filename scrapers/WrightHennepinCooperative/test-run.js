require("dotenv").config();
const debug = require('debug')('ep-scraper:wrighthennepincooperative');
const path = require('path');
const fs = require('fs').promises;
const browserHelperClass = require("../../helpers/browserHelper");
const {
    randomSleepDuration,
} = require("../../helpers/scraperHelpers");

const vendor = "WrightHennepinCooperative";
const LOGIN_URL = "https://billing.whe.org/mcp/login";
const API_BASE = "https://api.whe.org/api";

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requiresStealth: true,
    __useDefaultUserAgent: true,
    defaultNavigationTimeout: 60 * 1000,
    defaultTimeout: 120 * 1000,
    headless: "new",
    args: ['--no-sandbox', '--disable-setuid-sandbox']
};

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {
    const downloadPath = path.join(__dirname, '..', '..', 'pdfs', vendor);
    await fs.mkdir(downloadPath, { recursive: true });
    browserHelper.__downloadPath = downloadPath;

    const loginAccount = {
        online_access_username: 'utilities@energyprint.com',
        online_access_password: 'EnergyPrint1',
    };

    try {
        await browserHelper.getPage();
        await browserHelper.page.setViewport({ width: 1920, height: 1000, deviceScaleFactor: 2 });

        const authData = await login(browserHelper.page, loginAccount);
        debug("Logged in — member #%s", authData.memberNumber);

        // Get accounts from API
        const accountListJson = await browserHelper.page.evaluate(async (apiBase, memberNum, token) => {
            const res = await fetch(apiBase + "/v1/accounts/member/" + memberNum, {
                headers: { "Authorization": "Bearer " + token },
            });
            if (!res.ok) throw new Error("Account list HTTP " + res.status);
            return await res.text();
        }, API_BASE, authData.memberNumber, authData.accessToken);

        const accountList = JSON.parse(accountListJson);
        const portalAccounts = accountList.results || [];
        debug("Found %d account(s)", portalAccounts.length);

        for (const portalAcct of portalAccounts) {
            const acctNum = String(portalAcct.accountNumber);
            debug("Processing account: %s", acctNum);
            await downloadForAccount(browserHelper.page, acctNum, loginAccount.online_access_username, authData.accessToken);
            await randomSleepDuration(debug, 1, 2);
        }
    } catch (err) {
        debug("Fatal error:", err);
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function login(page, loginAccount) {
    const username = loginAccount.online_access_username;
    const password = loginAccount.online_access_password;
    debug("Navigating to login page...");
    await page.goto(LOGIN_URL, { waitUntil: "networkidle2", timeout: 60000 });
    await page.waitForSelector('input[type="text"]', { visible: true, timeout: 30000 });
    await randomSleepDuration(debug, 1, 2);

    await page.type('input[type="text"]', username, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);
    await page.type('input[type="password"]', password, { delay: 80 });
    await randomSleepDuration(debug, 0.5, 1);

    await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll("button"));
        const loginBtn = buttons.find(b => b.textContent.trim() === "Log in");
        if (loginBtn) loginBtn.click();
    });

    await page.waitForFunction(
        () => window.location.href.includes("/accountoverview"),
        { timeout: 30000 }
    );
    await page.waitForNavigation({ waitUntil: "networkidle2", timeout: 30000 }).catch(() => {});
    await randomSleepDuration(debug, 2, 3);

    const authData = await page.evaluate(() => {
        const currentUser = JSON.parse(localStorage.getItem("mcp_currentUser") || "{}");
        return {
            accessToken: currentUser.accessToken || localStorage.getItem("mcp_auth-token"),
            memberNumber: currentUser.memberNumber,
        };
    });

    if (!authData.accessToken) throw new Error("No access token found after login");
    return authData;
}

async function downloadForAccount(page, acctNum, username, accessToken) {
    debug("[%s] Fetching billing history...", acctNum);
    const billsJson = await page.evaluate(async (apiBase, accountNumber, token) => {
        const res = await fetch(apiBase + "/v1/account/" + accountNumber + "/bills", {
            headers: { "Authorization": "Bearer " + token },
        });
        if (!res.ok) throw new Error("Bills API HTTP " + res.status);
        return await res.text();
    }, API_BASE, acctNum, accessToken);

    const bills = JSON.parse(billsJson);
    if (!bills || bills.length === 0) {
        debug("[%s] No bills found — skipping", acctNum);
        return;
    }

    const bill = bills[0];
    const billDateMatch = bill.billDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!billDateMatch) {
        debug("[%s] Cannot parse billDate — skipping", acctNum);
        return;
    }
    const invoiceDate = billDateMatch[1] + billDateMatch[2] + billDateMatch[3];
    debug("[%s] Invoice date: %s, statementID: %s", acctNum, invoiceDate, bill.statementID);

    const pdfUrl = API_BASE + "/v2/pdfbill/" + bill.billViewDownLoadUrl + "/" + bill.statementID + "/" + bill.statementStartDate + "/";
    debug("[%s] Fetching PDF...", acctNum);

    const base64 = await page.evaluate(async (url, token) => {
        const res = await fetch(url, {
            headers: { "Authorization": "Bearer " + token },
        });
        if (!res.ok) throw new Error("PDF HTTP " + res.status + " " + res.statusText);
        const ab = await res.arrayBuffer();
        const bytes = new Uint8Array(ab);
        let binary = "";
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
        }
        return btoa(binary);
    }, pdfUrl, accessToken);

    const buffer = Buffer.from(base64, "base64");
    if (!buffer || buffer.length < 1000) {
        debug("[%s] PDF buffer too small (%d bytes) — skipping", acctNum, buffer ? buffer.length : 0);
        return;
    }

    const targetFileName = vendor + "_" + acctNum + "_" + invoiceDate + ".pdf";
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);
    await fs.writeFile(targetFilePath, buffer);
    debug("[%s] Saved: %s (%d bytes)", acctNum, targetFileName, buffer.length);}

main();
