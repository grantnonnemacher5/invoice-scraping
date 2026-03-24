require("dotenv").config()
const debug = require('debug')('ep-scraper:symmetry');
const browserHelperClass = require("../../helpers/browserHelper");
const {deleteFilesWithoutPrefix} = require("../../helpers/scraperHelpers")
const path = require('path');
const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {
    randomSleepDuration,
    getCompanyNameFromFile,
    ensureFolderExists,
    waitUntilFilesExist,
    ensureFileIsSavedWithCorrectName,
    deleteFileIfExists,
    getAccounts
} = require("../../helpers/scraperHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const { random } = require("lodash");

const vendor = getCompanyNameFromFile(__filename);

const customPuppeteerLaunchOptions = {
    __debug: debug,
    __clickUsingEvaluate: true,
    __requireStealth: true,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
    // headless: false
}

let loginDetails = {
    loginUrl: 'https://portal.symmetryenergy.com/login/',
    usernameSelector: "#username",
    passwordSelector: "#password",
    cookiesAcceptSelector: "#tracking-consent-dialog-accept",
    loginButtonSelector: '#Login',
    loginSuccessSelector: '.profile-menuTrigger',
    badCredentialsSelector: ".loginError",
    invalidFormDataEntered: ".loginError",
    online_access_username: '$$____________$$',
    online_access_password: '$$____________$$',

};

const dashboardSelectors = {
    selectAccountPage: 'https://myaccount.columbiagasohio.com/dashboard/choose',
    customerSelector: 'select[name="Account"]',
    billingGroupSelector: 'select[name="Billing Group"]',
    invoicePage: 'https://portal.symmetryenergy.com/s/view-invoices',
    invoiceLinkSelector: 'a[href*="FileDownload"]',
    invoiceDateSelector: 'td[data-label="INVOICE DATE"][data-cell-value]'
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);
    
async function main() {

    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const {uniqueAccounts} = await getAccounts(763, {dateThreshold: 30});
    for (let account of uniqueAccounts) { // todo - filter out ldcaviator accounts
        const baseError = {
            utility_company_scraper_id: 31, // no saved scraper
            online_access_username: account.online_access_username,
        }
        loginDetails.online_access_username = account.online_access_username;
        loginDetails.online_access_password = account.online_access_password;
        debug(`\n\n\n\n\n\n\ START: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);

        try {
            await browserHelper.logIn(loginDetails);
            await scrapeGlobalAccount(browserHelper.page, account);
        } catch (err) {
            debug("Error scrapping account: (", loginDetails.online_access_username, ")", err);
            await savePuppeteerError({...baseError, screenshots: browserHelper.screenshotLog}, err)
        }
        await browserHelper.closeCurrentContext();
        debug(`END: ===================================== ${vendor} | ${loginDetails.online_access_username} ======================================================`);
        debug("Doing long sleep...");
        await randomSleepDuration(debug, 50, 60);
    }

    await browserHelper.closeBrowser();
    process.exit();
}



async function scrapeGlobalAccount(page, account) {

    // open select accounts page:
    await page.goto(dashboardSelectors.invoicePage, {waitUntil: 'networkidle0'});
    debug("I'm on the invoice page")
    await randomSleepDuration(debug);

    // for each customer option
    // for each billing group
    const customerOptions = await page.$$eval(`${dashboardSelectors.customerSelector} option`, options =>
      options.map(option => ({
        value: option.value,
        text: option.textContent.trim()
      }))
    );
  
    // Log customer options for debugging
    console.log('Customer Options:', customerOptions.map(opt => opt.text));

    
    const activeLocatingInstructions = await db("utility_accounts as ua")
      .where({utility_company_id: 763, status: "Active"})
      .whereIn('acct_num', account.acct_nums)
      .pluck("locating_instructions")
    
      console.log(activeLocatingInstructions)

    const customerOptionsToScrape = customerOptions.filter(opt =>
      activeLocatingInstructions.some(instruction =>
        instruction.replace(/[^\w]/ig, "").toLowerCase().includes(opt.text.replace(/[^\w]/ig, "").toLowerCase())
      )
    )

    console.log("About to scrape for these customers:", customerOptionsToScrape)
    
    for (const customerOption of customerOptionsToScrape) {
      debug(`Selecting customer option: ${customerOption.text} (value: ${customerOption.value})`);
      // Select the customer option by its value
      await page.select(dashboardSelectors.customerSelector, customerOption.value);
      await randomSleepDuration(debug);

      // Get options for billing group selector after selecting a customer
      const billingGroupOptions = await page.$$eval(`${dashboardSelectors.billingGroupSelector} option`, options => 
        options.map(option => option.value).filter(o => o.value != "All")
      );

      billingGroupOptions.forEach((option, i) => {
        console.log(`${i}: ${option}`)
      })

      for (const billingGroupOptionValue of billingGroupOptions) {
        // Select the billing group option by its value
        await page.select(dashboardSelectors.billingGroupSelector, billingGroupOptionValue);
        await randomSleepDuration(debug);
        await scrapeAccount(page, {name: customerOption.value, acct_nums: account.acct_nums, billingGroupOptionValue});
      }
    }



}

async function scrapeAccount(page, account) {
    await deleteFilesWithoutPrefix(browserHelper.__downloadPath, vendor)
    debug(`[Downloading latest bill....`);

    await randomSleepDuration(debug, 10,15);

    const invoiceLinkElement = await page.$(dashboardSelectors.invoiceLinkSelector);

    if (!invoiceLinkElement) {
      debug("No invoices available")
      return
    } else {
      console.log("I found an invoice link:", invoiceLinkElement)

    }

    let invoiceFileNameFromServer = null;

    page.on('response', response => {
      // Check if the response is a content disposition attachment, indicating a file download
      const contentDisposition = response.headers()['content-disposition'];
      if (contentDisposition && contentDisposition.includes('attachment')) {
          const filenameMatch = contentDisposition.match(/filename="?(.+)"?/);
          if (filenameMatch) {
            invoiceFileNameFromServer = filenameMatch[1]; // Capture the filename
            debug(`Detected file download with name: ${invoiceFileName}`);
          }
      }
    });
    // parse the bill date from its link

    // TODO: get invoice date - in cell 'td[data-label="INVOICE DATE"]' - first truthy value
    const accountNumber = await page.evaluate(() => {
      // Use vanilla JavaScript to select the element
      console.log("Getting account number")
      const selectElement = document.querySelector('select[name="Billing Group"]');
      if (!selectElement) {
        throw new Error('Select element with name="Billing Group" not found');
      }
      // Get the text of the currently selected option
      const selectedOption = selectElement.options[selectElement.selectedIndex];
      if (!selectedOption) {
        throw new Error('No option selected in Billing Group');
      }
      const selectedText = selectedOption.textContent.trim();
      // Extract the 5-digit number after the dash
      console.log("selectedText", selectedText)
      const match = selectedText.match(/-\s*(\d+)$/);
      return match ? match[1] : null;
    });
    // const accountNumber = selectedOptionValue ? selectedOptionValue.split(":")[0].trim().replace(/all/i, "") : "NoAcctNum"

    debug("accountNumber",accountNumber)

    const foundAccountInEp = await db("utility_accounts as ua").where({utility_company_id: 763}).where("locating_instructions", "LIKE", `%${accountNumber}%`).first();

    // if (!foundAccountInEp) {
    //   console.log("This account doesn't seem to be tracked or due in EP:", accountNumber)
    //   return
    // }
    
    const invoiceDate = await page.$eval(dashboardSelectors.invoiceDateSelector, el => el.getAttribute('data-cell-value').trim().replace(/\-/ig, ""));
    debug("invoiceDate",invoiceDate)
    
    debug("Clicking Download Link")

    await invoiceLinkElement.click()

    await randomSleepDuration(debug, 30,40)

    const files = await fs.readdir('pdfs/SymmetryEnergySolutions/');
    const downloadRegex = /^[^-]*(?<!\d)-[^_]*_.*\.pdf$/;
    let pdfFile = files.find(file => downloadRegex.test(file));
    const targetBillFileName = `${vendor}_${accountNumber}_${invoiceDate}.pdf`;
    console.log("pdfFile", pdfFile)
    console.log("invoiceFileNameFromServer", invoiceFileNameFromServer)
    console.log("targetBillFileName", targetBillFileName)
    
    // there's no unique information about the Invoice number, so we simply use the account name and the invoice's date as the pdf file name
    debug(`[${account.name}]: INFO | billFileName, ${targetBillFileName} | downloadedFilename ${pdfFile}`);
    debug(`[${account.name}]: ${targetBillFileName} Download started`);

    await waitUntilFilesExist(browserHelper.__downloadPath, [targetBillFileName, pdfFile]);
    pdfFile = pdfFile || files.find(file => downloadRegex.test(file));
    await ensureFileIsSavedWithCorrectName(browserHelper.__downloadPath, targetBillFileName, pdfFile);
    await buildAccountFilesFromMasterAccount(targetBillFileName)
    debug(`[${account.name}]: ${targetBillFileName} Download finished.`);
    await randomSleepDuration(debug);
}

async function buildAccountFilesFromMasterAccount(fileName) {
  const downloadPath = await ensureFolderExists(vendor);
  const acctNum = fileName.split("_")[1];
  if (!acctNum) return;
  console.log("Searching for account:", acctNum);
  const accounts = await db("utility_accounts as ua").where({utility_company_id: 763}).whereIn("status", ["Active", "Onboarding"]).where("locating_instructions", "LIKE", `%${acctNum}%`);
  for (const account of accounts) {
    const newFileName = fileName.replace(acctNum, account.acct_num);
    console.log("Saving...", newFileName);
    await fs.copyFile(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`);
  }
  // Delete the original file after creating copies for all accounts
  await fs.unlink(`${downloadPath}/${fileName}`);
  console.log(`${fileName} has been deleted after processing.`);
}

main()
