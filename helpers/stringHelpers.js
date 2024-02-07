function removeRepeatedHalf(str) {
  const firstHalf = str.substring(0, str.length / 2);
  const secondHalf = str.substring(str.length / 2);
  
  return firstHalf === secondHalf
    ? firstHalf
    : str
}

module.exports = {
  removeRepeatedHalf
}