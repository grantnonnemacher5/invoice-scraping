// This is a weird third-party bill provider that provides Columbia gas bills for 3 locations.

require("dotenv").config()
const fs = require('fs').promises;
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const {sleep, deleteFilesWithoutPrefix } = require("../../helpers/scraperHelpers")

const {deleteFileIfExists, waitUntilFilesExist} = require("../../helpers/scraperHelpers")
const puppeteer = require('puppeteer');

const SUMMARY_ACCOUNTS = ["fr5300"]

async function main() {

    const accounts = await db("utility_accounts")
                            .where("delivery_method", "LIKE", "%online%")
                            .whereIn("status", ["Active", "Onboarding"])
                            .andWhere("online_access_url", "LIKE", "%ldcaviator%")
                            .select("online_access_username", "online_access_password", "acct_num")

    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter( a => a.online_access_username ).filter(a => /^\d+$/.test(a.online_access_username))
    console.log(uniqueAccounts)
    const browser = await puppeteer.launch({ 
        headless: false,
        defaultViewport: null,
        userDataDir: `${process.cwd()}\\chrome-data-dir`,
        args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
     });
    const page = await browser.newPage();


    
    const companyNames = ["ColumbiaGasOhio", "ColumbiaGasPennsylvania", "ColumbiaGasVirginia", "ColumbiaGasMaryland"]
    for (let i in uniqueAccounts) {
      for (let companyName of companyNames) {
        await deleteFilesWithoutPrefix(`pdfs/${companyName}/`, "Columbia")
      }
      await page.goto('https://www.ldcaviator.com/GTSBillViewer/Default.aspx')
      await page.waitForSelector("#MainContent_mInvoiceGroupTextBox")
        let account = uniqueAccounts[i]
        let {online_access_username, online_access_password, acct_num} = account
        console.log("Starting to scrape login: ", online_access_username)

        await page.type('#MainContent_mInvoiceGroupTextBox', online_access_username); 
        await page.type('#MainContent_mAccessCodeTextBox', online_access_password); 
        await sleep(3000)
        
        await page.click('#MainContent_mSubmitButton'),
        await sleep(3000)
        
        await page.waitForSelector("#MainContent_mYesButton", {timeout: 300000})
        await sleep(3000)
        await page.click("#MainContent_mYesButton")
        const firstBillSelector = "#ctl00_MainContent_gT_it1_0_LinkButton1"
        await page.waitForSelector(firstBillSelector)
        const pdfLink = await page.$(firstBillSelector);
        const invoiceDate = await page.evaluate(() => {
          const aTag = document.querySelector("#ctl00_MainContent_gT_it1_0_LinkButton1");
          return aTag.textContent
        });
        const invoiceGroupNumber = await page.evaluate(() => {
          const input = document.querySelector('#MainContent_mInvoiceGroupTextBox');
          return input.value
        });
        const downloadedFileName = `${invoiceGroupNumber}.pdf`
      await sleep(2000)
      await pdfLink.click()
      await sleep(5000)
      await waitUntilFilesExist("pdfs/", [downloadedFileName])

      const accounts = await db("utility_accounts as ua")
                            .join("utility_companies as uc", "uc.id", "ua.utility_company_id")
                            .where("delivery_method", "LIKE", "%online%")
                            .whereIn("ua.status", ["Active", "Onboarding"])
                            .where("online_access_username", "=", online_access_username)
      for (let account of accounts) {
        const companyName = account.name.replace(/\s|of/g, "")
        console.log(companyName)
        const newFileName = `pdfs/${companyName}/${companyName}_${account.acct_num}_${formatDateToYYYYMMDD(invoiceDate)}.pdf`
        console.log(newFileName)
        await fs.copyFile(`pdfs/${downloadedFileName}`, newFileName)

      }
      await deleteFileIfExists(`pdfs/${downloadedFileName}`)

      // get metadata - utility company, account #'s, 
      // for each account
      // copy file for each account


        await sleep(5000)
    }

    console.log("closing browser... ")
    await browser.close();
    process.exit()
}



main()
