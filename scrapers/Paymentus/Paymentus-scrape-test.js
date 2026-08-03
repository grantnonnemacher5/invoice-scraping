/**
 * TEST HARNESS — Paymentus scraper
 * Uses hardcoded accounts from Paymentus_account_data.csv to bypass DB.
 * Run: DEBUG=ep-scraper:paymentus node scrapers/Paymentus/Paymentus-scrape-test.js
 */
require("dotenv").config();
const debug = require('debug')('ep-scraper:paymentus');
const path = require('path');
const fs = require('fs').promises;
const axios = require('axios');
const browserHelperClass = require("../../helpers/browserHelper");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { randomSleepDuration, ensureFolderExists } = require("../../helpers/scraperHelpers");

const vendor = 'Paymentus';

// ─── Hardcoded test accounts from Paymentus_account_data.csv ─────────────────
// Structure mirrors what getAccounts() returns (uniqueAccounts with acct_nums)
const TEST_UTILITY_CONFIG = [
    {
        utilityCompanyId: 1415,
        loginUrl: 'https://ipn2.paymentus.com/cp/winv',
        label: 'Winchester Public Utilities',
        uniqueAccounts: [
            {
                online_access_username: 'utilities@energyprint.com',
                online_access_password: 'EnergyPrint1',
                // All Winchester account numbers needing bills (from CSV)
                acct_nums: ['029041', '003697', '029113', '015209', '029133',
                            '029210', '015207', '015206', '029026', '029050'],
            },
        ],
    },
    {
        utilityCompanyId: 1729,
        loginUrl: 'https://ipn.paymentus.com/cp/sxan',
        label: 'City of Sugar Land',
        uniqueAccounts: [
            {
                online_access_username: 'utilities@energyprint.com',
                online_access_password: 'EnergyPrint1',
                // Sugar Land account numbers (DB acct_nums, appear as suffixes in UI)
                acct_nums: ['82840', '65590', '94418'],
            },
        ],
    },
    {
        utilityCompanyId: 1248,
        loginUrl: 'https://ipn4.paymentus.com/cp/nile',
        label: 'City of Niles',
        uniqueAccounts: [
            {
                online_access_username: 'utilities@energyprint.com',
                online_access_password: 'EnergyPrint1',
                acct_nums: ['116-7910-00'],
            },
        ],
    },
    {
        utilityCompanyId: 331,
        loginUrl: 'https://ipn.paymentus.com/cp/hnro',
        label: 'County of Henrico',
        uniqueAccounts: [
            {
                online_access_username: 'utilities@energyprint.com',
                online_access_password: 'EnergyPrint1',
                acct_nums: ['0039698-01062161', '4333283-01016975'],
            },
        ],
    },
];

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __requiresStealth: true,
    __requiresRecaptchaSolver: true,
    __useRebrowser: true,          // close Runtime.Enable CDP leak (Datadome / reCAPTCHA v3 scoring)
    __useDefaultUserAgent: true,   // keep stealth's consistent UA instead of a random per-username one
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 120 * 1000,
    headless: false,
};

