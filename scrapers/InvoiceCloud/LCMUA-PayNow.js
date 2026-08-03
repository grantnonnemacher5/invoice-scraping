require("dotenv").config()
const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const {sleep} = require("../../helpers/scraperHelpers")
const { DateTime } = require('luxon');
const puppeteer = require('puppeteer');
const {deleteFileIfExists, waitUntilFilesExist} = require("../../helpers/scraperHelpers")
function isDateWithinLastDay(date) {
  const now = DateTime.now();

  // Check if the date is within the last 24 hours
  return date > now.minus({ days: 1 });
}

const selectors = {
  firstPageLoad: 'input[type="text"]',
  submitLoginButton: "#ctl00_ctl00_cphBody_cphBodyLeft_btnSearch",
  loginSuccess: "#ctl00_ctl00_cphBody_cphBodyLeft_btnPaySelectedInvoicesTop",
  firstBillLink: "a.item-first,a.primary-action",
  payNowButton: "a[href*='customerlocator.aspx']"
}




async function main() {

  const accounts = await db("utility_accounts")
  .where("delivery_method", "LIKE", "%online%")
  .whereIn("status", ["Active", "Onboarding"])
  .andWhere('online_access_url', 'LIKE', "%lcmua%")
  .select("online_access_username", "online_access_password", "acct_num")
  const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username )

  for (let account of uniqueAccounts) {
    const {online_access_password, online_access_username} = account

    const browser = await puppeteer.launch({ 
      protocolTimeout: 300000,
      headless: false,
      defaultViewport: null,
      __requiresRecaptchaSolver: true,
      userDataDir: `${process.cwd()}\\chrome-data-dir`,
      args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
    }); // headless: false will show the browser UI
    const startUrl = "https://www.invoicecloud.com/lakecitymunicipalutilityauthority"
    const page = await browser.newPage();
    
    await page.goto(startUrl);
    await sleep(10000)
    page.waitForSelector(selectors.payNowButton, {timeout: 180000})
    await Promise.all([
      await page.click(selectors.payNowButton),
      page.waitForSelector(selectors.firstPageLoad, {timeout: 180000})
    ])
    const inputs = await page.$$('input[type="text"]');
    await inputs[0].type(online_access_username);
    await sleep(1000)
    await inputs[1].type(online_access_password);
    await sleep(1000)
    
    await Promise.all([
      await page.click(selectors.submitLoginButton),
      page.waitForNavigation({ waitUntil: 'networkidle0' })
    ])
    console.log("Submitted form")
    await sleep(1000)
    const firstRow = await page.$("tr.odd");
    if (!firstRow) continue
    const billId =  await firstRow.$eval('td:nth-child(3)', td => td.textContent.trim());
    const acctNum = await firstRow.$eval('td:nth-child(4)', td => td.textContent.trim());
    const rawInvoiceDate = await firstRow.$eval('td:nth-child(6)', td => td.textContent.trim());
    console.log("raw invoice date", rawInvoiceDate)
    const invoiceDate = DateTime.fromFormat(rawInvoiceDate, 'M/d/yyyy').toFormat('yyyyMMdd');

    // Click the first "a.item-first,a.primary-action" link in the firstRow
    const firstBillLink = await firstRow.$(selectors.firstBillLink);
    if (firstBillLink) {
        await firstBillLink.click();
    }

    const originalFileName =`${billId}.pdf`

    console.log("originalFileName", originalFileName)
    
    await waitUntilFilesExist("pdfs/", [originalFileName])
    const newFileName = `pdfs/LCMUA/LCMUA_${acctNum || online_access_username}_${invoiceDate}.pdf`
    console.log(newFileName)
    try {
      await fs.rename(`pdfs/${originalFileName}`, newFileName)
    } catch(e) {
      console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!file not found for ", acctNum)
    }
    await browser.close();
  }

  process.exit()

}

main()
