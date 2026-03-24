import os
import sys
import mysql.connector
from mysql.connector import Error

print(os.getenv('DATA_WAREHOUSE_IP'))
def get_creds_from_db(utility_company_id):
    """ Connect to MySQL database and fetch data. """
    try:
        connection = mysql.connector.connect(host=os.environ['DATA_WAREHOUSE_IP'],
                                             database='energyprint_production',
                                             user=os.environ['DW_USER'],
                                             password=os.environ['DW_PASSWORD'])

        if connection.is_connected():
            print("Connected to MySQL database")

            sql_query = """
            SELECT online_access_username, online_access_password, acct_num 
            FROM utility_accounts as ua
            JOIN utility_account_meters as uam on uam.utility_account_id = ua.id
            WHERE delivery_method LIKE '%online%' 
            AND ua.status IN ('Active', 'Onboarding')
            AND uam.status IN ('Active', 'Onboarding')
            AND ( uam.billing_status is NULL OR uam.billing_status NOT IN ('Login Issue', 'Account Update') )
            AND utility_company_id = %s
            AND online_access_username IS NOT NULL
            AND ( ua.latest_invoice_date is NULL OR ua.latest_invoice_date <= CURDATE() - INTERVAL 30 DAY )
            ORDER BY ua.latest_invoice_date ASC
            """

            cursor = connection.cursor()
            cursor.execute(sql_query, (utility_company_id,))

            records = cursor.fetchall()

            acct_nums = [record[2] for record in records]

            unique_accounts = list({(record[0], record[1]): record for record in records}.values())

            return unique_accounts, acct_nums

    except Error as e:
        print("Error while connecting to MySQL", e)
        
    finally:
        # Closing database connection
        if connection.is_connected():
            connection.close()
            print("MySQL connection is closed")
