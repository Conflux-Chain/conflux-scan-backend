const assert = require('node:assert/strict');
const {setImmediate} = require('node:timers/promises');
const test = require('node:test');
const {ContractQuery} = require('../service/ContractQuery');
const {VerifiedContracts} = require('../model/VerifiedContracts');
const api = require('../../open-api/ApiServer');
const {getSourceCode} = require('../../open-api/service/OpenContractService');

const address = '0x8000000000000000000000000000000000000001';

async function verify(t, fullyQualifiedName, sources, expectedFormat) {
    const input = {language: 'Solidity', sources, settings: {optimizer: {enabled: true, runs: 200}}};
    const data = {
        address, match: 'exact_match', matchId: 12, chainId: 1029, verifiedAt: '2025-01-01T00:00:00Z',
        compilation: {language: 'Solidity', compiler: 'solc', compilerVersion: '0.8.24',
            compilerSettings: input.settings, fullyQualifiedName},
        stdJsonInput: structuredClone(input), abi: [], creationBytecode: {},
    };
    let stored;
    t.mock.method(VerifiedContracts, 'findOne', async ({attributes}) =>
        stored && Object.fromEntries(attributes.map(key => [key, stored[key]])));
    t.mock.method(VerifiedContracts, 'upsert', async row => { stored = row; });
    t.mock.method(require('../model/HexMap'), 'makeIdV', async () => 1);
    t.mock.method(require('../model/FullBlock').AddressTransactionIndex, 'count', async () => 0);
    t.mock.method(require('../model/PruneInfo').PruneInfo, 'findOne', async () => null);
    t.mock.method(require('../model/Contract').Contract, 'findOne', async () => null);
    t.mock.method(require('../model/NameTag').NameTag, 'findOne', async () => null);

    const query = Object.assign(Object.create(ContractQuery.prototype), {
        _getCache() {}, _addCache() {}, getImpl: async () => null,
        _getJsonRequest: async () => ({data}),
        traceCreate: {query: async () => ({epochNumber: 10, from: address})},
        async persistAbiSaveTask() {}, async saveABI() {},
    });
    const result = await query.queryVerify(address, true);
    await setImmediate();
    assert.ok(stored);
    for (const record of [result, stored]) {
        assert.equal(record.codeFormat, expectedFormat);
        assert.equal(record.name, fullyQualifiedName.replace(/^:/, ''));
        if (expectedFormat === 'Solidity(Json)') {
            assert.deepEqual(JSON.parse(record.sourceCode), input);
        } else {
            assert.equal(record.sourceCode, sources[''].content);
        }
    }

    query._getJsonRequest = async () => assert.fail('expected a database hit');
    t.mock.method(api, 'getApiService', () => ({contractQuery: query}));
    const ctx = {request: {query: {address}}};
    await getSourceCode(ctx);
    const [contract] = ctx.body.data;
    assert.equal(contract.ContractName, 'Example');
    if (expectedFormat === 'Solidity(Json)') {
        assert.equal(contract.SourceCode, '{' + stored.sourceCode + '}');
    } else {
        assert.equal(contract.SourceCode, stored.sourceCode);
    }
}

test('an unnamed target retains all sources and compiler settings', t => verify(t, ':Example', {
    '': {content: 'contract Example {}'}, 'Types.sol': {content: 'struct Item { uint id; }'},
}, 'Solidity(Json)'));

test('a named single source retains its path', t => verify(t, 'Example.sol:Example', {
    'Example.sol': {content: 'contract Example {}'},
}, 'Solidity(Json)'));

test('a single unnamed source stays plain text', t => verify(t, ':Example', {
    '': {content: 'contract Example {}'},
}, 'Solidity'));

test('a leading brace does not change the single source format', t => verify(t, ':Example', {
    '': {content: '{plain text}'},
}, 'Solidity'));
