const fs = require('fs');
const fsPromise = fs.promises;
const path = require('path');
const db = require("../data/dw-config")
const debug = require('debug')('ep-scraper:scraperHelpers');
const {arrayUniq} = require("./arrayHelpers");

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function deleteFileIfExists(filePath) {
    try {
        await fsPromise.unlink(filePath);
        console.log(`File '${filePath}' successfully deleted`);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.error('Error occurred:', error);
        }
    }
}

async function randomSleepDuration(debug, min = 1, max = 5) {
    const sleepDuration = Math.floor(Math.random() * (max - min + 1)) + min;
    debug("sleeping for", sleepDuration, "second");
    await sleep(sleepDuration * 1000);
}

async function ensureFolderExists(folder, role="pdfs") {
    try {
        await fsPromise.access(path.join(role, folder));
    } catch (error) {
        await fsPromise.mkdir(path.join(role, folder), {recursive: true});
    }
    return path.join(path.join(getAppRootDir(), role, folder))
}

function getCompanyNameFromFile(filename) {
    const filenameWithoutExtension = path.basename(filename, path.extname(filename));
    return filenameWithoutExtension.split('-')[0];
}

function getAppRootDir() {
    let currentDir = __dirname;
    while (!fs.existsSync(path.join(currentDir, 'package.json'))) {
        currentDir = path.join(currentDir, '..')
    }
    return currentDir
}

async function renameFile(directory, oldName, newName) {
    await fsPromise.rename(path.join(directory, oldName), path.join(directory, newName));
}

async function filesExist(directory, filesNamesOrRegex) {
    const files = await fsPromise.readdir(directory);
    let doesFileExists;
    if (filesNamesOrRegex.every(item => item instanceof RegExp)) {
        doesFileExists = files.some(file => filesNamesOrRegex.some(regex => file.match(regex)));
    } else {
        doesFileExists = files.some(file => filesNamesOrRegex.includes(file));
    }
    if (!doesFileExists) {
        throw new Error(`None of the files ${filesNamesOrRegex} exists yet in ${directory}`);
    }
}

async function waitUntilFilesExist(path, files, downloadStartTime = Date.now(), downloadTimeout = 120000) {
    while ((Date.now() - downloadStartTime) < downloadTimeout) {
        try {
            // wait until at least one of the files exists
            await filesExist(path, arrayUniq(files));
            break;
        } catch (error) {
            await randomSleepDuration(console.log, 1, 1); // check every 1 second
        }
    }
}

async function ensureFileIsSavedWithCorrectName(__downloadPath, targetBillFileName, downloadedFileName) {
    try {
        await filesExist(__downloadPath, [targetBillFileName]);
    } catch (error) {
        await renameFile(__downloadPath, downloadedFileName, targetBillFileName);
    }
}

async function getCookieFromResponse(response, cookieName) {
    const setCookieHeader = response.headers['set-cookie'];
    console.log('setCookieHeader', setCookieHeader);
    const cookies = setCookieHeader.map(cookie => {
        const parts = cookie.split(';').map(part => part.trim());
        const cookiePart = parts.find(part => part.startsWith(`${cookieName}=`));
        if (cookiePart) {
            return cookiePart.substring(`${cookieName}=`.length);
        }
    }).filter(e => !!e);
    return cookies[0];
}

async function deleteFilesWithoutPrefix(directoryPath, prefix) {
    try {
        const files = await fsPromise.readdir(directoryPath);
        for (const file of files) {
            if (!file.startsWith(prefix)) {
                await fsPromise.unlink(path.join(directoryPath, file));
                console.log(`${file} was deleted successfully`);
            }
        }
    } catch (err) {
        console.error('Error occurred:', err);
    }
}

async function deleteNonDirectoryFiles(directoryPath) {
    try {
        const entries = await fsPromise.readdir(directoryPath, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                // await fsPromise.unlink(path.join(directoryPath, entry.name));
                console.log(`${entry.name} was deleted successfully`);
            }
        }
    } catch (err) {
        console.error('Error occurred:', err);
    }
}



async function getFileNameMatchingRegex(directoryPath, regex) {
    const files = await fsPromise.readdir(directoryPath);
    const matchingFiles = files.filter(file => regex.test(file));
    if (!matchingFiles.length) {
        debug(`No file matching regex ${regex} found in ${directoryPath}`);
    }
    return matchingFiles[0];
}

async function getAccounts(filter, options={}) {
    if (typeof filter === 'number') {
        filter = { utility_company_id: filter };
    }
    const {EXCLUDED_USERNAMES, EXCLUDED_WEBSITES, filterCb} = options;
    let accounts = await db("utility_account_meters as uam")
        .join("utility_accounts as ua", "uam.utility_account_id", "ua.id")
        .where("delivery_method", "LIKE", "%online%")
        .whereIn("ua.status", ["Active"])
        .whereIn("uam.status", ["Active"])
        .andWhere(filter)
        .andWhere("uam.billing_status", "!=", "Login Issue")
        .andWhere("uam.billing_status", "!=", "Account Update")
        .orderBy("latest_invoice_date")
        .select("online_access_username", "online_access_password", "online_access_url", "acct_num", "latest_invoice_date", "utility_company_id")

    
    console.log("accounts before date filter:", accounts.length, accounts)
    const today = new Date(); // Current date and time
    const thresholdDate = new Date(today.setDate(today.getDate() - (options.dateThreshold || 24)));
    accounts = accounts.filter( a => !a.latest_invoice_date || (new Date(a.latest_invoice_date) < thresholdDate) )
    console.log("accounts after date filter:", accounts.length, accounts)

    for (let account of accounts) {
        const {online_access_username} = account
        account.acct_nums = await db("utility_accounts").where({status: "Active", online_access_username}).where("utility_company_id", "=", account.utility_company_id).andWhere("latest_invoice_date", "<", thresholdDate).pluck("acct_num")
    }

    const acctNums = accounts
            .filter( a => !(EXCLUDED_WEBSITES || []).includes(a.online_access_url))
            .filter( a => !(EXCLUDED_USERNAMES || []).includes(a.online_access_username))
            .map(a => a.acct_num)
    let uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password", "online_access_url"]).filter(a => a.online_access_username)
    if (filterCb) uniqueAccounts = uniqueAccounts.filter(filterCb)
    if (EXCLUDED_WEBSITES) uniqueAccounts = uniqueAccounts.filter( a => !EXCLUDED_WEBSITES.includes(a.online_access_url)) // Sometimes we get bills from a third-party distributor, like Capterris
    if (EXCLUDED_USERNAMES) uniqueAccounts = uniqueAccounts.filter( a => !EXCLUDED_USERNAMES.includes(a.online_access_username)) // Sometimes we have bogus usernames like '*******' in the db. Not sure why
    debug(uniqueAccounts);
    return {uniqueAccounts, acctNums};
}

async function askQuestion(question) {
    const readline = require('readline');

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return new Promise((resolve) => {
        rl.question(question + "\n", (answer) => {
            rl.close();
            resolve(answer);
        });
    });
}

module.exports = {
    sleep,
    randomSleepDuration,
    ensureFolderExists,
    getCompanyNameFromFile,
    waitUntilFilesExist,
    renameFile,
    deleteFileIfExists,
    ensureFileIsSavedWithCorrectName,
    getCookieFromResponse,
    deleteFilesWithoutPrefix,
    getAccounts,
    getFileNameMatchingRegex,
    filesExist,
    askQuestion,
    deleteNonDirectoryFiles
}
