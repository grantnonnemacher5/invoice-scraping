# EP Invoice Scraping

This repo contains a collection of scrapers for various utility company web sites. 

## How to contribute

For starters, I will provide you with a few options for utility web sites to work on. Eventually, there will be a backlog for you to work through.

## Browser Configuration

Your `chrome-data-dir` should be configured to download pdfs (as opposed to opening them in browser) and have the default download folader set to `/pdfs` in this repo.

### Running the scrapers

To run a scraper there are two ways; using docker or running locally.

#### Using docker: (Recommended so all the team is using the exact same environment)

    - Have docker and docker-compose installed on your machine
    - Clone this repo
    - Execute ./run-ep-scraper.sh (You may need to run chmod +x run-ep-scraper.sh)
       - You might want to change which scraper to run by adding the name of the utility company to the commands field in docker-compose.yml and adjust the corresponsing npm script in package.json

This docker images is based on node 16.20.2, includes puppeteer 21.7.0 and HeadlessChrome/119.0.6045.105

#### Running locally:

    - Have node and npm installed on your machine
    - Clone this repo (& then optionally copy env.template to .env)
    - Run npm install
    - Run npm run <scraper name> (You can find the scraper name in the package.json file) or node scrapers/<scraper name>.js

### Onboarding a new vendor
1. Inside `scrapers/`, create a new folder named "VendorName" stylized in title case, no spaces, no punctuation. Create a script inside this folder named eg `<VendorName>-scrape-ongoing.js`. ("Ongoing" in this context is as opposed to "History". We're retrieving the _newest_ bill for every account, for the context of ongoing support.)
2. Write the scraper script such that it retrieves the most recent invoice for each available account, and saves to the `pdfs/` directory with the naming convention eg `pdfs/<VendorName>/<VendorName>_<AcctNum>_<InvoiceDate>_<InvoiceNumber>.pdf`. Sometimes Invoice Date may not be readily available, in which case you should look for some other bill identifier. Dates should always be formateed YYYYMMDD. Invoice date may not be available on some web sites. If it is not, use the Due Date. If neither is available, you can omit this from the file name. Invoice Number also may not be available, but deliver whenever possible.

Note: The file name should always be unique and built from available data pertaining to the invoice. There may be  unforeseen considerations to guarantee this uniqueness. Please stay alert to this.

Do your work on per-vendor feature branches. Open PR's into `main` when they are ready for review.

### Script requirements
1. **Please sleep() often!** It's important that we retain our account access and don't get flagged or punished by a utility provider. Try to look as normal and innocuous as possible. [This plugin](https://www.npmjs.com/package/puppeteer-extra-plugin-stealth) looks promising and simple enough to use. Check it out and use it if you like.
2. You are receiving one set of credentials, but the actual implementation will be looping through many sets of credentials. Make sure you log out when you are done so that this looping can take place. I will upload a sample here so you can get an idea for the structure.
3. Scripts should be somewhat idempotent - I should be able to run the script over and over without bloating the pdf output folder.
   
Maybe not necessary, but worth mentioning that some sites that make it difficult to access a pdf's URL directly, I have wrangled by applying the [default pdf behavior in my Chrome profile](https://support.google.com/chrome/answer/95759?hl=en&co=GENIE.Platform%3DDesktop#zippy=%2Cchange-default-pdf-download-permissions) to automatically download, rather than open in browser, a pdf. You can see how I apply my profile settings using the `userDataDir` parameter in `AtmosEnergy-scrape-ongoing.js`.

## Future Goals
In future, it would be nice to
1. Detect scraper status and flag as needing attention when bills are no longer found
2. Download an account's entire history from a utility with the syntax eg `node get-xcel-history.js <acctNum>` 
3. Detect when credentials don't work and mark our accounts with the billing_status "Login Issue"


These goals will come to fruition, but are contingent on us finalizing the architecture of this process. Just putting them on our radar and making sure I don't forget! These are not priorities.
