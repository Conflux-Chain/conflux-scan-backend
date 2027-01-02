const lodash = require('lodash');
const csvStringify = require('csv-stringify/lib/sync');

const FORMULA_PREFIX = /^[=+\-@]/;

function protectSpreadsheetFormula(value) {
  if (typeof value !== 'string') {
    return value;
  }
  return FORMULA_PREFIX.test(value) ? `'${value}` : value;
}

function arrayToCSVFlow() {
  return async function (options, next) {
    const {address, contract, tokeSymbol, transferType, list, exportFields} = options;

    const filedNameArray = []
    const fieldAliasArray = []
    exportFields.forEach(field => {
      if(Array.isArray(field)) {
        filedNameArray.push(field[0])
        fieldAliasArray.push(field.length > 1 ? field[1] : field[0])
      } else{
        filedNameArray.push(field)
        fieldAliasArray.push(field)
      }
    })

    const array = lodash.map(list, (each) => lodash.map(filedNameArray, (key) => protectSpreadsheetFormula(lodash.get(each, key))),);
    const safeFieldAliasArray = fieldAliasArray.map(protectSpreadsheetFormula);
    return next({address, contract, tokeSymbol, transferType, csvContent: csvStringify([safeFieldAliasArray, ...array])});
  };
}

module.exports = arrayToCSVFlow;
