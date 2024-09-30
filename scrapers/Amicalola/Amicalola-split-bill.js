require("dotenv").config()

const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {
    ensureFolderExists,
} = require("../../helpers/scraperHelpers");


async function main() {
  const downloadPath = await ensureFolderExists("Amicalola");
  const files = await fs.readdir(downloadPath);
  const masterFiles = files.filter(file => /master/i.test(file) && file.endsWith(".pdf"));
  for (const fileName of masterFiles) {
    await buildAccountFilesFromMasterAccount(fileName, downloadPath);
  }
  process.exit();
}

async function buildAccountFilesFromMasterAccount(fileName,downloadPath) {
  const accounts = await db("utility_accounts as ua").where({utility_company_id: 875, status: "Active"});
  for (const account of accounts) {
    const newFileName = fileName.replace(/master/i, account.acct_num);
    console.log("Saving...", newFileName);
    await fs.copyFile(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`);
  }
  // Delete the original file after creating copies for all accounts
  await fs.unlink(`${downloadPath}/${fileName}`);
  console.log(`${fileName} has been deleted after processing.`);
}

main()