// Common real desktop viewports — picked at random per session (see ongoing scraper).
const VIEWPORTS = [
    { width: 1920, height: 1080 },
    { width: 1536, height: 864 },
    { width: 1680, height: 1050 },
    { width: 1600, height: 900 },
    { width: 1440, height: 900 },
];
function randomViewport() {
    const v = VIEWPORTS[Math.floor(Math.random() * VIEWPORTS.length)];
    return { ...v, deviceScaleFactor: 1 };
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

// Solve reCAPTCHA before clicking Login (same pattern as LADWP)
browserHelper.submitFormPromise = async function overrideSubmitFormPromise(loginButtonSelector) {
    if (this.__isRecaptchaSolverEnabled) {
        this.__debug("Solving reCAPTCHA...");
        await this.page.solveRecaptchas();
        this.__debug("Solving reCAPTCHA... OK");
    }
    await Promise.all([
        this.page.waitForNavigation({ waitUntil: 'networkidle0' }),
        this.elementClickUsingEvaluate(loginButtonSelector),
    ]);
};

async function main() {
    browserHelper.__downloadPath = await ensureFolderExists(vendor);
    debug(`Download path: ${browserHelper.__downloadPath}`);

    for (const utilityConfig of TEST_UTILITY_CONFIG) {
        const { loginUrl, label, uniqueAccounts } = utilityConfig;
        debug(`\n\n===== Testing: ${label} =====`);

        for (const loginAccount of uniqueAccounts) {
            const { online_access_username, online_access_password, acct_nums } = loginAccount;
            debug(`\nSTART: ${vendor} | ${online_access_username} | ${label}`);
            debug(`  acct_nums: ${JSON.stringify(acct_nums)}`);

            try {
                await browserHelper.getPage();
                await browserHelper.page.setViewport(randomViewport());

                const loginDetails = {
                    loginUrl,
                    usernameSelector:     'input[type="text"]',
                    passwordSelector:     'input[type="password"]',
                    loginButtonSelector:  'input[type="submit"]',
                    loginSuccessSelector: '.accountItem',
                    badCredentialsSelector: '.error-message, [class*="error"][class*="login"]',
                    online_access_username,
                    online_access_password,
                };

                await browserHelper.logIn(loginDetails);
                debug(`[${online_access_username}] Logged in`);

                await scrapeLoginSession(browserHelper.page, loginAccount, loginUrl);

            } catch (err) {
                debug(`[${online_access_username}] Fatal: ${err.message}`);
                debug(err.stack);
                await savePuppeteerError({ online_access_username }, err);
            }

            await browserHelper.closeCurrentContext();
            debug(`END: ${vendor} | ${online_access_username} | ${label}`);
            await randomSleepDuration(debug, 5, 10);
        }
    }

    await browserHelper.closeBrowser();
    process.exit();
}

async function scrapeLoginSession(page, loginAccount, loginUrl) {
    const { online_access_username, acct_nums } = loginAccount;

    await page.waitForSelector('.accountItem', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 5);

    const accountCards = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.accountItem'));
        return cards.map((card, idx) => {
            const h2 = card.querySelector('h2');
            const h2Text = h2 ? h2.textContent.trim().replace(/\s+/g, ' ') : '';
            const match = h2Text.match(/Utility Bill\s*#\s*([A-Za-z0-9\-]+)/);
            const uiAcctNum = match ? match[1] : h2Text;
            const link = Array.from(card.querySelectorAll('a')).find(
                a => a.textContent.trim() === 'View Bill History'
            );
            return { idx, uiAcctNum, hasLink: !!link };
        });
    });

    debug(`[${online_access_username}] Cards on page: ${accountCards.map(c => c.uiAcctNum).join(', ')}`);

    for (const card of accountCards) {
        if (!card.hasLink) continue;

        const matchedDbAcctNum = findMatchingAcctNum(card.uiAcctNum, acct_nums);
        if (!matchedDbAcctNum) {
            debug(`[${online_access_username}] "${card.uiAcctNum}" not in target list — skipping`);
            continue;
        }
        debug(`[${online_access_username}] "${card.uiAcctNum}" → DB acct: "${matchedDbAcctNum}"`);

        try {
            await processAccountCard(page, card.idx, matchedDbAcctNum, online_access_username);
        } catch (err) {
            debug(`[${online_access_username}][${matchedDbAcctNum}] Error: ${err.message}`);
            await savePuppeteerError({ online_access_username, acct_num: matchedDbAcctNum }, err);
        }

        await navigateToLanding(page, loginUrl, online_access_username);
        await randomSleepDuration(debug, 4, 8);
    }
}

async function processAccountCard(page, cardIdx, acctNum, username) {
    debug(`[${username}][${acctNum}] Clicking View Bill History (card #${cardIdx})...`);

    await page.evaluate((idx) => {
        const cards = Array.from(document.querySelectorAll('.accountItem'));
        if (!cards[idx]) throw new Error(`accountItem[${idx}] not found`);
        const link = Array.from(cards[idx].querySelectorAll('a')).find(
            a => a.textContent.trim() === 'View Bill History'
        );
        if (!link) throw new Error(`No "View Bill History" link in card ${idx}`);
        link.click();
    }, cardIdx);

    await page.waitForSelector('tbody tr td', { timeout: 30000 });
    await randomSleepDuration(debug, 2, 5);

    await downloadMostRecentBill(page, acctNum, username);
}

