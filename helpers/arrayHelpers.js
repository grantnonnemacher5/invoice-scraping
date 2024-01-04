function arrayUniq(arr, keys) {
  if (!keys && arr.length) {
      keys = Object.keys(arr[0])
  }
  return Object.values(arr.reduce((r, o) => {
      const val = keys.reduce((a,v) => a + `${o[v]}`, "")
      // const keyName = keys.join("-")
      r[val] = r[val] || o;
      return r;
  },{}));
}

function groupBy(array, callback) {
  const groups = {};
  array.forEach((item) => {
    const key = callback(item);
    if (!groups[key]) {
      groups[key] = [];
    }
    groups[key].push(item);
  });
  return groups;
}

module.exports = {
  arrayUniq,
  groupBy
}