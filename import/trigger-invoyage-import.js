require("dotenv").config()

const axios = require('axios')
const jwt = process.env.ADMIN_JWT

async function main() {
  await axios.post("https://live.energyprint.com/v1/admin/textract_bills/s3dir", 
    {
      dirName: `/bill_cache/invoyage/ongoing/${process.argv[2]}`,
      inferAcctNum: true // Todo - get acct num rom scraped filenames
    },
    {headers: {"Authorization": jwt}}
  )
  process.exit()
}
main()