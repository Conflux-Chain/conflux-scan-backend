const assert = require('node:assert/strict');
const test = require('node:test');
const {format} = require('js-conflux-sdk');
const {QueryTypes} = require('sequelize');
const {repairVerifiedSources} = require('../../tools/repairVerifiedSources');

const address = '0x8000000000000000000000000000000000000001';
const sourceCode = 'contract Example {}';
const row = {id: '1', address: format.address(address, 1029), name: 'Example', matchId: '42', sourceCode};
const input = {language: 'Solidity', settings: {}, sources: {
    '': {content: sourceCode}, 'Types.sol': {content: 'struct Item { uint id; }'},
}};
const result = {
    address, chainId: 1029, matchId: 42, match: 'exact_match', stdJsonInput: input,
    compilation: {language: 'Solidity', fullyQualifiedName: ':Example'},
};

function fixture() {
    const writes = [];
    const db = {
        async query(sql, {type, bind}) {
            if (type === QueryTypes.SELECT) return bind.cursor === '0' ? [row] : [];
            writes.push(bind);
            return [null, 1];
        }
    };
    return {db, writes};
}

test('audit is read-only by default and explicit repair restores the full input', async () => {
    const {db, writes} = fixture();
    const fetch = async () => result;
    assert.equal((await repairVerifiedSources(db, 1029, fetch)).candidate, 1);
    assert.equal(writes.length, 0);
    assert.equal((await repairVerifiedSources(db, 1029, fetch, true)).updated, 1);
    assert.equal(writes.length, 1);
    assert.deepEqual(JSON.parse(writes[0].replacement), input);
    assert.equal(writes[0].codeFormat, 'Solidity(Json)');
});

test('history repair skips unverifiable and single-source records', async () => {
    const {db, writes} = fixture();
    for (const change of [
        {chainId: 71}, {matchId: 43}, {address: '0x0'}, {match: null},
        {compilation: {...result.compilation, fullyQualifiedName: ':Other'}},
        {stdJsonInput: {...input, sources: {...input.sources, '': {content: 'different'}}}},
        {stdJsonInput: {...input, sources: {...input.sources, 'Types.sol': {}}}},
    ]) {
        const counts = await repairVerifiedSources(db, 1029, async () => ({...result, ...change}), true);
        assert.equal(counts.review, 1);
    }
    const single = {...input, sources: {'': {content: sourceCode}}};
    const counts = await repairVerifiedSources(db, 1029, async () => ({...result, stdJsonInput: single}), true);
    assert.equal(counts.unchanged, 1);
    assert.equal(writes.length, 0);
});
