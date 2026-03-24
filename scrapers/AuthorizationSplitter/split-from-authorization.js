require("dotenv").config()

const fs = require('fs').promises;
const db = require("../../data/dw-config")
const {
    ensureFolderExists,
} = require("../../helpers/scraperHelpers");


async function main() {
  const authorizationId = process.argv[2]
  const downloadPath = await ensureFolderExists("AuthorizationSplits");
  const files = await fs.readdir(downloadPath);
  console.log(`authorization${authorizationId}`)
  const regex = new RegExp(`authorization${authorizationId}`, "i");
  const masterFiles = files.filter(file => regex.test(file) && file.endsWith(".pdf"));
  for (const fileName of masterFiles) {
    console.log("Processing ", fileName)
    await buildAccountFilesFromMasterAccount(fileName, downloadPath, authorizationId, regex);
  }
  process.exit();
}

async function buildAccountFilesFromMasterAccount(fileName,downloadPath, authorizationId, regex) {
  const accountIds = await db("express_onboardings_utility_accounts").where({express_onboarding_id: authorizationId}).pluck("utility_account_id")
  const accounts = await db("utility_accounts as ua").whereIn("id", accountIds);
  for (const account of accounts) {
    const newFileName = fileName.replace(regex, account.acct_num);
    console.log("Saving...", newFileName);
    await fs.copyFile(`${downloadPath}/${fileName}`, `${downloadPath}/${newFileName}`);
  }
  // Delete the original file after creating copies for all accounts
  // await fs.unlink(`${downloadPath}/${fileName}`);
  // console.log(`${fileName} has been deleted after processing.`);
}

main()