async function downloadMostRecentBill(page, acctNum, username) {
    const firstRow = await page.evaluate(() => {
        // Locate "Bill Date" header cell to determine date column index dynamically
        const allRows = Array.from(document.querySelectorAll('tr'));
        const headerRow = allRows.find(r =>
            Array.from(r.querySelectorAll('td, th')).some(c => c.textContent.trim() === 'Bill Date')
        );
        const headerCells = headerRow
            ? Array.from(headerRow.querySelectorAll('td, th')).map(c => c.textContent.trim())
            : [];
        const billDateIdx = headerCells.indexOf('Bill Date'); // -1 if not found → fall back to col 1

        // Winchester uses <td> for its header row (no link) — require a link to skip it
        const dataRows = Array.from(document.querySelectorAll('tbody tr')).filter(
            r => r.querySelectorAll('td').length >= 2 && r.querySelector('a')
        );
        if (!dataRows.length) return null;
        const cells = Array.from(dataRows[0].querySelectorAll('td'));
        const link = dataRows[0].querySelector('a');
        const dateIdx = billDateIdx >= 0 ? billDateIdx : 1;
        return {
            billDateRaw: cells[dateIdx] ? cells[dateIdx].textContent.trim() : '',
            pdfUrl: link ? link.getAttribute('href') : null,
        };
    });

    if (!firstRow) {
        debug(`[${username}][${acctNum}] No bill rows found`);
        return;
    }
    if (!firstRow.pdfUrl) {
        debug(`[${username}][${acctNum}] No PDF URL in first row`);
        return;
    }

    const billDate = parseBillDate(firstRow.billDateRaw);
    if (!billDate) {
        debug(`[${username}][${acctNum}] Cannot parse date: "${firstRow.billDateRaw}"`);
        return;
    }
    debug(`[${username}][${acctNum}] Date: "${firstRow.billDateRaw}" → ${billDate}, URL: ${firstRow.pdfUrl.substring(0, 70)}...`);

    const targetFileName = `${vendor}_${acctNum}_${billDate}.pdf`;
    const targetFilePath = path.join(browserHelper.__downloadPath, targetFileName);

    const alreadyExists = await fs.access(targetFilePath).then(() => true).catch(() => false);
    if (alreadyExists) {
        debug(`[${username}][${acctNum}] Already exists: ${targetFileName}`);
        return;
    }

    debug(`[${username}][${acctNum}] Downloading: ${targetFileName}...`);
    let buffer;
    try {
        const response = await axios.get(firstRow.pdfUrl, {
            responseType: 'arraybuffer',
            timeout: 90000,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/pdf,application/octet-stream,*/*',
            },
        });
        buffer = Buffer.from(response.data);
    } catch (err) {
        debug(`[${username}][${acctNum}] Download failed: ${err.message}`);
        throw err;
    }

    if (buffer.length < 1000) {
        debug(`[${username}][${acctNum}] PDF too small (${buffer.length} bytes) — skipping`);
        return;
    }

    await fs.writeFile(targetFilePath, buffer);
    debug(`[${username}][${acctNum}] ✓ Saved: ${targetFileName} (${buffer.length} bytes)`);
}

async function navigateToLanding(page, loginUrl, username) {
    const landingBase = loginUrl.replace(/\/cp\/[^/]+$/, '/cp/landing.action');
    debug(`[${username}] → Returning to accounts landing`);

    try {
        await page.goBack({ waitUntil: 'networkidle2', timeout: 30000 });
        const onAccounts = await page.$('.accountItem').catch(() => null);
        if (onAccounts) return;
    } catch (_) {}

    await page.goto(landingBase, { waitUntil: 'networkidle2', timeout: 30000 });
    await page.waitForSelector('.accountItem', { timeout: 30000 });
}

function findMatchingAcctNum(uiAcctNum, acctNums) {
    if (!acctNums || !acctNums.length) return null;
    const uiNorm = uiAcctNum.replace(/-/g, '');
    for (const n of acctNums) {
        const s = String(n);
        if (
            uiAcctNum === s ||
            uiAcctNum.endsWith('-' + s) ||
            uiAcctNum.endsWith(s) ||
            uiAcctNum.includes(s) ||
            uiNorm === s.replace(/-/g, '')         // normalized: handles Niles "116791000" → "116-7910-00"
        ) {
            return s;
        }
    }
    return null;
}

function parseBillDate(raw) {
    // ISO format: YYYY-MM-DD (Winchester)
    const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) return `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}`;

    // Month-name format: "Mon DD, YYYY" (Sugar Land)
    const MONTHS = {
        Jan: 1, Feb: 2, Mar: 3, Apr: 4,  May: 5,  Jun: 6,
        Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
    };
    const m = raw.match(/(\w{3})\s+(\d+),\s+(\d{4})/);
    if (!m || !MONTHS[m[1]]) return null;
    return `${m[3]}${String(MONTHS[m[1]]).padStart(2, '0')}${String(m[2]).padStart(2, '0')}`;
}

main();
