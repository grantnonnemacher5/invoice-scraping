from playwright.sync_api import sync_playwright
import time
from datetime import datetime
import os
import sys
script_dir = os.path.dirname(__file__) 
parent_dir = os.path.dirname(script_dir) 
grandparent_dir = os.path.dirname(parent_dir) 
helpers_dir = os.path.join(grandparent_dir, 'helpers')
sys.path.append(helpers_dir)
from get_creds_from_db import get_creds_from_db

def remove_last_slash(text):
    # Find the last occurrence of '/'
    slash_index = text.rfind('/')
    # If '/' is found, slice the string up to the last '/'
    if slash_index != -1:
        return text[:slash_index]
    # If '/' is not found, return the original string
    return text

def download_pdf(page ,url, download_path):
    # Navigate to the URL
    print("url")
    print(url)
    page.goto(url)

    page.wait_for_load_state("networkidle")

    api_request_context = page.context.request

    response = api_request_context.get(url)

    body = response.body()

    with open(download_path, 'wb') as f:  # Use a binary file mode ('wb') to write the response as binary data
        f.write(body)

    # with page.expect_download() as download_info:
    # # Trigger the download using JavaScript
    #     print("download info:")
    #     print(download_info)
    #     page.evaluate("""(url) => {
    #         const link = document.createElement('a');
    #         link.href = url;
    #         link.download = 'download.pdf';  // You can specify a filename here
    #         document.body.appendChild(link);
    #         var event = new MouseEvent('click', {
    #             bubbles: true,
    #             cancelable: true,
    #             altKey: true
    #         });
    #         link.dispatchEvent(event);
            
    #         document.body.removeChild(link);
    #     }""", url)
    #     download = download_info.value

    # # Save the download
    # download.save_as(download_path)
    time.sleep(5)
    return



def run(playwright, user, passw):
    browser = playwright.chromium.launch(headless=False)  # Set headless=False if you want to see the browser
    context = browser.new_context(accept_downloads=True)
    page = context.new_page()
    page.set_default_timeout(60000)

    try:
        # Navigate to the login page
        page.goto('https://www.municipalonlinepayments.com/mustangspecialutilitydttx/utilities', timeout=60000)
        time.sleep(10)
        page.wait_for_selector("#forge_layout_body > forge-scaffold > div:nth-child(4) > forge-scaffold > div.UB-Landing-Page > div > div.flex-row.flex-wrap.forge_layout_flex_row > div > forge-landing-page-layout > div:nth-child(5) > forge-card > forge-scaffold > div.login-button-container > forge-button > button > span", timeout=10000)
        page.click('#forge_layout_body > forge-scaffold > div:nth-child(4) > forge-scaffold > div.UB-Landing-Page > div > div.flex-row.flex-wrap.forge_layout_flex_row > div > forge-landing-page-layout > div:nth-child(5) > forge-card > forge-scaffold > div.login-button-container > forge-button > button > span')
        time.sleep(8)

        # Fill in the username and password, and log in
        page.fill('#Email', user)
        page.fill('#Password', passw)

        page.click('body > div > div.container-fluid > div > div > form > div:nth-child(4) > button')
        time.sleep(10)

        page.wait_for_selector("div.card-list")

        # Extract account numbers and corresponding view bill links
        accounts = page.query_selector_all("div.card-list")
        account_details = []
        for account in accounts:
            # Extracting account number
            account_number = account.query_selector(".forge-typography--subtitle1-secondary").inner_text()

            # Extracting the link for 'View bill'
            view_bill_link = account.query_selector("button[onclick*='viewbill']").get_attribute("onclick")

            # Extracting the URL from the 'onclick' attribute
            link_start = view_bill_link.find("'") + 1
            link_end = view_bill_link.find("'", link_start)
            view_bill_url = view_bill_link[link_start:link_end]

            account_details.append({"account_number": account_number, "view_bill_url": view_bill_url})

        page2 = context.new_page()
        # loop thru all accs
        for detail in account_details:

            #this logic will fail in 76 years
            bill_date = '20' + detail['view_bill_url'].split('/')[6]
            print(bill_date)

            #first we get string without last path using that func i made
            url_minus_date = remove_last_slash(detail['view_bill_url'])
            url_to_pdf = url_minus_date.replace('viewbill','bill') + '-' + detail['view_bill_url'].split('/')[6] + '.pdf'
            pdf_download_path = f"pdfs/MustangSpecialUtilityDistrict/MustangSpecialUtilityDistrict_{detail["account_number"]}_{bill_date}.pdf"
            print(page2)
            download_pdf(page2,f'https://www.municipalonlinepayments.com{url_to_pdf}', pdf_download_path)

    except Exception as e:
        print(f"An error occurred: {e}")
        # todo: record error
    finally:
        page.click(".forge-icon-button.mdc-ripple-upgraded--unbounded.mdc-ripple-upgraded[aria-label='View profile card']")
        time.sleep(5)
        page.click("#sign-out-button")
        time.sleep(10)
        browser.close()

unique_accounts, acct_nums = get_creds_from_db(1057)
unique_accounts= unique_accounts
print(unique_accounts)
creds = [{'username': item[0], 'password': item[1]} for item in unique_accounts if not all(char == '*' for char in item[0]) and not all(char == '*' for char in item[1])]

with sync_playwright() as playwright:
    for cred in creds:
        print(creds)
        run(playwright,cred['username'],cred['password'])