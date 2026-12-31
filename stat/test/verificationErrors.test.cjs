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
        const errorId = require('node:crypto').randomUUID();
        const error = Object.assign(new Error('secret-message'), {
            remoteUrl: 'https://user:secret-password@verifier.example/secret-path?token=secret-key',
            remoteRespText: JSON.stringify({errorId, customCode: 'compiler_error', message: 'secret-body'}),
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
        const event = JSON.parse(logs[0][0]);
        assert.equal(event.requestId, id);
        assert.equal(event.contract, contract);
        assert.equal(event.chainId, StatApp.networkId);
        assert.equal(event.upstream, 'https://verifier.example');
        assert.equal(event.status, 422);
        assert.equal(event.customCode, 'compiler_error');
        assert.equal(event.upstreamErrorId, errorId);
        assert.ok(event.frames.length > 0);
        assert.equal(event.responseBytes, Buffer.byteLength(error.remoteRespText));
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

test('non-JSON and oversized responses are logged by size only', async t => {
    let remoteRespText;
    const {ctx, logs} = fixture(t, async () => {
        throw Object.assign(Error('secret-message'), {remoteRespText, remoteUrl: 'secret-bad-url'});
    });
    for (remoteRespText of ['<html>secret-body</html>', JSON.stringify({customCode: 'compiler_error', data: 'x'.repeat(70000)})]) {
        await verifySourcecode(ctx);
        const event = JSON.parse(logs.at(-1)[0]);
        assert.equal(event.responseBytes, Buffer.byteLength(remoteRespText));
        assert.equal(event.customCode, undefined);
        assert.doesNotMatch(JSON.stringify([ctx.body, event]), /secret-|xxxxx/);
    }
});

test('a failed submission retains the busy response without reflecting arbitrary messages', async t => {
    const {ctx, headers, logs} = fixture(t, async () => ({
        customCode: 'malformed_verification_response', message: 'secret-body',
    }));
    await verifySourcecode(ctx);
    assert.deepEqual(ctx.body, {code: 1, message: 'NOTOK', data: 'Business is busy, please try again later'});
    const event = JSON.parse(logs[0][0]);
    assert.equal(event.requestId, headers['x-request-id']);
    assert.equal(event.customCode, 'malformed_verification_response');
    assert.doesNotMatch(JSON.stringify(logs), /secret-/);
});

test('a local compiler version error identifies the field without echoing the supplied value', async t => {
    const {ctx, logs} = fixture(t, async () => { throw Error('solc version secret-value not supported'); });
    await verifySourcecode(ctx);
    assert.match(ctx.body.message, /solc version/);
    assert.doesNotMatch(ctx.body.message, /secret-value/);
    assert.equal(logs.length, 0);
});
