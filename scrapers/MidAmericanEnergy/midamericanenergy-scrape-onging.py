from playwright.sync_api import sync_playwright
import time
import os
import sys
script_dir = os.path.dirname(__file__)  # Gets the directory where the script is located
parent_dir = os.path.dirname(script_dir)  # Gets the parent directory (scrapers)
grandparent_dir = os.path.dirname(parent_dir)  # Gets the grandparent directory (invoice-scraping)
helpers_dir = os.path.join(grandparent_dir, 'helpers')  # Path to the helpers directory

sys.path.append(helpers_dir)
import shutil
from datetime import datetime


# Now you can import your module
from get_creds_from_db import get_creds_from_db

def run(playwright):
    browser = playwright.chromium.launch(headless=False)  # Set headless=True if you dont want to see the browser
    page = browser.new_page()
    # Navigate to the login page
    page.goto('https://login.midamericanenergy.com/mecb2c.onmicrosoft.com/oauth2/v2.0/authorize?p=b2c_1_si_prod&client_id=d74325e3-a79b-426f-82f7-02d4095da6b5&redirect_uri=https%3A%2F%2Fwww.midamericanenergy.com%2Fecss%2F&response_type=code%20id_token&scope=openid&state=OpenIdConnect.AuthenticationProperties%3DAl9R-e08mslsSSCIO10EgZuY26wKUMNQaOd6L3-rocGov9J-jwRXpJ7XQaWnWnTXygOXA1SVinkwKoqwsk3-muZ5cSOfRAOrVvE4UJn3g0LhvIZYZt-633s8_9b2uPQP1oTw96BqoyQ__BhOWFDWnykAmS2HMLcP6w5CgktgskM7MqKnqX4W_WPn-XPkn_Pn6wznrophM1Q--E_icUAhgxi_2kAUw8u0iQbDURGnYoahzy7SDa6nn-9ydhHI3Cfj&response_mode=form_post&nonce=638401450689202112.NWNkY2VkZjQtN2QyYS00MDE1LThjNTQtZTIwMDhkOTAyMWQ3ODU0NzYwZWEtODQ0ZC00NGU5LWFlNDktNWUzMzczNWYwNGJh&x-client-SKU=ID_NET472&x-client-ver=6.25.1.0z')
    time.sleep(10)
    #accept the cookies prompt
    page.wait_for_selector("#cookiesPolicydialog > div > div")
    page.click("#sessionContinue")
    time.sleep(10)
    # Fill in the username and password
    page.fill('input[name="Username"]', 'EnergyPrint')
    page.fill('input[name="Password"]', 'EPUtil1!')
    # Click the login button
    page.click('#next')
    # Wait for navigation after the login
    page.wait_for_load_state('networkidle')
    #snag the acc number since we waiting anyways
    acc_num = page.text_content('.account__value')
    time.sleep(25)
    #pull up to the bills page
    page.goto('https://www.midamericanenergy.com/ecss/ViewBill/Display')
    time.sleep(5)
    #bill up top will be most recent
    most_recent_bill_element = page.query_selector('div.col-sm-6 a:first-child')
    #fix date formatting
    date_of_invo = most_recent_bill_element.text_content()
    parsed_date = datetime.strptime(date_of_invo, "%B %d, %Y")
    formatted_date = parsed_date.strftime("%Y%m%d")
    with page.expect_download() as download_info:
        most_recent_bill_element.click()
    download = download_info.value
    # Save the download to a specific path
    download_path = 'pdfs/MidAmericanEnergy'
    new_filename = f'MidAmericanEnergy_{acc_num}_{formatted_date}.pdf'
    filepath = download.path()
    new_path = os.path.join(download_path, new_filename)
    shutil.move(filepath, new_path)
    print(f"Download saved to: {new_path}")
    browser.close()

with sync_playwright() as playwright:
    unique_accounts, acct_nums = get_creds_from_db(143)
    print(unique_accounts)
    run(playwright)
