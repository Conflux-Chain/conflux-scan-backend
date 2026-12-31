const assert = require('node:assert/strict');
const test = require('node:test');
const api = require('../../open-api/ApiServer');
const {verifySourcecode} = require('../../open-api/service/OpenContractService');
const {StatApp} = require('../StatApp');
const {Errors} = require('../service/common/LogicError');

const contract = '0x8000000000000000000000000000000000000001';

function fixture(t, verify, evm = false) {
    const previous = StatApp.isEVM;
    StatApp.isEVM = evm;
    t.after(() => { StatApp.isEVM = previous; });
    t.mock.method(api, 'getApiService', () => ({contractQuery: {verify}}));
    const logs = [];
    for (const level of ['log', 'error']) {
        t.mock.method(console, level, (...args) => logs.push(args));
    }
    const headers = {};
    const ctx = {
        request: {body: {contractaddress: contract, sourceCode: 'secret-source'}},
        set(name, value) { headers[name.toLowerCase()] = value; },
    };
    return {ctx, headers, logs};
}

for (const evm of [false, true]) {
    test(`${evm ? 'eSpace' : 'Core'} returns a reference and logs only diagnostic fields`, async t => {
        const error = Object.assign(new Error('secret-message'), {
            remoteUrl: 'https://user:secret-password@verifier.example/secret-path?token=secret-key',
            remoteRespText: JSON.stringify({customCode: 'compiler_error', message: 'secret-body'}),
            code: 422,
        });
        const {ctx, headers, logs} = fixture(t, async () => { throw error; }, evm);
        await verifySourcecode(ctx);
        assert.doesNotMatch(JSON.stringify(ctx.body), /secret-|verifier.example|compiler_error/);
        assert.equal(evm ? ctx.body.status : ctx.body.code, evm ? '0' : 500);
        const id = headers['x-request-id'];
        assert.match(id, /^[0-9a-f]{32}$/);
        assert.ok(ctx.body.message.includes(id));
        assert.equal(logs.length, 1);
        const event = logs[0][1];
        assert.equal(event.requestId, id);
        assert.equal(event.contract, contract);
        assert.equal(event.chainId, StatApp.networkId);
        assert.equal(event.upstream, 'https://verifier.example');
        assert.equal(event.status, 422);
        assert.equal(event.customCode, 'compiler_error');
        assert.ok(event.durationMs >= 0);
        assert.doesNotMatch(JSON.stringify(logs), /secret-/);
    });
}

test('unexpected failures never reflect exception text', async t => {
    const {ctx, logs} = fixture(t, async () => { throw Error('secret-message'); });
    await verifySourcecode(ctx);
    assert.equal(ctx.body.code, 500);
    assert.doesNotMatch(JSON.stringify([ctx.body, logs]), /secret-/);
});

test('client validation errors remain actionable', async t => {
    const {ctx, logs} = fixture(t, async () => { throw new Errors.ParameterError('sourceCode must be valid standard JSON input'); });
    await verifySourcecode(ctx);
    assert.match(ctx.body.message, /sourceCode must be valid standard JSON input/);
    assert.equal(logs.length, 0);
});

test('successful verification keeps the job ID and envelope', async t => {
    const {ctx, logs} = fixture(t, async () => ({verificationId: 'job-id'}));
    await verifySourcecode(ctx);
    assert.deepEqual(ctx.body, {code: 0, message: 'OK', data: 'job-id'});
    assert.equal(logs.length, 0);
});
