const { DateTime } = require("luxon");

function olderThanDays(date, days) {
    const oneDayInMs = 1000 * 60 * 60 * 24;
    return (new Date() - new Date(date)) > (oneDayInMs * days)
}

const getWednesdaysThisMonth = () => Array(DateTime.now().daysInMonth).fill().map(
                                        (d, i) => DateTime.fromObject({day: i+1})
                                    )
                                    .filter(d => d.weekday == 3) // wednesdays
                                    .slice(-4) // last four of month
                                    .map(d => d.day) // as calendar days

const convertDate = (dateStr, idate) =>  {
    if (!dateStr) return null
    if (/^\d{1,2}\/\d{1,2}$/.test(dateStr)) {
        if (idate && new Date(idate) != "Invalid Date") {
            dateStr += `/${new Date(idate).getFullYear()}`

        } else {
            dateStr += `/${new Date().getFullYear()}`
        }
    }
    return new Date(dateStr) == "Invalid Date" ? null : new Date(dateStr)
}

function formatDateToYYYYMMDD(date) {
    date = new Date(date)
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-based in JavaScript
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}${mm}${dd}`;
}

module.exports = {
    olderThanDays,
    getWednesdaysThisMonth,
    convertDate,
    formatDateToYYYYMMDD
}