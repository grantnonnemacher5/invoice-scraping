require("dotenv").config()

const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {
    ensureFolderExists,
} = require("../../helpers/scraperHelpers");


async function main() {
  const downloadPath = await ensureFolderExists("BanderaElectricCooperative");
  const files = await fs.readdir(downloadPath);
  const accountLoginTexts = ["utilities"]
  for (loginText of accountLoginTexts) {
    const loginRegex = new RegExp(loginText, "i");
    const masterFiles = files.filter(file => loginRegex.test(file) && file.endsWith(".pdf"));
    for (const fileName of masterFiles) {
      await buildAccountFilesFromMasterAccount(fileName, downloadPath, loginText, loginRegex);
    }

  }
  process.exit();
}

async function buildAccountFilesFromMasterAccount(fileName,downloadPath, loginText, loginRegex) {
  const accounts = await db("utility_accounts as ua").where({utility_company_id: 1441, status: "Active"}).where('online_access_username', 'LIKE', `${loginText}%`);
  if (!accounts.length) return
  for (const account of accounts) {
    const newFileName = fileName.replace(loginRegex, account.acct_num);
    console.log("Saving...", newFileName);
    await fs.copyFile(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`);
  }
  // Delete the original file after creating copies for all accounts
  await fs.unlink(`${downloadPath}/${fileName}`);
  console.log(`${fileName} has been deleted after processing.`);
}

main()