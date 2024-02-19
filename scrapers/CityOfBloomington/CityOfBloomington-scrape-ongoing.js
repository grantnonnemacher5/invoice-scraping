require("dotenv").config()
const fs = require('fs').promises;

const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers");
const { savePuppeteerError } = require("../../helpers/errorHelpers");
const {sleep} = require("../../helpers/scraperHelpers")
const { DateTime } = require('luxon');

function convertDateToYYYYMMDD(dateString) {
    return DateTime.fromFormat(dateString, 'M/d/yyyy').toFormat('yyyyMMdd');
}

const puppeteer = require('puppeteer');

async function main() {
  try {
    let baseError = {utility_company_scraper_id: 8 }

 
    const browser = await puppeteer.launch({ 
        protocolTimeout: 300000,
        headless: false,
        defaultViewport: null,
        userDataDir: `${process.cwd()}\\chrome-data-dir`,
        args: ['--profile=Default --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36"']
     }); // headless: false will show the browser UI
    const page = await browser.newPage();

    // Navigate to the login page


    const accounts = await db("utility_accounts")
                            .where("delivery_method", "LIKE", "%online%")
                            .whereIn("status", ["Active", "Onboarding"])
                            .andWhere({utility_company_id: 118})
                            .select("online_access_username", "online_access_password", "acct_num")

    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter(a => a.online_access_username ).slice(0,1)
    console.log(uniqueAccounts)

     const startUrl = "https://customerweb.bloomingtonmn.gov/"
     for (let i in uniqueAccounts) {
       let account = uniqueAccounts[i]
       let {online_access_username, online_access_password} = account
       baseError.online_access_username = online_access_username
       console.log("Starting to scrape login: ", online_access_username)
       
       
       await Promise.all([
         page.goto(startUrl),
         page.waitForNavigation({waitUntil: "networkidle2"})
        ])
        const logoutLink = await page.$('a[href="/Customer/App/LogOut"]');

        if (logoutLink) {
            console.log("I see the logout link")
            await logoutLink.click();
        } else {
            console.log('Logout link not found on the page.');
        }

        await page.waitForSelector("#userName")
        await page.type('#userName', online_access_username); 
        await page.type('#password', online_access_password); 
        await sleep(3000)
        console.log("logging in")
        await Promise.all([
          await page.click('.btn.btn-primary.pull-right'),
          page.waitForSelector("uib-accordion")
        ])

        let done = false;

        while (!done) {

          
          await sleep(6000)
          const panelHeadings = await page.$$(".panel-heading")
          for (let panelHeading of panelHeadings) {
            await sleep(2000)
            console.log("I'm clicking")
            const elementId = await page.evaluate(el => el.id, panelHeading);
            // await page.focus(`#${elementId} a`);
            // await page.keyboard.press('Enter');
            await page.click(`#${elementId} a`)
            
            await sleep(3000)
            const invoiceDate = await page.$eval(".row.text-align-to-bottom-of-row div:nth-child(3)", el => el.innerText.split("\n").pop())
            const acctNum = await page.$eval(".panel-open .col-xs-12.col-sm-8.col-md-9.ng-binding", el => el.innerText.match(/\((\d+)\)/)[0].replace(/[\(\)]/ig, ""))
            console.log("Clicking on the bill link")
            await page.click(`button[ng-click="gotoFirstStatementNumber('/Customer/Bills/Detail', account)"]`)
            await sleep(10000)
            console.log(invoiceDate)
            const newFileName = `pdfs/CityOfBloomington/CityOfBloomington_${acctNum || online_access_username}_${convertDateToYYYYMMDD(invoiceDate)}.pdf`
            try {
              const files = await fs.readdir('pdfs');
              const pdfFile = files.find(file => /^\d+\.pdf$/.test(file));
              await fs.rename(`pdfs/${pdfFile}`, newFileName)
            } catch(e) {
              console.log(e)
              console.log("file not found for ", acctNum)
            }
          }
          const nextPaginationLinkIndex = await page.$$eval('.pagination-page', items => {
            const currentItemIndex = items.findIndex(i => i.classList.contains("active"))
            console.log(items)  
            console.log("Current page index: ", currentItemIndex)
            if (currentItemIndex + 1 == items.length) return null
  
            
            return currentItemIndex + 1; // Check if it has the class 'Active'
          });
          
          console.log("next pagination link:", nextPaginationLinkIndex)
          await sleep(2000)
          if (nextPaginationLinkIndex == null) {
            done = true
          } else {
            console.log("Clicking next page...")
            await page.evaluate((index) => {
            const paginationLinks = Array.from(document.querySelectorAll('.pagination-page'));
                if (index < paginationLinks.length) {
                    paginationLinks[index].querySelector('a').click();
                }
            }, nextPaginationLinkIndex);
          }  
        }
                
        await page.click(`a[href="/Customer/App/LogOut"]`)
        await page.waitForSelector("#userName")        
    }
      
    console.log("closing browser... ")
    await browser.close();
  } catch(e) {
    console.log(e)
    await savePuppeteerError(baseError, e)
  }
    process.exit()
}



main()
