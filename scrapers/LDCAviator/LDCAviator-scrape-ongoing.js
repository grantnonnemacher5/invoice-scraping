// This is a weird third-party bill provider that provides Columbia gas bills for 3 locations.

require("dotenv").config()
const fs = require('fs').promises;
const path = require('path');
const browserHelperClass = require("../../helpers/browserHelper");
const {formatDateToYYYYMMDD} = require("../../helpers/dateHelpers")
const db = require("../../data/dw-config")
const {arrayUniq} = require("../../helpers/arrayHelpers")
const {
    sleep,
    deleteFilesWithoutPrefix,
    deleteFileIfExists,
    ensureFolderExists,
    getCompanyNameFromFile,
} = require("../../helpers/scraperHelpers")

const SUMMARY_ACCOUNTS = ["fr5300"]

const vendor = getCompanyNameFromFile(__filename); // "LDCAviator"

const customPuppeteerLaunchOptions = {
    __debug: console.log,
    headless: false,
    defaultViewport: null,
    defaultNavigationTimeout: 90 * 1000,
    defaultTimeout: 90 * 1000,
}

const browserHelper = new browserHelperClass(customPuppeteerLaunchOptions);

async function main() {

    // Absolute path to .../pdfs/LDCAviator — used as the staging dir for the
    // PDF bytes we extract from the multipart postback (see fetchBillPdfBase64).
    browserHelper.__downloadPath = await ensureFolderExists(vendor);

    const accounts = await db("utility_accounts")
                            .where("delivery_method", "LIKE", "%online%")
                            .whereIn("status", ["Active", "Onboarding"])
                            .andWhere("online_access_url", "LIKE", "%ldcaviator%")
                            .select("online_access_username", "online_access_password", "acct_num")

    const uniqueAccounts = arrayUniq(accounts, ["online_access_username", "online_access_password"]).filter( a => a.online_access_username ).filter(a => /^\d+$/.test(a.online_access_username))
    console.log(uniqueAccounts)

    const companyNames = ["ColumbiaGasOhio", "ColumbiaGasPennsylvania", "ColumbiaGasVirginia", "ColumbiaGasMaryland"]
    for (let i in uniqueAccounts) {
      for (let companyName of companyNames) {
        await deleteFilesWithoutPrefix(`pdfs/${companyName}/`, "Columbia")
      }
        let account = uniqueAccounts[i]
        let {online_access_username, online_access_password, acct_num} = account
        console.log("Starting to scrape login: ", online_access_username)

        const page = await browserHelper.getNewPage();

        // LDCAviator's "View Invoice" anchor is an ASP.NET LinkButton whose
        // __doPostBack returns Content-Type: application/pdf + Content-Disposition:
        // attachment, BUT the response body is actually a JavaMail-style MIME
        // multipart payload (mislabeled). The PDF is one part; the other is a
        // trailing HTML fragment for the page state. The old chrome-data-dir
        // version was just saving the raw 140KB multipart blob as ".pdf" — those
        // files contain ~22KB of real PDF plus ~118KB of wrapper junk.
        //
        // We bypass Chrome's download stack and instead: fetch the postback from
        // inside the page (so cookies + viewstate work natively), slice from
        // %PDF- through %%EOF, return as base64, and write that to disk from Node.
        // No forceDownloadResponses / expectDownload needed — we never let Chrome
        // touch the response.

        await page.goto('https://www.ldcaviator.com/GTSBillViewer/Default.aspx')
        await page.waitForSelector("#MainContent_mInvoiceGroupTextBox")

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
        const invoiceDate = await page.evaluate(() => {
          const aTag = document.querySelector("#ctl00_MainContent_gT_it1_0_LinkButton1");
          return aTag.textContent
        });
        const invoiceGroupNumber = await page.evaluate(() => {
          const input = document.querySelector('#MainContent_mInvoiceGroupTextBox');
          return input.value
        });
      await sleep(2000)

      // Dump the bill anchor info so the log captures exactly what we're firing
      // — useful if the postback shape ever changes (target=_blank, different
      // event target name, etc).
      const billLinkInfo = await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          return {
              tagName: el.tagName,
              href: el.getAttribute('href'),
              target: el.getAttribute('target'),
              onclick: el.getAttribute('onclick'),
              text: el.textContent && el.textContent.trim(),
          };
      }, firstBillSelector);
      console.log(`[LDCAviator] bill link details:`, JSON.stringify(billLinkInfo));

      // Pull the PDF bytes out of the multipart response. fetchBillPdfBase64
      // does the __doPostBack via fetch() inside the page, slices the multipart
      // wrapper, and returns ONLY the PDF part as base64. See the helper for
      // detail.
      console.log(`[LDCAviator] fetching bill via __doPostBack (eventTarget=ctl00$MainContent$gT$it1_0$LinkButton1)`);
      const fetchResult = await fetchBillPdfBase64(page, 'ctl00$MainContent$gT$it1_0$LinkButton1');
      console.log(`[LDCAviator] fetch result:`, JSON.stringify({
          status: fetchResult.status,
          contentType: fetchResult.contentType,
          totalBodyLen: fetchResult.totalBodyLen,
          pdfStart: fetchResult.pdfStart,
          pdfEnd: fetchResult.pdfEnd,
          pdfLen: fetchResult.pdfLen,
          isMultipart: fetchResult.isMultipart,
      }));
      if (!fetchResult.pdfBase64) {
          throw new Error(`[LDCAviator] no PDF bytes found in response (status=${fetchResult.status} ct=${fetchResult.contentType} bodyLen=${fetchResult.totalBodyLen})`);
      }
      const stagedFileName = `${invoiceGroupNumber}.pdf`;
      const stagedPath = path.join(browserHelper.__downloadPath, stagedFileName);
      await fs.writeFile(stagedPath, Buffer.from(fetchResult.pdfBase64, 'base64'));
      console.log(`[LDCAviator] wrote staged PDF (${fetchResult.pdfLen} bytes): ${stagedPath}`);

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
        await fs.copyFile(stagedPath, newFileName)

      }
      await deleteFileIfExists(stagedPath)

      // get metadata - utility company, account #'s,
      // for each account
      // copy file for each account


        await browserHelper.closeCurrentContext();
        await sleep(5000)
    }

    console.log("closing browser... ")
    await browserHelper.closeBrowser();
    process.exit()
}

