require("dotenv").config()

const axios = require('axios')
const jwt = process.env.ADMIN_JWT

function saveError(error, e={}, type="puppeteer") {
  return
  if (!jwt) {
    console.log("No JWT found, not saving error log...")
    return
  }
  error.error_type = type
  error.error = e.message + "\n" + (e.stack || "")
  console.log("Saving error log...", error)
  return axios.post(
    `${process.env.API_BASE_URL}/admin/scraper_error_logs`, 
    error,
    {headers: {"Authorization": jwt}}
  )
}

const savePuppeteerError = saveError;

function saveLoginError(error, e) {
  return saveError(error,e, "login")
}

module.exports = {
  savePuppeteerError,
  saveLoginError,
  saveError
}