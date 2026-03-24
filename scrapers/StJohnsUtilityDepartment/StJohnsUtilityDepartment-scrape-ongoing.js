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


async function main() {

    const browser = await puppeteer.launch({ 
        protocolTimeout: 300000,
        headless: false,
        defaultViewport: null,
        userDataDir: `${process.cwd()}\\chrome-data-dir`,
        args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
     }); // headless: false will show the browser UI
    const page = await browser.newPage();

    // Navigate to the login page
    const date29DaysAgo = DateTime.now().minus({ days: 29 }).toISODate();

    const accounts = await db("utility_accounts")
                            .where("delivery_method", "LIKE", "%online%")
                            .whereIn("status", ["Active", "Onboarding"])
                            .andWhere({utility_company_id: 1759})
                            .where("latest_invoice_date", "<", date29DaysAgo)
                            .select("online_access_username", "online_access_password", "acct_num")

    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username )
    console.log(uniqueAccounts)
    await deleteFileIfExists("pdfs/Webview.pdf")

    const startUrl = "https://sjcfl.us/Utilities/Billpay.aspx"

    for (let i in uniqueAccounts) {
        let account = uniqueAccounts[i]
        let {online_access_username, online_access_password} = account
        console.log("Starting to scrape login: ", online_access_username)


        await page.goto(startUrl);
        await sleep(1000)
        await page.click('#signMeIn'); 
        await page.waitForSelector('#ctl00_ctl00_cphBody_cphBodyLeft_txtEmailAddress', {timeout: 180000})
        await sleep(1000)
        await page.type('#ctl00_ctl00_cphBody_cphBodyLeft_txtEmailAddress', online_access_username); 
        await page.type('#ctl00_ctl00_cphBody_cphBodyLeft_txtPassword', online_access_password); 
        await sleep(1000)
        console.log("logging in")
        await Promise.all([
          await page.click('#ctl00_ctl00_cphBody_cphBodyLeft_btnLogin'),
          page.waitForSelector("a[href*='customergroupledger.aspx']", {timeout: 180000})
        ])
        
        await page.click('a[href="CustomerGroupLedger.aspx?mode=open"]');
        console.log("Going to bill links")
        await sleep(10000)
        
        await page.waitForSelector('tr[role="row"]');


        browser.on("targetcreated", async(target) => {
          const newPage = await target.page()
          if (newPage) {
            await sleep(3000)
            await newPage.close()
          }
        })

        // Get all the rows
        const pageIndex = [null, 3,4,5]//,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5]
        for (let i of pageIndex) {
          if (i) {
            await page.click(`.paginate_button[data-dt-idx="${i}"]`)
            sleep(1000)
          }
          const rows = (await page.$$('tr[role="row"]')).slice(1);

          for (const row of rows) {
            // Extracting the invoice date (assuming it's in a format like 'MM/DD/YYYY')
            console.log(row)
            const invoiceDate = await row.$eval('td.hidden-xs:nth-child(4)', td => td.innerText.trim());

            console.log("Invoice Date", invoiceDate)
            
            // Convert the date to 'YYYYMMDD'
            const date = DateTime.fromFormat(invoiceDate, 'M/d/yyyy')
            const formattedDate = date.toFormat('yyyyMMdd');
            
            if (!isDateWithinLastDay(date)) {

              
              const acctNum = await row.$eval('td.hidden-xs:nth-child(2) .summary-column-sub-item', td => td.innerText.replace("Account #", "").trim())

              console.log("looking at ", acctNum)
              
              const viewInvoiceLink = await row.$('a[aria-label*="View invoice"]');
              if (viewInvoiceLink) {
                await sleep(2000) 
                await page.evaluate(el => el.click(), viewInvoiceLink);
                await sleep(20000)
                const newFileName = `pdfs/StJohnsUtilityDepartment/StJohnsUtilityDepartment_${acctNum || online_access_username}_${formattedDate}.pdf`
                const files = await fs.readdir('pdfs');
                const pdfFile = files.find(file => /^\d+\.pdf$/.test(file));
                try {
                  await fs.rename(`pdfs/${pdfFile}`, newFileName)
                } catch(e) {
                  console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!file not found for ", acctNum)
                }
                
              }
            }
          }
        }
    }
    
    // Close the browser when you're done
    console.log("closing browser... ")
    await browser.close();
    process.exit()
}



main()