// Submit an ASP.NET __doPostBack via fetch from inside the page (session cookies
// + viewstate already in scope) and pull just the PDF part out of the JavaMail
// MIME multipart payload the server wraps it in. Returns:
//   { status, contentType, totalBodyLen, pdfStart, pdfEnd, pdfLen, isMultipart, pdfBase64 }
// pdfBase64 will be null if no `%PDF-` magic was found.
async function fetchBillPdfBase64(page, eventTarget) {
    return page.evaluate(async (eventTarget) => {
        const form = document.forms[0];
        if (!form) return {error: 'no form on page'};
        const data = new URLSearchParams();
        for (const el of form.elements) {
            if (!el.name) continue;
            if (el.type === 'submit' || el.type === 'button') continue;
            data.append(el.name, el.value || '');
        }
        data.set('__EVENTTARGET', eventTarget);
        data.set('__EVENTARGUMENT', '');

        const resp = await fetch(form.action, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            credentials: 'include',
            body: data.toString(),
            redirect: 'manual',
        });
        const buf = await resp.arrayBuffer();
        const u8 = new Uint8Array(buf);
        const contentType = resp.headers.get('content-type') || '';

        // Find %PDF- ... %%EOF in the body. Works whether the body is a raw PDF
        // or a multipart wrapper that contains one — we don't care.
        const pdfStartNeedle = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
        const pdfEndNeedle = [0x25, 0x25, 0x45, 0x4f, 0x46];  // "%%EOF"
        const findSeq = (start, needle) => {
            outer: for (let i = start; i <= u8.length - needle.length; i++) {
                for (let j = 0; j < needle.length; j++) if (u8[i + j] !== needle[j]) continue outer;
                return i;
            }
            return -1;
        };
        const pdfStart = findSeq(0, pdfStartNeedle);
        let pdfEnd = -1;
        if (pdfStart >= 0) {
            const eof = findSeq(pdfStart, pdfEndNeedle);
            pdfEnd = eof >= 0 ? eof + pdfEndNeedle.length : u8.length;
        }
        const isMultipart = pdfStart > 0; // anything non-zero means there's a wrapper before %PDF-

        let pdfBase64 = null;
        if (pdfStart >= 0) {
            const slice = u8.subarray(pdfStart, pdfEnd);
            // Chunked base64 encode — avoids hitting String.fromCharCode arg limits
            // on large bills.
            let s = '';
            const CHUNK = 0x8000;
            for (let i = 0; i < slice.length; i += CHUNK) {
                s += String.fromCharCode.apply(null, slice.subarray(i, i + CHUNK));
            }
            pdfBase64 = btoa(s);
        }

        return {
            status: resp.status,
            contentType,
            totalBodyLen: u8.length,
            pdfStart,
            pdfEnd,
            pdfLen: pdfStart >= 0 ? pdfEnd - pdfStart : 0,
            isMultipart,
            pdfBase64,
        };
    }, eventTarget);
}


main()
