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
from get_creds_from_db import get_creds_from_db
def run(playwright,user,passw, acct_nums):
    browser = playwright.chromium.launch(headless=False)  # Set headless=True if you dont want to see the browser
    page = browser.new_page()
    page.goto('https://www.midamericanenergy.com/home')
    time.sleep(3)

    #accept the cookies prompt
    page.wait_for_selector("#cookiesPolicydialog > div > div")
    page.click("#sessionContinue")
    time.sleep(5)

    # Navigate to the login page
    page.click("#masthead > div > div.row.justify-content-around.align-items-center.site-header__branding > div.col-3.col-lg-9.col-xl-8.pr-lg-0.slit > div > a")
    time.sleep(10)

    # Fill in the username and password
    page.fill('input[name="Username"]', user)
    page.fill('input[name="Password"]', passw)

    # Click the login button
    page.click('#next')
    # Wait for navigation after the login

    # Count the number of options in the dropdown since we loose context after nav :(
    dropdown = page.wait_for_selector('#AccountNumber', timeout=30000)  # 30 seconds timeout
    if dropdown:
        options = dropdown.query_selector_all('option')
        options_count = len(options)
        print(f"Found {options_count} options in the dropdown")
    else:
        print("Dropdown not found")

    for index in range(options_count):

        # Reacquire the dropdown and options
        dropdown = page.query_selector('#AccountNumber')
        options = dropdown.query_selector_all('option')

        if index >= len(options):
            # Break if the index exceeds the available options
            break

        value = options[index].get_attribute('value')

        if not value in acct_nums:
            continue

        # Select the option
        dropdown.select_option(value=value)

        print(f"Clicking option: {value}")

        submit_button = page.wait_for_selector("input[type=submit]")
        print("Clicking submit button")
        submit_button.click()
        time.sleep(20)



        #snag the acc number since we waiting anyways
        acc_num = page.text_content('.account__value')

        #pull up to the bills page
        page.goto('https://www.midamericanenergy.com/ecss/ViewBill/Display')
        time.sleep(5)

        # bill up top will be most recent
        most_recent_bill_element = page.query_selector('div.col-sm-6 a:first-child')
        if most_recent_bill_element:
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

        # most_recent_bill_elements = page.query_selector_all('div.col-sm-6 a')
        # for i, bill_element in enumerate(most_recent_bill_elements[:8]):
        #     if bill_element:
        #         # Fix date formatting
        #         date_of_invoice = bill_element.text_content()
        #         print("parsing invoice date")
        #         print(date_of_invoice)
        #         parsed_date = datetime.strptime(date_of_invoice.strip(), "%B %d, %Y")
        #         formatted_date = parsed_date.strftime("%Y%m%d")
        #         with page.expect_download() as download_info:
        #             bill_element.click()
        #         download = download_info.value
        #         # Save the download to a specific path
        #         download_path = 'pdfs/MidAmericanEnergy'
        #         new_filename = f'MidAmericanEnergy_{acc_num}_{formatted_date}_{i+1}.pdf'
        #         filepath = download.path()
        #         new_path = os.path.join(download_path, new_filename)
        #         shutil.move(filepath, new_path)
        #         print(f"Download saved to: {new_path}")

        page.click('#main-content > article > div > div > div:nth-child(8) > div > div > a')
        time.sleep(5)


    #log out and call it a day
    page.click("#masthead > div > div.row.justify-content-around.align-items-center.site-header__branding > div.col-3.col-lg-9.pr-lg-0.slit > div > a.btn.btn-ghost.btn-w-icon.action-bar__item")
    time.sleep(5)
    browser.close()

unique_accounts, acct_nums = get_creds_from_db(143)
print(unique_accounts)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts]
# creds = [{"username": os.getenv("EP_MIDAMERICAN_USERNAME"), "password": os.getenv("EP_MIDAMERICAN_PASSWORD")}]
print (acct_nums)
# acct_nums = ["82040-25027", "82250-25042", "82670-25044", "83510-03020", "07490-04031", "11270-26058"]

with sync_playwright() as playwright:
    for cred in creds:
        print(cred)
        print (acct_nums)
        run(playwright,cred['username'],cred['password'], acct_nums)
