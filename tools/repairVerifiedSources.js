const {QueryTypes, Sequelize} = require('sequelize');
const {format} = require('js-conflux-sdk');
const axios = require('axios');
const {loadConfig} = require('../stat/config/StatConfig');
const {formatVerifiedSource} = require('../stat/service/common/verifiedSource');

function classify(row, data, chainId) {
    const {compilation, stdJsonInput: input} = data;
    const sources = input?.sources;
    if (!['match', 'exact_match'].includes(data.match) ||
        String(data.chainId) !== String(chainId) ||
        data.address?.toLowerCase() !== format.hexAddress(row.address).toLowerCase() ||
        row.matchId === '0' || String(data.matchId) !== row.matchId ||
        compilation?.language !== 'Solidity' || input?.language !== 'Solidity' ||
        compilation.fullyQualifiedName !== ':' + row.name ||
        !sources || Array.isArray(sources) || !Object.hasOwn(sources, '') ||
        !Object.values(sources).every(file => typeof file?.content === 'string') ||
        sources[''].content !== row.sourceCode) {
        return {status: 'review'};
    }
    if (Object.keys(sources).length === 1) return {status: 'unchanged'};
    return {status: 'candidate', ...formatVerifiedSource('Solidity', input)};
}

async function repairVerifiedSources(db, chainId, fetchContract, apply = false) {
    let cursor = '0';
    const counts = {unchanged: 0, candidate: 0, updated: 0, review: 0, conflict: 0, failed: 0};
    while (true) {
        const rows = await db.query(
            `SELECT CAST(id AS CHAR) AS id, address, name, CAST(matchId AS CHAR) AS matchId, sourceCode
             FROM verified_contracts AS v
             WHERE v.id > CAST($cursor AS UNSIGNED) AND language = 'Solidity' AND codeFormat = 'Solidity'
             ORDER BY v.id LIMIT 25`,
            {type: QueryTypes.SELECT, bind: {cursor}}
        );
        if (!rows.length) return counts;
        for (const row of rows) {
            cursor = row.id;
            let status;
            try {
                const address = format.hexAddress(row.address);
                if (format.address(address, chainId).toLowerCase() !== row.address.toLowerCase()) {
                    throw new Error('Unexpected address network');
                }
                const decision = classify(row, await fetchContract(address), chainId);
                status = decision.status;
                if (apply && status === 'candidate') {
                    const [, changed] = await db.query(
                        `UPDATE verified_contracts SET sourceCode = $replacement, codeFormat = $codeFormat
                         WHERE id = CAST($id AS UNSIGNED) AND address = $address AND matchId = CAST($matchId AS UNSIGNED)
                           AND language = 'Solidity' AND codeFormat = 'Solidity'
                           AND BINARY name = BINARY $name AND BINARY sourceCode = BINARY $sourceCode`,
                        {type: QueryTypes.UPDATE, bind: {...row, replacement: decision.sourceCode, codeFormat: decision.codeFormat}}
                    );
                    status = changed === 1 ? 'updated' : 'conflict';
                }
            } catch {
                status = 'failed';
            }
            counts[status]++;
            if (status !== 'unchanged') console.log(JSON.stringify({status, id: row.id, address: row.address}));
        }
    }
}

async function main(args) {
    const chainId = Number(args[0]);
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || args.length > 2 ||
        (args.length === 2 && args[1] !== '--apply')) {
        throw new Error('Usage: node tools/repairVerifiedSources.js <networkId> [--apply]');
    }
    const apply = args[1] === '--apply';
    const {database, verification} = loadConfig('Prod');
    if (!verification?.url || !database?.instanceName || (apply && database.readonly)) {
        throw new Error('Check the verification URL, database and write permissions');
    }
    const db = new Sequelize(database.instanceName, null, null, {...database, logging: false});
    try {
        const fetchContract = async address => {
            const url = verification.url.replace(/\/+$/, '') + '/contract/' + chainId + '/' + address;
            const {data} = await axios.get(url, {
                params: {fields: 'compilation,stdJsonInput'}, timeout: 15000, maxRedirects: 0,
            });
            return data;
        };
        const counts = await repairVerifiedSources(db, chainId, fetchContract, apply);
        console.log(JSON.stringify({chainId, apply, counts}));
        if (counts.failed || counts.conflict || counts.review) process.exitCode = 2;
    } finally {
        await db.close();
    }
}

module.exports = {repairVerifiedSources};

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => {
        console.error(error.name === 'Error' && error.message.startsWith('Usage:') ? error.message :
            'Source repair stopped. Check configuration and database access before retrying.');
        process.exitCode = 1;
    });
}
