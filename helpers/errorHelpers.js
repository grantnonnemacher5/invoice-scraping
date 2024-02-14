require("dotenv").config()

const axios = require('axios')
const jwt = process.env.ADMIN_JWT

function saveError(error, e={}, type="puppeteer") {
  error.error_type = type
  error.error = e.message
  return axios.post(
    "https://live.energyprint.com/v1/admin/scraper_error_logs", 
    error,
    {headers: {"Authorization": jwt}}
  )
}

 function savePuppeteerError(error, e) {
  return saveError(error,e)
}

 function saveLoginError(error, e) {
  return saveError(error,e, "login")
}

module.exports = {
  savePuppeteerError,
  saveLoginError,
  saveError
}