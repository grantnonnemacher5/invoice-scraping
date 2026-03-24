require("dotenv").config()

const axios = require('axios')
const jwt = process.env.ADMIN_JWT

async function main() {
  // await axios.post("https://qa.energyprint.com/v1/admin/textract_bills/s3dir", 
  await axios.post(`https://${process.argv.includes("qa") ? "qa" : "live"}.energyprint.com/v1/admin/textract_bills/s3dir`, 
    {
      // dirName: `/ml/20241212`,
      dirName: `/bill_cache/invoyage/ongoing/${process.argv[2]}`,
      inferAcctNum: process.argv.includes("noInfer") ? false : true,
      utility_company_id: process.argv[3],
      isSystem: true
    },
    {headers: {"Authorization": jwt}}
  )
  process.exit()
}
main()