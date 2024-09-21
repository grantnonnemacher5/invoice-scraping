require("dotenv").config()
const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const {sleep, randomSleepDuration} = require("../../helpers/scraperHelpers")
const { DateTime } = require('luxon');
const puppeteer = require('puppeteer');
const {deleteFileIfExists, waitUntilFilesExist, deleteNonDirectoryFiles} = require("../../helpers/scraperHelpers")
function isDateWithinLastDay(date) {
  const now = DateTime.now();

  // Check if the date is within the last 24 hours
  return date > now.minus({ days: 1 });
}

const selectors = {
  firstPageLoad: "#ctl00_ctl00_cphBody_cphBodyLeft_ctrlVSInputs_rptInputs_ctl01_txtValue",
  submitLoginButton: "#ctl00_ctl00_cphBody_cphBodyLeft_btnSearch",
  loginSuccess: "#ctl00_ctl00_cphBody_cphBodyLeft_btnPaySelectedInvoicesTop",
  firstBillLink: "a.item-first",
  payNow: "#ctl00_ctl00_cphBody_cphBodyLeft_lnkExpressPay"
}


const startUrl = "https://www.invoicecloud.com/portal/(S(jofd1iob3qrmncrylu22utdv))/2/Site2.aspx?g=78924ab6-cc4b-48e4-8c47-4bdda488bfd5"

async function main() {

  console.log(await db("utility_accounts")
  .where("delivery_method", "LIKE", "%online%")
  .whereIn("status", ["Active", "Onboarding"])
  .andWhere('utility_company_id', '=', 79)
  .andWhere('locating_instructions', 'LIKE', "%pay now%")
  .select("online_access_username", "online_access_password", "acct_num").toSQL())

  const accounts = await db("utility_accounts")
  .where("delivery_method", "LIKE", "%online%")
  .whereIn("status", ["Active", "Onboarding"])
  .andWhere('utility_company_id', '=', 79)
  .andWhere('locating_instructions', 'LIKE', "%pay now%")
  .select("online_access_username", "online_access_password", "acct_num")
  const uniqueAccounts = accounts || arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username )

  console.log(uniqueAccounts)

  for (let account of uniqueAccounts) {
    await deleteNonDirectoryFiles("pdfs/")
    const {online_access_password, online_access_username} = account

    const browser = await puppeteer.launch({ 
      protocolTimeout: 300000,
      headless: false,
      defaultViewport: null,
      userDataDir: `${process.cwd()}\\chrome-data-dir`,
      args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
    }); // headless: false will show the browser UI

    const page = await browser.newPage();
    
    await page.goto(startUrl);

    await page.waitForSelector(selectors.payNow, {timeout: 180000})

    await Promise.all([
      await page.click(selectors.payNow),
      page.waitForSelector('input[type="text"]')
    ])

    const inputs = await page.$$('input[type="text"]');
    await inputs[0].type(online_access_username);
    
    await Promise.all([
      await page.click(selectors.submitLoginButton),
      page.waitForNavigation({ waitUntil: 'networkidle0' })
    ])

    const firstRow = await page.$("tr.odd");3.
    if (!firstRow) continue
    const acctNum = await firstRow.$eval('td:nth-child(3)', td => td.textContent.trim());
    const rawInvoiceDate = await firstRow.$eval('td:nth-child(6)', td => td.textContent.trim());
    console.log("raw invoice date", rawInvoiceDate)
    const invoiceDate = DateTime.fromFormat(rawInvoiceDate, 'M/d/yyyy').toFormat('yyyyMMdd');
    const newFileName = `pdfs/StLouisPark/StLouisPark_${acctNum || online_access_username}_${invoiceDate}.pdf`
    console.log("newFileName", newFileName)

    // Click the first 'a.item-first' link in the firstRow
    const firstBillLink = await firstRow.$(selectors.firstBillLink);
    await deleteNonDirectoryFiles("pdfs/")
    if (firstBillLink) {
        await firstBillLink.click();
    }
    await randomSleepDuration(console.log, 20,30)
    const files = await fs.readdir('pdfs/');
    const filesWithStats = await Promise.all(files.map(async fileName => ({
      name: fileName,
      time: (await fs.stat(`pdfs/${fileName}`)).mtime
    })));
    const latestFile = filesWithStats.sort((a, b) => b.time - a.time)[0].name;
    originalFileName = latestFile;
    console.log("Latest file detected:", originalFileName);
    
    console.log("originalFileName", originalFileName)
    
    await waitUntilFilesExist("pdfs/", [originalFileName])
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
